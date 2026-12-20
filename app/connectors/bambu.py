"""Connecteur Bambu Lab en réseau local (MQTT sur TLS, port 8883).

Prérequis côté imprimante : LAN Only Mode + Developer Mode, code d'accès et numéro de série.
"""
import asyncio
import json
import logging
import secrets
import ssl
import time

import aiomqtt

from .. import bambu_ftp
from ..cameras import BambuJpegCamera, go2rtc_frame, go2rtc_page, go2rtc_register, go2rtc_remove
from .base import CommandError, Connector, deep_merge, explain_error

log = logging.getLogger("vigie")

MODELS = {
    "BL-P001": "X1 Carbon", "BL-P002": "X1", "C13": "X1E",
    "C11": "P1P", "C12": "P1S", "N7": "P2S",
    "N1": "A1 mini", "N2S": "A1",
    "O1D": "H2D", "O1S": "H2S",
}

STATUS = {
    "IDLE": "idle", "PREPARE": "printing", "SLICING": "printing", "RUNNING": "printing",
    "PAUSE": "paused", "FINISH": "finished", "FAILED": "error",
}

# Profils « Generic » de Bambu Studio / Orca, utilisés quand Vigie écrit une bobine sur l'imprimante.
FIL_IDX = {"PLA": "GFL99", "PETG": "GFG99", "ABS": "GFB99", "ASA": "GFB98", "TPU": "GFU99",
           "PA": "GFN99", "PC": "GFC99", "PVA": "GFS99"}
FIL_TEMPS = {"PLA": (190, 230), "PETG": (220, 260), "ABS": (240, 270), "ASA": (240, 270), "TPU": (200, 240),
             "PA": (260, 290), "PC": (260, 290), "PVA": (190, 230)}

CANCEL_CODE = 50348044    # 0x0300400C = annulation volontaire

HMS_LEVEL = {1: "critical", 2: "error", 3: "warning", 4: "info"}


def family(model: str) -> str:
    m = (model or "").upper().replace(" ", "")
    if m.startswith(("X1", "H2", "P2")):
        return "x1"     # caméra RTSPS, ventilateurs aux./caisson, capteur de caisson (X1/H2)
    if m.startswith("P1"):
        return "p1"
    return "a1"


def fan_pct(raw) -> int:
    try:
        return int(round(int(raw) / 15 * 100 / 10) * 10)
    except (TypeError, ValueError):
        return 0


def hms_code(attr: int, code: int) -> str:
    return f"{attr >> 16:04X}_{attr & 0xFFFF:04X}_{code >> 16:04X}_{code & 0xFFFF:04X}"


def _num(v):
    try:
        return float(v) if v not in (None, "", "0") else None
    except (TypeError, ValueError):
        return None


