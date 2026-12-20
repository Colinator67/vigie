"""Imprimante de démonstration : simule une impression pour tester l'interface sans matériel."""
import asyncio
import random
import time

from .base import CommandError, Connector

JOBS = ["Support_casque_PLA.3mf", "Engrenage_x12_PETG.gcode", "Boitier_ESP32_v3.3mf", "Vase_spirale.gcode"]


class DemoConnector(Connector):
    kind = "demo"

    def __init__(self, row, hub):
        super().__init__(row, hub)
        self.status = "printing"
        self.progress = random.uniform(5, 60)
        self.duration = random.randint(40, 300) * 60
        self.job = random.choice(JOBS)
        self.nozzle_t, self.bed_t = 220, 60
        self.fan = 100
        self.light = True
        self.state["features"] = ["pause", "resume", "stop", "gcode", "temps", "fans", "light", "jog", "home"]
        self.state["camera"] = {"type": "none"}

    async def run(self):
        while True:
            if self.status == "printing":
                self.progress += 100 / self.duration * 2 * 20   # accéléré x20
                if self.progress >= 100:
                    self.progress, self.status = 100, "finished"
            self._refresh()
            await asyncio.sleep(2)

    def _refresh(self):
        printing = self.status in ("printing", "paused")
        noz_target = self.nozzle_t if printing else 0
        bed_target = self.bed_t if printing else 0
        jitter = random.uniform(-0.6, 0.6)
        self.state.update({
            "online": True,
            "status": self.status,
            "detail": {"printing": "Impression", "paused": "En pause", "finished": "Terminée",
                       "idle": "Prête"}.get(self.status, ""),
            "job": {} if self.status == "idle" else {
                "name": self.job, "progress": round(self.progress),
                "layer": int(self.progress * 2.4), "total_layers": 240,
                "remaining_s": int(self.duration * (100 - self.progress) / 100),
            },
            "temps": [
                {"key": "nozzle", "label": "Buse", "current": round((noz_target or 27) + jitter, 1),
                 "target": noz_target, "settable": True, "max": 300},
                {"key": "bed", "label": "Plateau", "current": round((bed_target or 25) + jitter / 3, 1),
                 "target": bed_target, "settable": True, "max": 110},
            ],
            "fans": [{"key": "part", "label": "Pièce", "value": self.fan if printing else 0, "settable": True}],
            "light": self.light,
            "slots": [
                {"unit": 0, "slot": i, "label": f"AMS 1 · {i + 1}", "type": t, "name": "", "color": c,
                 "remain": r, "active": i == 1, "empty": False}
                for i, (t, c, r) in enumerate([("PLA", "#F4F4F0", 80), ("PLA", "#1E6FD9", 45),
                                               ("PETG", "#222222", 95), ("PLA", "#E8542F", 12)])
            ],
        })
        self.publish()

    async def start_file(self, local, remote_name, display, plate, ams_mapping=None):
        self.job, self.status, self.progress = display, "printing", 0
        self.duration = random.randint(20, 90) * 60
        self._refresh()

    async def list_files(self):
        return [{"path": f"demo/{j}", "name": j, "size": 0} for j in JOBS]

    async def command(self, action: str, **kw):
        if action == "pause" and self.status == "printing":
            self.status = "paused"
        elif action == "resume" and self.status == "paused":
            self.status = "printing"
        elif action == "stop":
            self.status, self.progress = "idle", 0
        elif action == "light":
            self.light = bool(kw.get("on"))
        elif action == "set_temp":
            if kw.get("key") == "nozzle":
                self.nozzle_t = float(kw.get("value", 0))
            elif kw.get("key") == "bed":
                self.bed_t = float(kw.get("value", 0))
        elif action == "set_fan":
            self.fan = int(float(kw.get("value", 0)))
        elif action == "gcode":
            self.log_console("out", kw.get("gcode", ""))
            self.log_console("in", "ok (démo)")
        elif action in ("home", "jog"):
            pass
        else:
            raise CommandError(f"Action « {action} » non prise en charge.")
        self._refresh()
