"""Hub central : connecteurs actifs, diffusion temps réel, alarmes et historique."""
import asyncio
import json
import logging
import time

from fastapi import WebSocket

from . import db, notifications

log = logging.getLogger("vigie")

SEVERITY_ORDER = {"critical": 0, "error": 1, "warning": 2, "info": 3}


class Hub:
    def __init__(self):
        self.connectors: dict[int, object] = {}
        self.clients: set[WebSocket] = set()
        self._last_sent: dict[int, float] = {}
        self._pending: set[int] = set()
        self._prev_status: dict[int, str] = {}
        self._open_job: dict[int, int] = {}
        self._offline_since: dict[int, float] = {}
        self._alarm_cache: dict[int, dict] = {}

    # ---------- connecteurs ----------
    def make_connector(self, row: dict):
        from .connectors.bambu import BambuConnector
        from .connectors.demo import DemoConnector
        from .connectors.moonraker import MoonrakerConnector
        cls = {"bambu": BambuConnector, "moonraker": MoonrakerConnector, "demo": DemoConnector}.get(row["kind"])
        if not cls:
            raise ValueError(f"Type d'imprimante inconnu : {row['kind']}")
        return cls(row, self)

    async def start_all(self):
        # Les travaux restés « en cours » lors d'un arrêt du serveur sont clôturés.
        db.ex("UPDATE jobs SET status='interrupted', ended=? WHERE ended IS NULL", (time.time(),))
        for row in db.q("SELECT * FROM printers WHERE enabled=1"):
            await self.add(row)

    async def add(self, row: dict):
        if row["id"] in self.connectors:
            await self.remove(row["id"])
        c = self.make_connector(row)
        self.connectors[row["id"]] = c
        c.start()

    async def remove(self, pid: int):
        c = self.connectors.pop(pid, None)
        if c:
            await c.stop()
        self.broadcast({"type": "removed", "printer_id": pid})

    async def stop_all(self):
        for pid in list(self.connectors):
            c = self.connectors.pop(pid)
            await c.stop()

    # ---------- diffusion ----------
    def printer_payload(self, c) -> dict:  # noqa: D401
        row = c.row
        return {
            "id": c.id,
            "name": row["name"],
            "kind": row["kind"],
            "model": row.get("model") or "",
            "host": row.get("host") or "",
            "room": row.get("room") or "",
            "tags": [t.strip() for t in (row.get("tags") or "").split(",") if t.strip()],
            "sort_order": row.get("sort_order") or 0,
            "plate_clear": bool(row.get("plate_clear")),
            "queue_enabled": bool(row.get("queue_enabled", 1)),
            **c.state,
            "slots": production_overrides(row, c.state.get("slots") or []),
            "run": self._run_info(c.id),
            "alarms": c.alarms,
        }

    def _run_info(self, pid: int) -> dict | None:
        """Travail de la file en cours sur cette imprimante (pour afficher la bonne miniature)."""
        r = db.q1("""SELECT r.id, r.file_id, r.plate, r.queue_id, f.name FROM runs r LEFT JOIN files f ON f.id = r.file_id
                     WHERE r.printer_id=? AND r.status IN ('starting','printing') ORDER BY r.id DESC LIMIT 1""", (pid,))
        return r

    def on_state(self, c):
        """Appelé par un connecteur à chaque changement. Envoi limité à 2/s par imprimante."""
        self._track_jobs(c)
        self._sync_alarms(c)
        notifications.hub_state(c)     # notifications poussées (ntfy) : ne lève jamais d'exception
        if c.row.get("kind") == "bambu":
            try:
                from .stock import sync_rfid      # import tardif : stock importe hub
                sync_rfid(c)
            except Exception:  # noqa: BLE001
                log.exception("Suivi RFID")
        now = time.monotonic()
        last = self._last_sent.get(c.id, 0)
        if now - last >= 0.5:
            self._send_state(c)
        elif c.id not in self._pending:
            self._pending.add(c.id)
            asyncio.get_event_loop().call_later(0.5 - (now - last), self._flush, c.id)

    def _flush(self, pid: int):
        self._pending.discard(pid)
        c = self.connectors.get(pid)
        if c:
            self._send_state(c)

    def _send_state(self, c):
        self._last_sent[c.id] = time.monotonic()
        self.broadcast({"type": "state", "printer": self.printer_payload(c)})

    def broadcast(self, msg: dict):
        if msg.get("type") == "queue":
            notifications.hub_queue()  # un travail attend peut-être un plateau à vider
        if not self.clients:
            return
        data = json.dumps(msg)
        for ws in list(self.clients):
            asyncio.ensure_future(self._safe_send(ws, data))

    async def _safe_send(self, ws: WebSocket, data: str):
        try:
            await ws.send_text(data)
        except Exception:  # noqa: BLE001
            self.clients.discard(ws)

    def snapshot(self) -> list[dict]:
        return [self.printer_payload(c) for c in self.connectors.values()]

    # ---------- historique des impressions ----------
    def _track_jobs(self, c):
        status = c.state["status"]
        prev = self._prev_status.get(c.id)
        self._prev_status[c.id] = status
        if status == prev:
            return
        now = time.time()
        name = c.state.get("job", {}).get("name") or ""
        active = status in ("printing", "paused")
        if active and c.id not in self._open_job:
            self._open_job[c.id] = db.ex(
                "INSERT INTO jobs(printer_id, name, started, status) VALUES(?,?,?,'printing')", (c.id, name, now))
        elif not active and c.id in self._open_job and status != "offline":
            job_id = self._open_job.pop(c.id)
            # Une impression vient de se terminer (lancée par Vigie ou non) : le plateau est occupé.
            db.ex("UPDATE printers SET plate_clear=0 WHERE id=?", (c.id,))
            c.row["plate_clear"] = 0
            result = {"finished": "finished", "error": "error"}.get(status, "cancelled")
            db.ex("""UPDATE jobs SET ended=?, status=?, duration_s=? - started,
                     name=CASE WHEN name='' THEN ? ELSE name END WHERE id=?""",
                  (now, result, now, name, job_id))
            self.broadcast({"type": "job", "printer_id": c.id, "status": result, "name": name})

    # ---------- alarmes unifiées ----------
    def _sync_alarms(self, c):
        now = time.time()
        current = {a["code"]: a for a in c.alarms}

        # Alarme « hors ligne » après 2 minutes sans connexion.
        if c.state["status"] == "offline":
            since = self._offline_since.setdefault(c.id, now)
            if now - since > 120:
                current["OFFLINE"] = {"code": "OFFLINE", "severity": "warning", "source": "vigie",
                                      "message": "Imprimante injoignable", "link": ""}
        else:
            self._offline_since.pop(c.id, None)

        # Cache mémoire des alarmes actives : évite une requête SQL à chaque message de l'imprimante.
        if c.id not in self._alarm_cache:
            self._alarm_cache[c.id] = {a["code"]: a for a in
                                       db.q("SELECT * FROM alarms WHERE printer_id=? AND active=1", (c.id,))}
        stored = self._alarm_cache[c.id]
        if set(current) == set(stored):
            return
        for code, a in current.items():
            if code not in stored:
                aid = db.ex("""INSERT INTO alarms(printer_id, ts, severity, source, code, message, link)
                               VALUES(?,?,?,?,?,?,?)""",
                            (c.id, now, a["severity"], a["source"], code, a.get("message", ""), a.get("link", "")))
                stored[code] = {"id": aid, "code": code}
                self.broadcast({"type": "alarm", "alarm": {**a, "id": aid, "printer_id": c.id, "ts": now,
                                                          "active": 1, "printer_name": c.row["name"]}})
        for code, a in list(stored.items()):
            if code not in current:
                stored.pop(code)
                db.ex("UPDATE alarms SET active=0, cleared_ts=? WHERE id=?", (now, a["id"]))
                self.broadcast({"type": "alarm_cleared", "id": a["id"], "printer_id": c.id})


hub = Hub()


def production_overrides(row, slots):
    from .production import apply_overrides   # import tardif : production importe hub
    return apply_overrides(row, slots)
