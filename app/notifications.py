"""Notifications poussées vers un téléphone (ntfy).

Quatre types d'événements, chacun avec sa case dans Réglages → Notifications :
  paused   : une impression passe en pause (avec la raison si elle est connue) ;
  finished : une impression se termine ;
  plate    : une machine a fini et un travail de la file attend que son plateau soit vidé ;
  alarm    : nouvelle alarme (à partir de la gravité choisie) ou impression en échec.

Le cœur (classe Notifier) ne dépend que de la bibliothèque standard et ne connaît pas Vigie : il reçoit
l'état normalisé d'une imprimante (le même que celui diffusé sur /ws) et en déduit les événements.
Il sert donc à la fois à Vigie (fonctions hub_* en bas de fichier) et au petit service séparé
notifications/vigie_ntfy.py, qui écoute /ws depuis l'extérieur.

Anti-doublons :
  - le premier état vu d'une imprimante sert de référence et ne déclenche rien (pas de rafale au démarrage) ;
  - les événements sont gardés quelques secondes (group_s) puis réunis : une notification par machine,
    et une seule notification pour toutes les machines si plusieurs ont bougé en même temps ;
  - une alarme qui clignote n'est pas répétée avant 30 minutes, un texte identique pas avant 2 minutes.
"""
import json
import logging
import time
import urllib.error
import urllib.request

log = logging.getLogger("vigie")

SETTING_KEY = "notifications"
EVENTS = ("paused", "finished", "plate", "alarm")
SEVERITIES = ("info", "warning", "error", "critical")
DEFAULTS = {
    "enabled": False,
    "url": "",                # adresse du serveur ntfy, ex. http://<adresse du serveur>:8090 ou https://ntfy.sh
    "topic": "",              # sujet auquel le téléphone est abonné
    "token": "",              # jeton d'accès ntfy (facultatif)
    "events": {e: True for e in EVENTS},
    "min_severity": "error",  # gravité minimale des alarmes notifiées
    "group_s": 8,             # durée de regroupement, en secondes
    "link": "",               # adresse de Vigie ouverte quand on touche la notification (facultatif)
}
ALARM_REPEAT_S = 1800
TEXT_REPEAT_S = 120
OFFLINE_AFTER_S = 120
PLATE_PREFIX = "Plateau à vider"     # début de la raison d'attente donnée par production.queue_view()

# Codes Bambu les plus courants (champ print_error), traduits. Liste indicative : le code reste affiché.
BAMBU_ERRORS = {
    "03008000": "pause de cause inconnue",
    "03008001": "mise en pause par l'utilisateur",
    "03008003": "défaut « spaghetti » détecté par la caméra",
    "03008004": "fin de filament",
    "03008005": "capot avant de la tête détaché",
    "03008006": "repère du plateau non détecté",
    "03008008": "problème de température de buse",
    "03008009": "problème de température du plateau",
    "0300800A": "amas de filament détecté sur la buse",
    "0300800B": "couteau de filament bloqué",
    "07008010": "moteur de l'AMS en surcharge (filament coincé ?)",
    "07008011": "fin de filament dans l'AMS",
    "07FF8011": "fin de filament (bobine externe)",
}
BAMBU_MODULES = {"03": "mouvement ou chauffe", "05": "système", "07": "AMS ou filament", "0C": "caméra"}


# ---------- réglages ----------

def normalize(cfg) -> dict:
    """Réglages complets et propres à partir de ce qui est enregistré (ou de rien)."""
    cfg = cfg if isinstance(cfg, dict) else {}
    out = {
        "enabled": bool(cfg.get("enabled")),
        "url": str(cfg.get("url") or "").strip().rstrip("/"),
        "topic": str(cfg.get("topic") or "").strip().strip("/"),
        "token": str(cfg.get("token") or "").strip(),
        "events": {e: bool((cfg.get("events") or {}).get(e, True)) for e in EVENTS},
        "min_severity": cfg.get("min_severity") if cfg.get("min_severity") in SEVERITIES else "error",
        "link": str(cfg.get("link") or "").strip(),
    }
    try:
        out["group_s"] = max(0.0, min(120.0, float(cfg.get("group_s", DEFAULTS["group_s"]))))
    except (TypeError, ValueError):
        out["group_s"] = float(DEFAULTS["group_s"])
    return out