def parse_report(p: dict, model: str) -> dict:
    """Transforme l'objet « print » brut en état normalisé. Testable sans imprimante."""
    fam = family(model)
    gs = p.get("gcode_state") or "IDLE"
    status = STATUS.get(gs, "idle")
    err = p.get("print_error")
    cancelled = gs == "FAILED" and (not isinstance(err, int) or err in (0, CANCEL_CODE))
    if cancelled:
        status = "idle"      # impression arrêtée à la main : l'imprimante est de nouveau prête

    remaining = p.get("mc_remaining_time")
    job = {
        "name": p.get("subtask_name") or p.get("gcode_file") or "",
        "progress": p.get("mc_percent"),
        "layer": p.get("layer_num"),
        "total_layers": p.get("total_layer_num"),
        "remaining_s": int(remaining) * 60 if isinstance(remaining, (int, float)) else None,
    }
    if status == "idle":
        job = {}

    temps = [
        {"key": "nozzle", "label": "Buse", "current": p.get("nozzle_temper"),
         "target": p.get("nozzle_target_temper"), "settable": True, "max": 300},
        {"key": "bed", "label": "Plateau", "current": p.get("bed_temper"),
         "target": p.get("bed_target_temper"), "settable": True, "max": 110},
    ]
    if fam == "x1" and "chamber_temper" in p:
        temps.append({"key": "chamber", "label": "Caisson", "current": p.get("chamber_temper"),
                      "target": None, "settable": False})

    fans = [{"key": "part", "label": "Pièce", "value": fan_pct(p.get("cooling_fan_speed")), "settable": True}]
    if fam in ("x1", "p1"):
        fans.append({"key": "aux", "label": "Auxiliaire", "value": fan_pct(p.get("big_fan1_speed")), "settable": True})
        fans.append({"key": "chamber", "label": "Caisson", "value": fan_pct(p.get("big_fan2_speed")), "settable": True})

    light = None
    for node in p.get("lights_report") or []:
        if node.get("node") == "chamber_light":
            light = node.get("mode") in ("on", "flashing")

    slots = []
    ams = p.get("ams") or {}
    tray_now = str(ams.get("tray_now", "255"))
    for unit in ams.get("ams") or []:
        try:
            uid = int(unit.get("id", 0))
        except (TypeError, ValueError):
            uid = 0
        for tray in unit.get("tray") or []:
            try:
                sid = int(tray.get("id", 0))
            except (TypeError, ValueError):
                sid = 0
            filled = bool(tray.get("tray_type"))
            color = (tray.get("tray_color") or "")[:6]
            remain = tray.get("remain")
            slots.append({
                "unit": uid, "slot": sid,
                "label": f"AMS {uid + 1} · {sid + 1}" if uid < 128 else f"AMS HT · {sid + 1}",
                "type": tray.get("tray_type") or "",
                "name": tray.get("tray_sub_brands") or "",
                "color": f"#{color}" if filled and color else None,
                "remain": remain if isinstance(remain, (int, float)) and remain >= 0 else None,
                "active": tray_now == str(uid * 4 + sid),
                "empty": not filled,
                "uuid": (tray.get("tray_uuid") or "").upper(),       # puce RFID des bobines Bambu
                "net_g": _num(tray.get("tray_weight")),
            })
    vt = p.get("vt_tray") or {}
    if vt.get("tray_type"):
        color = (vt.get("tray_color") or "")[:6]
        slots.append({"unit": 255, "slot": 0, "label": "Bobine externe", "type": vt.get("tray_type"),
                      "name": vt.get("tray_sub_brands") or "", "color": f"#{color}" if color else None,
                      "remain": None, "active": tray_now == "254", "empty": False})

    alarms = []
    for h in p.get("hms") or []:
        try:
            attr, code = int(h.get("attr", 0)), int(h.get("code", 0))
        except (TypeError, ValueError):
            continue
        c = hms_code(attr, code)
        alarms.append({
            "code": f"HMS_{c}", "severity": HMS_LEVEL.get(code >> 16, "warning"), "source": "bambu-hms",
            "message": f"Code HMS {c}",
            "link": f"https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/{c}",
        })
    if isinstance(err, int) and err not in (0, CANCEL_CODE):
        c = f"{err:08X}"
        alarms.append({"code": f"ERR_{c}", "severity": "error", "source": "bambu",
                       "message": f"Erreur d'impression {c[:4]}_{c[4:]}",
                       "link": "https://wiki.bambulab.com/en/hms/error-code"})

    detail = {"printing": "Impression", "paused": "En pause", "finished": "Terminée",
              "error": "Échec", "idle": "Prête"}[status]
    if gs == "PREPARE":
        detail = "Préparation"
    elif cancelled:
        detail = "Annulée"
    return {"status": status, "job": job, "temps": temps, "fans": fans, "light": light,
            "slots": slots, "alarms": alarms, "detail": detail,
            "nozzle_diameter": _num(p.get("nozzle_diameter"))}


