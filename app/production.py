"""Production : file d'attente globale, routage automatique, présence, planning."""
import asyncio
import json
import logging
import re
import time
import unicodedata
from datetime import datetime, timedelta

from . import db, library
from .connectors.base import explain_error
from .hub import hub

log = logging.getLogger("vigie")

READY_STATUSES = ("idle", "finished")
MANUAL_STATUSES = READY_STATUSES + ("error",)   # lancement à la main : aussi après un échec
DEFAULT_PRINT_S = 3600
START_TIMEOUT = 300        # un envoi qui n'a pas démarré après 5 min est considéré comme raté
COLOR_TOLERANCE = {"strict": 35, "approx": 90}


# ================================================================ présence

def presence_cfg() -> dict:
    cfg = db.get_setting("presence", None) or {}
    cfg.setdefault("enabled", False)
    cfg.setdefault("weekly", [])
    cfg.setdefault("exceptions", [])
    return cfg


def _hm(s: str) -> tuple[int, int]:
    h, m = (s or "0:0").split(":")
    return int(h), int(m)


def present_intervals(t0: float, t1: float, cfg: dict | None = None) -> list[tuple[float, float]]:
    """Intervalles où tu es disponible entre t0 et t1 (créneaux hebdomadaires + exceptions)."""
    cfg = cfg or presence_cfg()
    if not cfg["enabled"]:
        return [(t0, t1)]
    spans = []
    start_day = datetime.fromtimestamp(t0).date() - timedelta(days=1)
    days = int((t1 - t0) // 86400) + 3
    for d in range(days):
        day = start_day + timedelta(days=d)
        for w in cfg["weekly"]:
            if day.weekday() not in w.get("days", []):
                continue
            sh, sm = _hm(w.get("start", "00:00"))
            eh, em = _hm(w.get("end", "23:59"))
            s = datetime(day.year, day.month, day.day, sh, sm).timestamp()
            e = datetime(day.year, day.month, day.day, min(eh, 23), em if eh < 24 else 59).timestamp()
            if eh == 24:
                e += 60
            if e <= s:                    # créneau qui passe minuit
                e += 86400
            spans.append((s, e))
    for ex in cfg["exceptions"]:
        if ex.get("present"):
            spans.append((ex["start"], ex["end"]))
    spans = _merge(spans)
    for ex in cfg["exceptions"]:
        if not ex.get("present"):
            spans = _subtract(spans, ex["start"], ex["end"])
    return [(max(s, t0), min(e, t1)) for s, e in spans if e > t0 and s < t1]


def _merge(spans):
    out = []
    for s, e in sorted(spans):
        if out and s <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], e))
        else:
            out.append((s, e))
    return out


def _subtract(spans, a, b):
    out = []
    for s, e in spans:
        if e <= a or s >= b:
            out.append((s, e))
            continue
        if s < a:
            out.append((s, a))
        if e > b:
            out.append((b, e))
    return out


def next_presence(t: float, cfg: dict | None = None) -> float:
    """Premier instant ≥ t où tu es là pour intervenir (t lui-même si la présence n'est pas configurée)."""
    cfg = cfg or presence_cfg()
    if not cfg["enabled"]:
        return t
    for s, e in present_intervals(t, t + 14 * 86400, cfg):
        if e > t:
            return max(s, t)
    return t + 14 * 86400


# ================================================================ compatibilité et filaments

def _rgb(hexcolor: str) -> tuple[int, int, int] | None:
    h = (hexcolor or "").lstrip("#")
    if len(h) < 6:
        return None
    try:
        return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    except ValueError:
        return None