def check(cfg: dict) -> str:
    """Renvoie un message d'erreur si les réglages ne permettent pas d'envoyer, sinon une chaîne vide."""
    if not cfg["url"].startswith(("http://", "https://")):
        return "Adresse du serveur ntfy manquante (elle commence par http:// ou https://)."
    if not cfg["topic"]:
        return "Sujet ntfy manquant."
    if any(ch in cfg["topic"] for ch in " /?#"):
        return "Le sujet ntfy ne doit contenir ni espace ni « / »."
    return ""


def public(cfg: dict) -> dict:
    """Réglages pour l'interface : le jeton n'est jamais renvoyé."""
    out = {k: v for k, v in cfg.items() if k != "token"}
    out["has_token"] = bool(cfg["token"])
    return out


# ---------- textes ----------

def short_name(name: str) -> str:
    """Nom de fichier lisible : sans dossier ni extension."""
    name = (name or "").replace("\\", "/").rsplit("/", 1)[-1].strip()
    for ext in (".gcode.3mf", ".gcode", ".3mf"):
        if name.lower().endswith(ext):
            name = name[:-len(ext)]
    return name if len(name) <= 70 else name[:67] + "…"


def explain_alarm(a: dict) -> str:
    """Texte court d'une alarme. Les codes Bambu connus sont traduits, les autres gardent leur code."""
    code = str(a.get("code") or "")
    msg = " ".join(str(a.get("message") or "").split())
    if code.startswith("ERR_"):
        raw = code[4:].upper()
        known = BAMBU_ERRORS.get(raw)
        if known:
            return f"{known} ({raw[:4]}_{raw[4:]})"
        module = BAMBU_MODULES.get(raw[:2])
        return f"{msg or code} ({module})" if module else (msg or code)
    if code.startswith("HMS_"):
        module = BAMBU_MODULES.get(code[4:6].upper())
        return f"{msg or code} ({module})" if module else (msg or code)
    text = msg or code or "alarme"
    return text if len(text) <= 140 else text[:137] + "…"


def blocked_by_plate(items, printer_name: str) -> list[str]:
    """Travaux de la file qui attendent que le plateau de cette machine soit vidé (noms de fichiers)."""
    out = []
    for it in items or []:
        reason = str(it.get("reason") or "")
        if it.get("state") != "waiting" or not reason.startswith(PLATE_PREFIX):
            continue
        names = [n.strip() for n in reason.split(":", 1)[-1].split(",")]
        if printer_name in names:
            out.append(short_name((it.get("file") or {}).get("name") or it.get("name") or "travail"))
    return out


def _join(names: list[str], limit: int = 3) -> str:
    names = list(dict.fromkeys(names))
    more = len(names) - limit
    return ", ".join(names[:limit]) + (f" et {more} autre{'s' if more > 1 else ''}" if more > 0 else "")


# ---------- envoi ----------