class BambuConnector(Connector):
    kind = "bambu"

    def __init__(self, row, hub):
        super().__init__(row, hub)
        self.serial = (row.get("serial") or "").strip()
        self.code = (row.get("access_code") or "").strip()
        self.model = row.get("model") or ""
        self.fam = family(self.model)
        self.raw: dict = {}
        self.client: aiomqtt.Client | None = None
        self.last_msg = 0.0
        self.stream_name = f"vigie_{self.id}"
        self.jpeg_cam = BambuJpegCamera(self.host, self.code) if self.fam != "x1" else None
        self.state["features"] = ["pause", "resume", "stop", "gcode", "temps", "fans", "light", "jog", "home"]
        if self.fam == "x1":
            self.go2rtc = (self.stream_name, f"rtspx://bblp:{self.code}@{self.host}:322/streaming/live/1")
            self.state["camera"] = {"type": "go2rtc", "page": go2rtc_page(self.stream_name), "snapshot": True}
        else:
            self.state["camera"] = {"type": "mjpeg", "snapshot": True}

    async def run(self):
        if not (self.host and self.serial and self.code):
            self.set_offline("Adresse IP, numéro de série et code d'accès requis.")
            await asyncio.sleep(3600)
            return
        if self.go2rtc:
            await go2rtc_register(*self.go2rtc)
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        async with aiomqtt.Client(
            hostname=self.host, port=int(self.row.get("port") or 8883), username="bblp", password=self.code,
            tls_context=ctx, identifier=f"vigie-{secrets.token_hex(4)}", keepalive=60, timeout=30,
        ) as client:
            self.client = client
            await client.subscribe(f"device/{self.serial}/report")
            await self._pushall()
            refresher = asyncio.create_task(self._refresh_loop())
            try:
                async for message in client.messages:
                    self._on_message(message.payload)
            finally:
                refresher.cancel()
                self.client = None
        self.set_offline("Connexion MQTT fermée")

    async def _refresh_loop(self):
        # Les A1/P1 n'envoient que les changements : on redemande l'état complet régulièrement.
        while True:
            await asyncio.sleep(300)
            await self._pushall()

    async def _pushall(self):
        await self._publish({"pushing": {"sequence_id": "0", "command": "pushall", "version": 1, "push_target": 1}})

    async def set_filament(self, slot: dict, ftype: str, color: str):
        """Écrit la matière et la couleur d'un logement AMS (ou de la bobine externe) sur l'imprimante."""
        ftype = (ftype or "PLA").upper()
        tmin, tmax = FIL_TEMPS.get(ftype, (190, 250))
        external = slot["unit"] == 255
        await self._publish({"print": {
            "sequence_id": "0", "command": "ams_filament_setting",
            "ams_id": 255 if external else slot["unit"], "tray_id": 254 if external else slot["slot"],
            "tray_info_idx": FIL_IDX.get(ftype, ""), "tray_color": (color or "#FFFFFF").lstrip("#").upper()[:6] + "FF",
            "nozzle_temp_min": tmin, "nozzle_temp_max": tmax, "tray_type": ftype,
        }})
        await self._publish({"pushing": {"sequence_id": "0", "command": "pushall"}})

    async def _publish(self, payload: dict):
        if not self.client:
            raise CommandError("Imprimante non connectée.")
        await self.client.publish(f"device/{self.serial}/request", json.dumps(payload))

    def _on_message(self, payload: bytes):
        try:
            data = json.loads(payload)
        except ValueError:
            return
        self.last_msg = time.time()
        if "print" in data:
            deep_merge(self.raw, data["print"])
            if "hms" in data["print"]:
                self.raw["hms"] = data["print"]["hms"]
            parsed = parse_report(self.raw, self.model)
            self.alarms = parsed.pop("alarms")
            self.state.update(parsed)
            self.state["online"] = True
            self.publish()

    async def command(self, action: str, **kw):
        if action in ("pause", "resume", "stop"):
            await self._publish({"print": {"sequence_id": "0", "command": action, "param": ""}})
        elif action == "gcode":
            text = (kw.get("gcode") or "").strip()
            if not text:
                raise CommandError("G-code vide.")
            self.log_console("out", text)
            await self._gcode(text)
        elif action == "set_temp":
            value = int(float(kw.get("value", 0)))
            g = {"nozzle": "M104 S{}", "bed": "M140 S{}"}.get(kw.get("key"))
            if not g:
                raise CommandError("Cette température n'est pas réglable.")
            await self._gcode(g.format(value))
        elif action == "set_fan":
            idx = {"part": 1, "aux": 2, "chamber": 3}.get(kw.get("key"))
            if not idx:
                raise CommandError("Ventilateur inconnu.")
            pct = max(0, min(100, int(float(kw.get("value", 0)))))
            await self._gcode(f"M106 P{idx} S{int(pct * 255 / 100 + 0.5)}")
        elif action == "light":
            mode = "on" if kw.get("on") else "off"
            await self._publish({"system": {"sequence_id": "0", "command": "ledctrl", "led_node": "chamber_light",
                                            "led_mode": mode, "led_on_time": 500, "led_off_time": 500,
                                            "loop_times": 0, "interval_time": 0}})
        elif action == "home":
            await self._gcode("G28")
        elif action == "jog":
            axis = str(kw.get("axis", "")).upper()
            dist = float(kw.get("distance", 0))
            if axis not in ("X", "Y", "Z") or not dist:
                raise CommandError("Déplacement invalide.")
            feed = 600 if axis == "Z" else 3000
            await self._gcode(f"G91\nG0 {axis}{dist:g} F{feed}\nG90")
        else:
            await super().command(action, **kw)

    async def _gcode(self, text: str):
        await self._publish({"print": {"sequence_id": "0", "command": "gcode_line", "param": text + "\n"}})

    # ----- fichiers -----
    ftp_port = 990

    async def start_file(self, local, remote_name: str, display: str, plate: int, ams_mapping: list[int] | None):
        """Envoie un .3mf tranché en FTPS puis lance la plaque demandée."""
        if not remote_name.lower().endswith(".3mf"):
            raise CommandError("Les Bambu impriment des fichiers .3mf tranchés.")
        try:
            await asyncio.to_thread(bambu_ftp.upload, self.host, self.code, local, remote_name, self.ftp_port)
        except Exception as e:  # noqa: BLE001
            log.warning("FTPS %s : %r", self.host, e)
            text = str(e)
            hint = ("Vérifie qu'une carte microSD est insérée et qu'il reste de la place."
                    if text.startswith(("550", "552", "553")) else
                    "Le transfert a été coupé en cours de route ; réessaie (le Wi-Fi de l'imprimante est peut-être faible)."
                    if text.startswith("426") else
                    "Vérifie qu'une carte microSD est insérée dans l'imprimante.")
            raise CommandError(f"Envoi du fichier (FTPS, port 990) impossible : {explain_error(e)} {hint}") from e
        if not self.client:
            raise CommandError("Fichier envoyé, mais la connexion MQTT est coupée : impression non lancée.")
        mapping = list(ams_mapping or [])
        use_ams = any(0 <= m < 254 for m in mapping)
        await self._publish({"print": {
            "sequence_id": "0", "command": "project_file", "param": f"Metadata/plate_{plate}.gcode",
            "project_id": "0", "profile_id": "0", "task_id": "0", "subtask_id": "0", "subtask_name": display,
            "file": remote_name, "url": f"ftp:///{remote_name}", "md5": "",
            "timelapse": False, "bed_type": "auto", "bed_levelling": True, "bed_leveling": True,
            "flow_cali": False, "vibration_cali": False, "layer_inspect": False,
            "use_ams": use_ams, "ams_mapping": mapping if mapping else [0],
        }})

    async def list_files(self) -> list[dict]:
        return await asyncio.to_thread(bambu_ftp.list_files, self.host, self.code, self.ftp_port)

    async def download(self, remote_path: str, local) -> None:
        await asyncio.to_thread(bambu_ftp.download, self.host, self.code, remote_path, local, self.ftp_port)

    async def snapshot(self):
        if self.fam == "x1":
            return await go2rtc_frame(self.stream_name)
        return await self.jpeg_cam.snapshot()

    def mjpeg(self):
        return self.jpeg_cam.stream() if self.jpeg_cam else None

    async def close(self):
        if self.jpeg_cam:
            await self.jpeg_cam.close()
        if self.fam == "x1":
            await go2rtc_remove(self.stream_name)
