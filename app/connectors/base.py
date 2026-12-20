"""Socle commun des connecteurs d'imprimantes.

Chaque connecteur maintient un état normalisé (self.state) que l'interface
affiche de la même manière quelle que soit la marque :

{
  "online": bool,
  "status": "offline|idle|printing|paused|finished|error",
  "job": {"name", "progress", "layer", "total_layers", "remaining_s", "thumbnail"},
  "temps": [{"key", "label", "current", "target", "settable"}],
  "fans":  [{"key", "label", "value", "settable"}],
  "light": bool | None,
  "slots": [{"unit", "slot", "label", "type", "color", "remain", "active"}],
  "camera": {"type": "mjpeg|go2rtc|snapshot|none", ...},
  "features": [...],
  "detail": str,
}
"""
import asyncio
import logging
import time
from typing import AsyncIterator

log = logging.getLogger("vigie")


def deep_merge(dst: dict, src: dict) -> dict:
    """Fusionne les mises à jour partielles (les listes sont remplacées)."""
    for k, v in src.items():
        if isinstance(v, dict) and isinstance(dst.get(k), dict):
            deep_merge(dst[k], v)
        else:
            dst[k] = v
    return dst


class CommandError(Exception):
    pass


def explain_error(e: Exception) -> str:
    """Message compréhensible pour les erreurs de connexion courantes."""
    text = str(e) or e.__class__.__name__
    low = text.lower()
    if "refused" in low:
        return "Connexion refusée : imprimante éteinte, mauvaise adresse ou service désactivé."
    if "not authorized" in low or "bad user name or password" in low or "401" in low or "403" in low:
        return "Accès refusé : vérifie le code d'accès ou la clé API."
    if "timed out" in low or "timeout" in low or isinstance(e, TimeoutError):
        return "L'imprimante ne répond pas (délai dépassé)."
    if "no route" in low or "unreachable" in low:
        return "Imprimante injoignable sur le réseau."
    return text


class Connector:
    kind = "base"

    def __init__(self, row: dict, hub):
        self.row = row
        self.id = row["id"]
        self.hub = hub
        self.host = row.get("host") or ""
        self.stopping = False
        self.task: asyncio.Task | None = None
        self.console: list[dict] = []
        self.state = {
            "online": False,
            "status": "offline",
            "job": {},
            "temps": [],
            "fans": [],
            "light": None,
            "slots": [],
            "camera": {"type": "none"},
            "features": [],
            "detail": "Connexion…",
        }
        self.alarms: list[dict] = []   # alarmes actives : {code, severity, source, message, link}
        self.go2rtc: tuple[str, str] | None = None   # (nom du flux, source) à déclarer dans go2rtc

    # ----- cycle de vie -----
    def start(self):
        self.task = asyncio.create_task(self._supervise(), name=f"printer-{self.id}")

    async def stop(self):
        self.stopping = True
        if self.task:
            self.task.cancel()
            try:
                await self.task
            except (asyncio.CancelledError, Exception):
                pass
        await self.close()

    async def close(self):
        pass

    async def _supervise(self):
        delay = 2
        while not self.stopping:
            started = time.time()
            try:
                await self.run()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                log.warning("Imprimante %s (%s) : %r", self.id, self.kind, e)
                self.set_offline(explain_error(e))
            if self.stopping:
                break
            # Reconnexion avec attente croissante, remise à zéro si la connexion a tenu.
            delay = 2 if time.time() - started > 60 else min(delay * 2, 60)
            await asyncio.sleep(delay)

    async def run(self):
        raise NotImplementedError

    # ----- état -----
    def publish(self):
        self.hub.on_state(self)

    def set_offline(self, detail: str = "Hors ligne"):
        self.state["online"] = False
        self.state["status"] = "offline"
        self.state["detail"] = detail
        self.publish()

    def log_console(self, direction: str, text: str):
        entry = {"ts": time.time(), "dir": direction, "text": text}
        self.console.append(entry)
        del self.console[:-200]
        self.hub.broadcast({"type": "console", "printer_id": self.id, "entry": entry})

    # ----- commandes (à surcharger) -----
    async def command(self, action: str, **kw):
        raise CommandError(f"Action « {action} » non prise en charge par cette imprimante.")

    # ----- caméra (à surcharger) -----
    async def snapshot(self) -> bytes | None:
        return None

    def mjpeg(self) -> AsyncIterator[bytes] | None:
        return None

    async def thumbnail(self) -> tuple[bytes, str] | None:
        return None