def send_ntfy(cfg: dict, note: dict, timeout: float = 10) -> None:
    """Publie une notification sur ntfy (publication JSON : les accents passent sans encodage d'en-tête)."""
    body = {"topic": cfg["topic"], "title": note["title"], "message": note["message"],
            "priority": int(note.get("priority", 3)), "tags": list(note.get("tags") or [])}
    if cfg.get("link"):
        body["click"] = cfg["link"]
    headers = {"Content-Type": "application/json; charset=utf-8", "User-Agent": "vigie-notifications"}
    if cfg.get("token"):
        headers["Authorization"] = "Bearer " + cfg["token"]
    req = urllib.request.Request(cfg["url"] + "/", data=json.dumps(body).encode("utf-8"), headers=headers,
                                 method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            r.read()
    except urllib.error.HTTPError as e:
        hint = {401: "jeton refusé", 403: "accès au sujet refusé", 404: "adresse ntfy incorrecte",
                429: "trop de messages, ntfy limite l'envoi"}.get(e.code, "")
        raise RuntimeError(f"ntfy a répondu {e.code}" + (f" ({hint})" if hint else "")) from e
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise RuntimeError(f"Serveur ntfy injoignable : {getattr(e, 'reason', e)}") from e


def test_note() -> dict:
    return {"title": "Vigie : essai", "message": "Les notifications de Vigie arrivent bien sur ce téléphone.",
            "priority": 3, "tags": ["white_check_mark"]}


# ---------- cœur ----------

class Notifier:
    """Déduit les événements des états successifs des imprimantes et compose les notifications.

    get_cfg : fonction renvoyant les réglages (bruts ou normalisés) ;
    get_queue : fonction renvoyant les lignes de la file (comme /api/queue → items), ou None ;
    send : fonction (cfg, note) qui publie, send_ntfy par défaut ;
    clock : horloge, remplaçable dans les tests.
    """

    def __init__(self, get_cfg, get_queue=None, send=send_ntfy, clock=time.time):
        self.get_cfg = get_cfg
        self.get_queue = get_queue
        self.send = send
        self.clock = clock
        self.printers: dict = {}        # id → mémoire de la machine
        self.pending: list[dict] = []   # événements en attente de regroupement
        self.due: float | None = None   # heure du prochain envoi groupé
        self._alarm_seen: dict = {}     # (id, code) → heure du dernier signalement
        self._text_seen: dict = {}      # texte → heure du dernier envoi
        self.last_sent: dict | None = None
        self.last_error: str = ""

    # ----- entrées -----
    def on_printer(self, p: dict) -> None:
        """État d'une imprimante (charge utile « printer » de /ws, ou un sous-ensemble : id, name, status,
        job, alarms, plate_clear, detail)."""
        now = self.clock()
        pid = p.get("id")
        status = p.get("status") or "offline"
        alarms = {a.get("code"): a for a in (p.get("alarms") or []) if a.get("code")}
        job = (p.get("job") or {}).get("name") or (p.get("run") or {}).get("name") or ""
        m = self.printers.get(pid)
        if m is None:
            # Premier état vu : il sert de référence, sans notification.
            self.printers[pid] = {
                "name": p.get("name") or f"Imprimante {pid}", "status": None if status == "offline" else status,
                "job": job, "alarms": alarms, "detail": p.get("detail") or "",
                "plate_clear": bool(p.get("plate_clear")), 
                # Un plateau déjà occupé au démarrage n'est pas signalé ; celui d'une impression en cours le sera.
                "plate_told": not p.get("plate_clear") and status not in ("printing", "paused"),
                "offline_since": now if status == "offline" else None, "offline_told": status == "offline"}
            for code in alarms:
                self._alarm_seen[(pid, code)] = now
            return
        m["name"] = p.get("name") or m["name"]
        m["detail"] = p.get("detail") or ""
        if job:
            m["job"] = job

        # Plateau : un nouveau « plateau occupé » pourra être signalé une fois.
        plate_clear = bool(p.get("plate_clear"))
        if plate_clear or status in ("printing", "paused"):
            m["plate_told"] = False
        m["plate_clear"] = plate_clear

        # Changement d'état. Une coupure de connexion (offline) ne compte pas comme un changement.
        if status == "offline":
            if m["offline_since"] is None:
                m["offline_since"] = now
        else:
            m["offline_since"], m["offline_told"] = None, False
            prev = m["status"]
            m["status"] = status
            if prev is not None and status != prev:
                if status == "paused" and prev == "printing":
                    self._add(pid, "paused", now)
                elif status == "finished" and prev in ("printing", "paused"):
                    self._add(pid, "finished", now)
                elif status == "error":
                    self._add(pid, "failed", now)
            if status == "idle":
                m["job"] = job

        # Nouvelles alarmes.
        for code, a in alarms.items():
            if code not in m["alarms"]:
                last = self._alarm_seen.get((pid, code))
                if last is None or now - last >= ALARM_REPEAT_S:
                    self._add(pid, "alarm", now, alarm=a)
                self._alarm_seen[(pid, code)] = now
        m["alarms"] = alarms
        self._check_offline(now)

    def on_queue(self) -> None:
        """La file a changé : un travail attend peut-être maintenant un plateau à vider."""
        if any(self._plate_candidate(m) for m in self.printers.values()):
            self._schedule(self.clock())

    def notify_test(self) -> dict:
        """Envoi immédiat d'un message d'essai. Lève RuntimeError avec un message clair en cas d'échec."""
        cfg = normalize(self.get_cfg())
        problem = check(cfg)
        if problem:
            raise RuntimeError(problem)
        note = test_note()
        self.send(cfg, note)
        self.last_sent, self.last_error = {**note, "ts": self.clock()}, ""
        return note

    # ----- regroupement -----
    def _add(self, pid, kind: str, now: float, **extra) -> None:
        self.pending.append({"pid": pid, "kind": kind, **extra})
        self._schedule(now)

    def _schedule(self, now: float) -> None:
        if self.due is None:
            self.due = now + normalize(self.get_cfg())["group_s"]

    def _check_offline(self, now: float) -> None:
        for pid, m in self.printers.items():
            if (m["offline_since"] is not None and not m["offline_told"] and m["status"] is not None
                    and now - m["offline_since"] >= OFFLINE_AFTER_S):
                m["offline_told"] = True
                self._add(pid, "alarm", now, alarm={"code": "OFFLINE", "severity": "warning",
                                                    "message": "Imprimante injoignable"})

    @staticmethod
    def _plate_candidate(m: dict) -> bool:
        return not m["plate_clear"] and not m["plate_told"] and m["status"] in ("finished", "idle", "error")

    def collect(self, force: bool = False) -> list[dict]:
        """Si le délai de regroupement est écoulé, renvoie les notifications à envoyer (sans les envoyer)."""
        now = self.clock()
        self._check_offline(now)
        if self.due is None or (now < self.due and not force):
            return []
        events, self.pending, self.due = self.pending, [], None
        cfg = normalize(self.get_cfg())
        if not cfg["enabled"] or check(cfg):
            return []
        on = cfg["events"]

        # Plateaux à vider : on ne consulte la file que si une machine est concernée.
        if on["plate"] and self.get_queue and any(self._plate_candidate(m) for m in self.printers.values()):
            try:
                items = self.get_queue() or []
            except Exception as e:  # noqa: BLE001
                log.warning("Notifications : file d'attente illisible (%s)", e)
                items = []
            for pid, m in self.printers.items():
                if self._plate_candidate(m):
                    waiting = blocked_by_plate(items, m["name"])
                    if waiting:
                        m["plate_told"] = True
                        events.append({"pid": pid, "kind": "plate", "waiting": waiting})

        notes = []
        for pid in dict.fromkeys(e["pid"] for e in events):
            note = self._compose(pid, [e for e in events if e["pid"] == pid], cfg)
            if not note:
                continue
            key = note["title"] + "\n" + note["message"]
            if now - self._text_seen.get(key, -1e12) < TEXT_REPEAT_S:
                continue
            self._text_seen[key] = now
            notes.append(note)
        for store, keep in ((self._text_seen, TEXT_REPEAT_S), (self._alarm_seen, ALARM_REPEAT_S)):
            for k in [k for k, ts in store.items() if now - ts > keep]:
                del store[k]
        if len(notes) > 1:
            notes = [{"title": f"Vigie : {len(notes)} machines à voir",
                      "message": "\n".join(f"{n['title']} · {n['message']}".replace("\n", " · ") for n in notes),
                      "priority": max(n["priority"] for n in notes),
                      "tags": list(dict.fromkeys(t for n in notes for t in n["tags"]))[:4]}]
        return notes

    def _compose(self, pid, events: list[dict], cfg: dict) -> dict | None:
        m = self.printers[pid]
        on, kinds = cfg["events"], {e["kind"] for e in events}
        name, job = m["name"], short_name(m["job"])
        floor = SEVERITIES.index(cfg["min_severity"])
        alarms = [e["alarm"] for e in events if e["kind"] == "alarm"]
        loud = [a for a in alarms if SEVERITIES.index(a.get("severity") if a.get("severity") in SEVERITIES
                                                      else "warning") >= floor]
        waiting = [w for e in events if e["kind"] == "plate" for w in e["waiting"]]

        # Raison d'une pause ou d'un échec : les erreurs actives ou arrivées en même temps ; à défaut, les simples
        # avertissements arrivés en même temps (un avertissement plus ancien n'est pas une raison).
        serious = {a.get("code"): a for a in [*alarms, *m["alarms"].values()]
                   if a.get("severity") in ("error", "critical")}
        causes = list(serious.values()) or alarms

        if "failed" in kinds and on["alarm"]:
            why = _join([explain_alarm(a) for a in causes])
            if not why and m["detail"] not in ("", "Échec", "Erreur"):
                why = m["detail"]
            lines = [x for x in (job, why[:1].upper() + why[1:] if why else "") if x]
            return {"title": f"{name} : impression en échec", "message": "\n".join(lines) or "Impression en échec",
                    "priority": 5, "tags": ["x"]}
        if "paused" in kinds and on["paused"]:
            why = _join([explain_alarm(a) for a in causes])
            if not why and m["detail"] not in ("", "En pause"):
                why = m["detail"]
            lines = [x for x in (job, f"Raison : {why}" if why else "") if x]
            return {"title": f"{name} : impression en pause", "message": "\n".join(lines) or "Impression en pause",
                    "priority": 4, "tags": ["pause_button"]}
        if "finished" in kinds and (on["finished"] or (waiting and on["plate"])):
            if waiting and on["plate"]:
                return {"title": f"{name} : terminé, plateau à vider",
                        "message": "\n".join(x for x in (job, f"En attente : {_join(waiting)}") if x),
                        "priority": 4, "tags": ["package"]}
            return {"title": f"{name} : impression terminée", "message": job or "Impression terminée",
                    "priority": 3, "tags": ["white_check_mark"]}
        if waiting and on["plate"]:
            return {"title": f"{name} : plateau à vider", "message": f"En attente : {_join(waiting)}",
                    "priority": 4, "tags": ["package"]}
        if loud and on["alarm"]:
            top = max(SEVERITIES.index(a["severity"]) if a.get("severity") in SEVERITIES else 1 for a in loud)
            text = _join([explain_alarm(a) for a in loud])
            return {"title": f"{name} : alarme" if len(loud) == 1 else f"{name} : {len(loud)} alarmes",
                    "message": "\n".join(x for x in (text[:1].upper() + text[1:], job if m["status"] in
                                                     ("printing", "paused") else "") if x),
                    "priority": (2, 3, 4, 5)[top], "tags": ["rotating_light"]}
        return None

    def deliver(self, notes: list[dict]) -> int:
        """Envoie les notifications (appel bloquant : à lancer hors de la boucle asyncio)."""
        cfg, sent = normalize(self.get_cfg()), 0
        for note in notes:
            try:
                self.send(cfg, note)
                sent += 1
                self.last_sent, self.last_error = {**note, "ts": self.clock()}, ""
                log.info("Notification envoyée : %s", note["title"])
            except Exception as e:  # noqa: BLE001
                self.last_error = str(e)
                log.warning("Notification non envoyée (%s) : %s", note["title"], e)
        return sent

    def tick(self) -> int:
        """Pour une boucle simple (service séparé) : envoie ce qui est prêt."""
        notes = self.collect()
        return self.deliver(notes) if notes else 0


# ---------- branchement dans Vigie ----------

_notifier: Notifier | None = None
_timer = None


def _settings():
    from . import db
    return db.get_setting(SETTING_KEY, {})


def _queue_items():
    from . import production   # import tardif : production importe hub
    return production.queue_view()["items"]


def get() -> Notifier:
    global _notifier
    if _notifier is None:
        _notifier = Notifier(_settings, _queue_items)
    return _notifier


def reset() -> None:
    """Oublie tout (tests, restauration d'une sauvegarde)."""
    global _notifier, _timer
    if _timer:
        _timer.cancel()
    _notifier, _timer = None, None


def hub_state(c) -> None:
    """Appelé par le hub à chaque changement d'état d'un connecteur. Ne lève jamais d'exception."""
    try:
        n = get()
        n.on_printer({"id": c.id, "name": c.row["name"], "status": c.state["status"], "job": c.state.get("job"),
                      "alarms": c.alarms, "plate_clear": c.row.get("plate_clear"), "detail": c.state.get("detail")})
        _arm(n)
    except Exception:  # noqa: BLE001
        log.exception("Notifications")


def hub_queue() -> None:
    """Appelé par le hub quand la file d'attente change."""
    try:
        n = get()
        n.on_queue()
        _arm(n)
    except Exception:  # noqa: BLE001
        log.exception("Notifications")


def _arm(n: Notifier) -> None:
    global _timer
    if n.due is None or _timer is not None:
        return
    import asyncio
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return            # hors boucle asyncio (tests synchrones) : rien à programmer
    _timer = loop.call_later(max(0.0, n.due - n.clock()) + 0.05, _fire, loop)


def _fire(loop) -> None:
    global _timer
    _timer = None
    try:
        n = get()
        notes = n.collect()
        if notes:
            loop.run_in_executor(None, n.deliver, notes)   # l'envoi HTTP ne bloque pas Vigie
        _arm(n)
    except Exception:  # noqa: BLE001
        log.exception("Notifications")