def color_distance(a: str, b: str) -> float:
    ra, rb = _rgb(a), _rgb(b)
    if not ra or not rb:
        return 0.0
    # Distance pondérée (approximation perceptuelle « redmean »).
    rm = (ra[0] + rb[0]) / 2
    dr, dg, db_ = ra[0] - rb[0], ra[1] - rb[1], ra[2] - rb[2]
    return ((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db_ * db_) ** 0.5 / 3


def _ftype(t: str) -> str:
    return re.sub(r"[\s_]", "", (t or "").upper())


def slot_global_id(slot: dict) -> int:
    return 254 if slot["unit"] == 255 else slot["unit"] * 4 + slot["slot"]


COLOR_NAMES = [
    ("blanc", "#FFFFFF"), ("blanc cassé", "#F2EFE6"), ("gris clair", "#C8C8C8"), ("gris", "#8E9089"),
    ("gris foncé", "#4A4A4A"), ("noir", "#111111"), ("rouge", "#D62828"), ("bordeaux", "#7A1E2B"),
    ("orange", "#F28C28"), ("jaune", "#F5D90A"), ("or", "#C9A227"), ("beige", "#D9C3A0"), ("marron", "#6B4226"),
    ("vert clair", "#8BD45B"), ("vert", "#2E9E44"), ("vert foncé", "#1E5631"), ("kaki", "#6B6B3A"),
    ("turquoise", "#2EC4B6"), ("cyan", "#22B8E0"), ("bleu clair", "#7FB7F0"), ("bleu", "#1E6FD9"),
    ("bleu marine", "#1B2A5C"), ("violet", "#7B3FB5"), ("lavande", "#B49DDB"), ("rose", "#F28BB6"),
    ("magenta", "#D1288C"), ("argent", "#A8A9AD"),
]


def custom_colors() -> list[dict]:
    """Couleurs nommées par l'utilisateur (« Bleu Sunlu », #2050A0)."""
    return [c for c in (db.get_setting("custom_colors", []) or []) if _rgb(c.get("hex", ""))]


def color_name(hexcolor: str) -> str:
    """Nom d'une couleur : d'abord tes couleurs perso (si très proche), sinon un nom français approximatif."""
    if not _rgb(hexcolor):
        return ""
    mine = [c for c in custom_colors() if color_distance(c["hex"], hexcolor) <= 12]
    if mine:
        return min(mine, key=lambda c: color_distance(c["hex"], hexcolor))["name"]
    return min(COLOR_NAMES, key=lambda n: color_distance(n[1], hexcolor))[0]


# ----- couleurs modifiées dans Vigie (« override »)

def slot_key(kind: str, slot: dict) -> str:
    return str(slot["slot"]) if kind == "moonraker" else str(slot_global_id(slot))


def _base(slot: dict) -> list:
    return [slot.get("type") or "", (slot.get("color") or "").upper(), bool(slot.get("empty"))]


def apply_overrides(row: dict, slots: list[dict]) -> list[dict]:
    """Remplace ce qu'annonce l'imprimante par ce que tu as indiqué dans Vigie.
    Si l'imprimante annonce ensuite autre chose (nouvelle bobine, RFID…), ta modification est oubliée."""
    try:
        ov = json.loads(row.get("slot_overrides") or "{}")
    except ValueError:
        ov = {}
    if not ov:
        return slots
    out = []
    for sl in slots:
        o = ov.get(slot_key(row["kind"], sl))
        if o and o.get("base") == _base(sl) and not sl.get("manual"):
            ftype = o.get("type") or sl.get("type") or ""
            sl = {**sl, "type": ftype, "color": o.get("color") or sl.get("color"),
                  "name": o.get("name") if o.get("name") is not None else sl.get("name"),
                  "empty": not ftype, "override": True,
                  "reported": {"type": sl.get("type") or "", "color": sl.get("color"), "empty": sl.get("empty")}}
        out.append(sl)
    return out


def set_override(row: dict, slot: dict, data: dict | None):
    try:
        ov = json.loads(row.get("slot_overrides") or "{}")
    except ValueError:
        ov = {}
    key = slot_key(row["kind"], slot)
    if data is None:
        ov.pop(key, None)
    else:
        ov[key] = {**data, "base": _base(slot)}
    row["slot_overrides"] = json.dumps(ov)
    db.ex("UPDATE printers SET slot_overrides=? WHERE id=?", (row["slot_overrides"], row["id"]))


def describe(ftype: str, color: str) -> str:
    name = color_name(color)
    return " ".join(x for x in (ftype or "Filament", name, f"({color.upper()})" if color else "") if x)


def item_subs(item: dict | None) -> dict:
    try:
        return json.loads((item or {}).get("substitutions") or "{}")
    except ValueError:
        return {}


def match_filaments(plate: dict, printer: dict, mode: str = "approx", project_filaments: int = 0,
                    subs: dict | None = None):
    """Vérifie que les bobines chargées couvrent les filaments de la plaque.

    subs : remplacements choisis à l'ajout en file, par numéro de filament du fichier :
      {"mode": "any"}                                → toute couleur de la même matière convient
      {"mode": "slot", "printer_id": 3, "slot": 2}   → sur cette imprimante, utiliser ce logement précis
    Renvoie (ok, ams_mapping | None, problèmes). Sans information sur les bobines, on laisse passer.
    """
    subs = subs or {}
    needed = [f for f in plate.get("filaments", []) if f.get("grams") is None or f["grams"] > 0]
    slots = [s for s in printer.get("slots", []) if not s.get("empty")]
    tol = COLOR_TOLERANCE.get(mode)
    if not needed:
        return True, None, []
    if not printer.get("slots"):
        if printer["kind"] == "bambu" and tol is not None:
            # Une Bambu annonce toujours ses bobines (AMS ou bobine externe) : sans rien, on ne devine pas.
            return False, None, ["bobines inconnues : indique la bobine chargée sur l'écran de l'imprimante"]
        return True, None, []
    if printer["kind"] == "bambu" and any(s["unit"] != 255 for s in slots):
        # Avec un AMS, la « bobine externe » garde souvent d'anciens réglages (blanc par défaut) :
        # on ne s'en sert que si tu la choisis explicitement comme remplacement.
        chosen_ext = any((subs.get(str(f["index"])) or {}).get("mode") == "slot"
                         and int((subs.get(str(f["index"])) or {}).get("slot", -1)) == 254 for f in needed)
        if not chosen_ext:
            slots = [s for s in slots if s["unit"] != 255]

    def dist(slot_color, file_color):
        # Bobine sans couleur connue : impossible de dire qu'elle correspond.
        if not slot_color and file_color:
            return float("inf")
        return color_distance(slot_color or "", file_color or "")
    problems, mapping = [], {}

    def sub_for(f):
        sub = subs.get(str(f["index"])) or {}
        if sub.get("mode") == "slot" and str(sub.get("printer_id")) != str(printer.get("id")):
            return {}          # remplacement prévu pour une autre imprimante : règle normale ici
        return sub

    if printer["kind"] == "moonraker":
        # Têtes de la Snapmaker U1 : on choisit pour chaque filament du fichier la tête qui porte la bonne
        # bobine (de préférence celle du même numéro). La U1 sait rediriger T0…T3 vers une autre tête.
        heads = [s for s in printer["slots"] if not s.get("empty")]
        fixed = printer.get("can_remap") is False     # ex. ZR Ultra : le filament n°N va forcément sur la tête N
        for f in needed:
            sub = sub_for(f)
            if fixed:
                heads_f = [h for h in heads if h["slot"] == f["index"]]
            else:
                heads_f = heads
            if sub.get("mode") == "slot":
                chosen = [h for h in heads_f if h["slot"] == int(sub.get("slot", -1))]
                if fixed and not chosen:
                    problems.append(f"cette imprimante ne change pas de tête : le filament {f['index'] + 1} "
                                    f"utilise la tête {f['index'] + 1}")
                    continue
                if chosen:
                    mapping[f["index"]] = chosen[0]["slot"]
                else:
                    problems.append(f"bobine de remplacement retirée ({describe(f['type'], f['color'])})")
                continue
            cands = [h for h in heads_f if _ftype(h["type"]) == _ftype(f["type"])]
            if tol is not None and sub.get("mode") != "any":
                cands = [h for h in cands if dist(h.get("color"), f["color"]) <= tol]
            if not cands:
                problems.append(f"{describe(f['type'], f['color'])} à charger sur la tête {f['index'] + 1}" if fixed
                                else f"{describe(f['type'], f['color'])} à charger sur une tête")
                continue
            best = min(cands, key=lambda h: (h["slot"] != f["index"],
                                             color_distance(h.get("color") or "", f["color"])))
            mapping[f["index"]] = best["slot"]
        if problems:
            return False, None, problems
        length = max([project_filaments] + [i + 1 for i in mapping])
        return True, [mapping.get(i, -1) for i in range(length)], []
    for f in needed:
        sub = sub_for(f)
        if sub.get("mode") == "slot":
            chosen = [s for s in slots if slot_global_id(s) == int(sub.get("slot", -1))]
            if chosen:
                mapping[f["index"]] = slot_global_id(chosen[0])
            else:
                problems.append(f"bobine de remplacement retirée ({describe(f['type'], f['color'])})")
            continue
        cands = [s for s in slots if _ftype(s["type"]) == _ftype(f["type"])]
        if tol is not None and sub.get("mode") != "any":
            cands = [s for s in cands if dist(s.get("color"), f["color"]) <= tol]
        if not cands:
            problems.append(f"{describe(f['type'], f['color'])} à charger")
            continue
        best = min(cands, key=lambda s: color_distance(s.get("color") or "", f["color"]))
        mapping[f["index"]] = slot_global_id(best)
    if problems:
        return False, None, problems
    length = max([project_filaments] + [i + 1 for i in mapping])
    return True, [mapping.get(i, -1) for i in range(length)], []


def describe_mapping(plate: dict, printer: dict, mapping: list | None) -> list[str]:
    """Texte lisible de la correspondance filament du fichier → logement de l'imprimante."""
    if not mapping:
        return []
    by_gid = {}
    for sl in printer.get("slots", []):
        gid = sl["slot"] if printer["kind"] == "moonraker" else slot_global_id(sl)
        by_gid[gid] = sl
    out = []
    for f in plate.get("filaments", []):
        if f.get("grams") is not None and f["grams"] <= 0:
            continue
        i = f["index"]
        if i >= len(mapping) or mapping[i] < 0:
            continue
        sl = by_gid.get(mapping[i])
        dest = f"{sl['label']} ({sl['type']} {color_name(sl.get('color') or '')})" if sl else f"logement {mapping[i]}"
        out.append(f"{f['type']} {color_name(f['color'])} → {dest}")
    return out


def pview(c) -> dict:
    """Vue d'une imprimante pour la correspondance des bobines (avec tes modifications de couleur)."""
    return {**c.state, "slots": apply_overrides(c.row, c.state.get("slots") or []), "kind": c.row["kind"], "id": c.id}


GENERIC_MODELS = {"klipper", "moonraker", "octoprint", "prusalink", "generic", "generique", "custom", "autre"}


def check_printer(item: dict, file: dict, plate: dict, printer: dict, row: dict) -> tuple[bool, str]:
    """Le travail peut-il aller sur cette imprimante (hors disponibilité) ?"""
    if item["target_type"] == "printer" and str(row["id"]) != str(item["target_value"]):
        return False, "autre imprimante ciblée"
    if item["target_type"] == "group":
        tags = [t.strip().lower() for t in (row.get("tags") or "").split(",")]
        if item["target_value"].lower() not in tags and (row.get("room") or "").lower() != item["target_value"].lower():
            return False, "hors du groupe ciblé"
    kind = row["kind"]
    if kind != "demo":
        if file["ext"] == "3mf" and kind != "bambu":
            return False, "un .3mf ne s'imprime que sur une Bambu"
        if file["ext"] == "gcode" and kind != "moonraker":
            return False, "les Bambu demandent un .3mf tranché"
    if not plate.get("sliced", True):
        return False, "projet non tranché"
    fm, pm = library.norm_model(plate.get("printer_model") or file["meta"].get("printer_model", "")), \
        library.norm_model(row.get("model") or "")
    if pm in GENERIC_MODELS:
        pm = ""          # modèle non renseigné (« Klipper » par défaut) : on ne bloque pas
    if fm and pm and kind != "demo" and not (pm in fm or fm in pm):
        return False, f"tranché pour {plate.get('printer_model') or fm} (imprimante réglée sur « {row.get('model')} »)"
    return True, ""


# ================================================================ file d'attente

def _items() -> list[dict]:
    return db.q("SELECT * FROM queue WHERE finished IS NULL ORDER BY priority, id")


def _active_runs() -> list[dict]:
    return db.q("SELECT * FROM runs WHERE status IN ('starting','printing')")


def active_run_for(pid: int) -> dict | None:
    return db.q1("SELECT * FROM runs WHERE printer_id=? AND status IN ('starting','printing') ORDER BY id DESC LIMIT 1",
                 (pid,))


def printer_ready(c) -> bool:
    row = c.row
    if not (c.state["online"] and c.state["status"] in READY_STATUSES):
        return False
    if not row.get("plate_clear") or not row.get("queue_enabled", 1):
        return False
    if any(a["severity"] in ("critical", "error") for a in c.alarms):
        return False
    return active_run_for(c.id) is None


def set_plate_clear(pid: int, value: bool):
    db.ex("UPDATE printers SET plate_clear=? WHERE id=?", (1 if value else 0, pid))
    c = hub.connectors.get(pid)
    if c:
        c.row["plate_clear"] = 1 if value else 0
        hub.on_state(c)


def _remaining(item: dict, runs: list[dict]) -> int:
    active = sum(1 for r in runs if r["queue_id"] == item["id"])
    return item["quantity"] - item["done_count"] - active


def candidates_for(c, items, runs, files_cache, mode) -> list[tuple[dict, list | None]]:
    out = []
    for item in items:
        if item["hold"] or _remaining(item, runs) <= 0:
            continue
        f = files_cache.get(item["file_id"])
        if not f:
            continue
        plate = library.plate_info(f, item["plate"])
        if not plate:
            continue
        ok, _ = check_printer(item, f, plate, c.state | {"kind": c.row["kind"]}, c.row)
        if not ok:
            continue
        fok, mapping, _ = match_filaments(plate, pview(c), mode, f["meta"].get("project_filaments", 0),
                                          item_subs(item))
        if fok:
            out.append((item, mapping))
    return out


def choose(cands, t: float, files_cache, cfg) -> tuple[dict, list | None] | None:
    """Prend le premier de la file, sauf si un des suivants finit à un moment où tu es là (créneaux de présence)."""
    if not cands:
        return None
    if not cfg["enabled"]:
        return cands[0]
    best, best_score = None, None
    for rank, (item, mapping) in enumerate(cands[:6]):
        dur = est_duration(item, files_cache)
        end = t + dur
        idle_h = (next_presence(end, cfg) - end) / 3600
        score = idle_h + rank * 0.5
        if best_score is None or score < best_score:
            best, best_score = (item, mapping), score
    return best


def est_duration(item: dict, files_cache) -> float:
    f = files_cache.get(item["file_id"])
    plate = library.plate_info(f, item["plate"]) if f else None
    return float((plate or {}).get("time_s") or DEFAULT_PRINT_S) + 240   # + chauffe / préparation


def safe_remote_name(name: str, run_id: int, ext: str) -> str:
    base = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    base = re.sub(r"[^A-Za-z0-9_-]+", "_", base).strip("_")[:50] or "vigie"
    return f"{base}_v{run_id}.{'gcode.3mf' if ext == '3mf' else 'gcode'}"


class Scheduler:
    def __init__(self):
        self.task: asyncio.Task | None = None
        self.dispatching: set[int] = set()
        self.lock = asyncio.Lock()
        self.kicked: asyncio.Task | None = None

    def kick(self):
        """Relance un passage du planificateur en arrière-plan (la requête web répond tout de suite)."""
        if not self.kicked or self.kicked.done():
            self.kicked = asyncio.create_task(self.tick())

    def start(self):
        self.task = asyncio.create_task(self._loop())

    async def stop(self):
        if self.task:
            self.task.cancel()

    async def _loop(self):
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("Erreur du planificateur")
            await asyncio.sleep(5)

    async def tick(self):
        async with self.lock:
            await self._tick()

    async def _tick(self):
        changed = self._update_runs()
        if db.get_setting("auto_dispatch", True):
            changed |= await self._dispatch_ready()
        if changed:
            hub.broadcast({"type": "queue"})

    # ----- suivi des impressions lancées -----
    def _update_runs(self) -> bool:
        changed = False
        now = time.time()
        for run in _active_runs():
            c = hub.connectors.get(run["printer_id"])
            status = c.state["status"] if c else "offline"
            if run["status"] == "starting":
                if status in ("printing", "paused"):
                    db.ex("UPDATE runs SET status='printing' WHERE id=?", (run["id"],))
                    changed = True
                elif now - run["started"] > START_TIMEOUT:
                    self._end_run(run, "failed", "L'imprimante n'a pas démarré l'impression.")
                    changed = True
            elif run["status"] == "printing":
                prog = ((c.state.get("job") or {}).get("progress") if c else None)
                if isinstance(prog, (int, float)) and prog != run.get("progress") and status in ("printing", "paused"):
                    db.ex("UPDATE runs SET progress=? WHERE id=?", (prog, run["id"]))
                if status == "finished":
                    self._end_run(run, "done")
                    changed = True
                elif status == "error":
                    self._end_run(run, "failed", c.state.get("detail", "") if c else "")
                    changed = True
                elif status == "idle":
                    self._end_run(run, "cancelled", "Impression annulée.")
                    changed = True
        return changed

    def _end_run(self, run: dict, status: str, message: str = ""):
        db.ex("UPDATE runs SET status=?, message=?, ended=? WHERE id=?", (status, message, time.time(), run["id"]))
        if run["status"] == "printing":
            # Décompte du filament : tout si réussie, au prorata de l'avancement sinon.
            fresh = db.q1("SELECT * FROM runs WHERE id=?", (run["id"],)) or run
            factor = 1.0 if status == "done" else (fresh.get("progress") or 0) / 100
            try:
                from . import stock
                stock.consume_run(fresh, factor)
            except Exception:  # noqa: BLE001
                log.exception("Décompte du filament")
        if status in ("cancelled", "failed") and run["queue_id"]:
            # Une impression annulée ou ratée ne repart pas toute seule dès que le plateau est validé :
            # le travail est mis de côté, on le relance à la main (ou on le retire) depuis la file.
            db.ex("UPDATE queue SET hold=1 WHERE id=? AND finished IS NULL", (run["queue_id"],))
        if status == "done" and run["queue_id"]:
            db.ex("UPDATE queue SET done_count = done_count + 1 WHERE id=?", (run["queue_id"],))
            db.ex("UPDATE queue SET finished=? WHERE id=? AND done_count >= quantity", (time.time(), run["queue_id"]))
        set_plate_clear(run["printer_id"], False)

    # ----- lancement automatique -----
    async def _dispatch_ready(self) -> bool:
        items = _items()
        if not items:
            return False
        runs = _active_runs()
        files_cache = {fid: library.get(fid) for fid in {i["file_id"] for i in items}}
        mode = db.get_setting("color_match", "approx")
        cfg = presence_cfg()
        changed = False
        for c in sorted(hub.connectors.values(), key=lambda c: c.row.get("sort_order") or 0):
            if c.id in self.dispatching or not printer_ready(c):
                continue
            pick = choose(candidates_for(c, items, runs, files_cache, mode), time.time(), files_cache, cfg)
            if not pick:
                continue
            item, mapping = pick
            await self.dispatch(item, c, mapping, files_cache[item["file_id"]])
            runs = _active_runs()
            changed = True
        return changed

    async def dispatch(self, item: dict, c, mapping, file: dict) -> int:
        self.dispatching.add(c.id)
        try:
            run_id = db.ex("""INSERT INTO runs(queue_id, file_id, plate, printer_id, status, started, mapping)
                              VALUES(?,?,?,?,?,?,?)""",
                           (item["id"], file["id"], item["plate"], c.id, "starting", time.time(),
                            json.dumps(mapping) if mapping is not None else ""))
            set_plate_clear(c.id, False)
            remote = safe_remote_name(file["name"], run_id, file["ext"])
            display = file["name"] + (f" · plaque {item['plate']}" if len(file["meta"].get("plates", [])) > 1 else "")
            try:
                await c.start_file(library.stored_path(file), remote, display, item["plate"], mapping)
                log.info("Travail %s envoyé à %s (%s)", item["id"], c.row["name"], remote)
                hub.broadcast({"type": "dispatched", "printer_id": c.id, "name": display})
            except Exception as e:  # noqa: BLE001
                msg = explain_error(e)
                db.ex("UPDATE runs SET status='failed', message=?, ended=? WHERE id=?", (msg, time.time(), run_id))
                set_plate_clear(c.id, True)      # rien n'a été imprimé : le plateau est toujours libre
                db.ex("UPDATE printers SET queue_enabled=0 WHERE id=?", (c.id,))   # évite de réessayer en boucle
                c.row["queue_enabled"] = 0
                hub.broadcast({"type": "dispatch_error", "printer_id": c.id, "name": display, "message": msg})
                log.warning("Envoi à %s impossible : %s", c.row["name"], msg)
            return run_id
        finally:
            self.dispatching.discard(c.id)


scheduler = Scheduler()


# ================================================================ vue de la file (UI)

def sanitize_subs(raw) -> dict:
    subs = {}
    for k, v in (raw or {}).items():
        try:
            idx = str(int(k))
        except (TypeError, ValueError):
            continue
        if isinstance(v, dict) and v.get("mode") == "any":
            subs[idx] = {"mode": "any"}
        elif isinstance(v, dict) and v.get("mode") == "slot":
            subs[idx] = {"mode": "slot", "printer_id": int(v["printer_id"]), "slot": int(v["slot"]),
                         "label": str(v.get("label", ""))[:120]}
    return subs


def add_to_queue(file_id: int, plate: int = 1, quantity: int = 1, target_type: str = "auto", target_value: str = "",
                 position: str = "bottom", subs: dict | None = None, notes: str = "") -> int:
    if target_type not in ("auto", "printer", "group"):
        raise ValueError("Cible inconnue.")
    if position == "top":
        prio = (db.q1("SELECT COALESCE(MIN(priority), 0) - 1 AS p FROM queue WHERE finished IS NULL") or {})["p"]
    else:
        prio = (db.q1("SELECT COALESCE(MAX(priority), 0) + 1 AS p FROM queue WHERE finished IS NULL") or {})["p"]
    qid = db.ex("""INSERT INTO queue(file_id, plate, quantity, priority, target_type, target_value, notes, created,
                   substitutions) VALUES(?,?,?,?,?,?,?,?,?)""",
                (file_id, plate, max(1, min(999, int(quantity))), prio, target_type, str(target_value or ""), notes,
                 time.time(), json.dumps(sanitize_subs(subs))))
    hub.broadcast({"type": "queue"})
    scheduler.kick()
    notify_if_loading_needed(qid)
    return qid


def notify_if_loading_needed(qid: int) -> bool:
    """Aucune imprimante compatible n'a les bonnes bobines : on prévient pour afficher « quoi charger où »."""
    item = db.q1("SELECT * FROM queue WHERE id=?", (qid,))
    f = library.get(item["file_id"]) if item else None
    plate = library.plate_info(f, item["plate"]) if f else None
    if not plate:
        return False
    mode = db.get_setting("color_match", "approx")
    compatible = [c for c in hub.connectors.values() if check_printer(item, f, plate, c.state, c.row)[0]]
    if not compatible:
        return False
    if any(match_filaments(plate, pview(c), mode, f["meta"].get("project_filaments", 0), item_subs(item))[0]
           for c in compatible):
        return False
    hub.broadcast({"type": "load_needed", "queue_id": qid, "name": f["name"]})
    return True


def queue_view() -> dict:
    items = db.q("SELECT * FROM queue WHERE finished IS NULL OR finished > ? ORDER BY finished IS NOT NULL, priority, id",
                 (time.time() - 86400,))
    runs = _active_runs()
    files_cache = {fid: library.get(fid) for fid in {i["file_id"] for i in items}}
    mode = db.get_setting("color_match", "approx")
    out = []
    for item in items:
        f = files_cache.get(item["file_id"])
        plate = library.plate_info(f, item["plate"]) if f else None
        my_runs = [r for r in runs if r["queue_id"] == item["id"]]
        entry = {**item, "subs": item_subs(item), "file": {k: f[k] for k in ("id", "name", "ext", "thumbs")} if f else None,
                 "plate_info": plate, "remaining": _remaining(item, runs),
                 "running_on": [{"printer_id": r["printer_id"], "status": r["status"],
                                 "printer": hub.connectors[r["printer_id"]].row["name"] if r["printer_id"] in hub.connectors else "?"}
                                for r in my_runs]}
        if item["finished"]:
            entry["state"], entry["reason"] = "done", "Terminé"
        elif not f or not plate:
            entry["state"], entry["reason"] = "error", "Fichier introuvable"
        elif item["hold"]:
            entry["state"], entry["reason"] = "hold", "Mis de côté"
        elif entry["remaining"] <= 0:
            entry["state"], entry["reason"] = "launched", "Lancé"
        else:
            entry["state"], entry["reason"] = "waiting", _waiting_reason(item, f, plate, mode)
        out.append(entry)
    last_errors = db.q("""SELECT r.*, p.name AS printer_name FROM runs r LEFT JOIN printers p ON p.id = r.printer_id
                          WHERE r.status='failed' AND r.ended > ? ORDER BY r.ended DESC LIMIT 5""", (time.time() - 6 * 3600,))
    return {"items": out, "auto_dispatch": db.get_setting("auto_dispatch", True),
            "color_match": mode, "recent_failures": last_errors}


def _waiting_reason(item, f, plate, mode) -> str:
    compatible, filament_issues, busy, dirty, disabled = [], [], [], [], []
    for c in hub.connectors.values():
        ok, why = check_printer(item, f, plate, c.state, c.row)
        if not ok:
            continue
        compatible.append(c)
        fok, _, problems = match_filaments(plate, pview(c), mode, f["meta"].get("project_filaments", 0),
                                           item_subs(item))
        if not fok:
            filament_issues.append(f"{c.row['name']} : {problems[0]}")
        elif not c.row.get("queue_enabled", 1):
            disabled.append(c.row["name"])
        elif not c.state["online"] or c.state["status"] not in READY_STATUSES or active_run_for(c.id):
            busy.append(c.row["name"])
        elif not c.row.get("plate_clear"):
            dirty.append(c.row["name"])
    if not compatible:
        reasons = {check_printer(item, f, plate, c.state, c.row)[1] for c in hub.connectors.values()}
        reasons.discard("")
        return "Aucune imprimante compatible" + (f" ({', '.join(sorted(reasons))[:120]})" if reasons else "")
    if dirty:
        return f"Plateau à vider : {', '.join(dirty)}"
    if busy:
        return f"En attente d'une imprimante libre ({', '.join(busy)})"
    if filament_issues:
        return "En attente de bobine · " + " ; ".join(filament_issues[:2])
    if disabled:
        return f"Imprimante(s) hors file : {', '.join(disabled)}"
    if not db.get_setting("auto_dispatch", True):
        return "Lancement automatique désactivé"
    return "Prêt à partir"


# ================================================================ planning

def plan(horizon_h: int = 48) -> dict:
    now = time.time()
    end_h = now + horizon_h * 3600
    cfg = presence_cfg()
    items = [dict(i) for i in _items() if not i["hold"]]
    runs = _active_runs()
    for i in items:
        i["_left"] = _remaining(i, runs)
    files_cache = {fid: library.get(fid) for fid in {i["file_id"] for i in items}}
    mode = db.get_setting("color_match", "approx")
    lanes = []
    avail: dict[int, float] = {}
    conns = sorted(hub.connectors.values(), key=lambda c: c.row.get("sort_order") or 0)
    for c in conns:
        lane = {"printer_id": c.id, "name": c.row["name"], "segments": [], "interventions": [],
                "enabled": bool(c.row.get("queue_enabled", 1))}
        st = c.state
        if st["status"] in ("printing", "paused"):
            rem = (st.get("job") or {}).get("remaining_s") or 0
            run = active_run_for(c.id)
            lane["segments"].append({"start": now, "end": now + rem, "label": (st.get("job") or {}).get("name", ""),
                                     "kind": "current", "paused": st["status"] == "paused",
                                     "file_id": run["file_id"] if run else None, "plate": run["plate"] if run else None})
            t_end = now + rem
            clear_at = next_presence(t_end, cfg)
            lane["interventions"].append({"at": clear_at, "ends": t_end})
            avail[c.id] = clear_at
        elif st["online"] and st["status"] in READY_STATUSES:
            avail[c.id] = now if c.row.get("plate_clear") else next_presence(now, cfg)
            if not c.row.get("plate_clear"):
                lane["interventions"].append({"at": avail[c.id], "ends": now})
        lanes.append(lane)

    lane_by_id = {lane["printer_id"]: lane for lane in lanes}
    by_id = {c.id: c for c in conns}
    guard = 0
    while avail and guard < 300:
        guard += 1
        pid, t = min(avail.items(), key=lambda kv: kv[1])
        c = by_id[pid]
        if t > end_h or not c.row.get("queue_enabled", 1):
            avail.pop(pid)
            continue
        fake_items = [i for i in items if i["_left"] > 0]
        cands = []
        for i in fake_items:
            f = files_cache.get(i["file_id"])
            plate = library.plate_info(f, i["plate"]) if f else None
            if not plate:
                continue
            ok, _ = check_printer(i, f, plate, c.state, c.row)
            fok = ok and match_filaments(plate, pview(c), mode, f["meta"].get("project_filaments", 0),
                                         item_subs(i))[0]
            if fok:
                cands.append((i, None))
        pick = choose(cands, t, files_cache, cfg)
        if not pick:
            avail.pop(pid)
            continue
        item = pick[0]
        item["_left"] -= 1
        dur = est_duration(item, files_cache)
        f = files_cache[item["file_id"]]
        lane_by_id[pid]["segments"].append({"start": t, "end": t + dur, "label": f["name"], "kind": "planned",
                                            "file_id": f["id"], "plate": item["plate"], "queue_id": item["id"]})
        clear_at = next_presence(t + dur, cfg)
        lane_by_id[pid]["interventions"].append({"at": clear_at, "ends": t + dur})
        avail[pid] = clear_at

    upcoming = sorted((iv["at"], lane["name"]) for lane in lanes for iv in lane["interventions"] if iv["at"] >= now - 60)
    return {
        "now": now, "start": now - 3600, "end": end_h,
        "presence_enabled": cfg["enabled"],
        "presence": present_intervals(now - 3600, end_h, cfg) if cfg["enabled"] else [],
        "lanes": lanes,
        "next_intervention": {"at": upcoming[0][0], "printer": upcoming[0][1]} if upcoming else None,
        "unplanned": sum(max(0, i["_left"]) for i in items),
    }


def queue_json(item_id: int) -> dict | None:
    row = db.q1("SELECT * FROM queue WHERE id=?", (item_id,))
    return json.loads(json.dumps(row)) if row else None
