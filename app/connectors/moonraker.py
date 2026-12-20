"""Connecteur Klipper via l'API Moonraker (WebSocket JSON-RPC, port 7125 par défaut)."""
import asyncio
import itertools
import json
import logging
import re
import time
from urllib.parse import quote, urljoin

import httpx
import websockets

from ..cameras import go2rtc_frame, go2rtc_page, go2rtc_register, go2rtc_remove, http_mjpeg_frames, http_snapshot
from .base import CommandError, Connector, deep_merge

log = logging.getLogger("vigie")

EXTRUDER_RE = re.compile(r"^extruder\d*$")
FIL_SENSOR_RE = re.compile(r"^filament_switch_sensor filament\d+$")
HOTEND_FAN_RE = re.compile(r"^fan_generic e\d+_fan$")   # ventilateurs de tête (Snapmaker U1) : gérés par le firmware
STATUS = {"printing": "printing", "paused": "paused", "complete": "finished", "cancelled": "idle",
          "error": "error", "standby": "idle"}
MJPEG_SERVICES = {"mjpegstreamer", "mjpegstreamer-adaptive", "uv4l-mjpeg", "ipstream", "jmuxer-stream"}


def pick_objects(objects: list[str]) -> list[str]:
    base = ["webhooks", "print_stats", "virtual_sdcard", "display_status", "toolhead", "heater_bed", "fan",
            "idle_timeout", "print_task_config", "save_variables"]
    out = [o for o in base if o in objects]
    for o in objects:
        if EXTRUDER_RE.match(o) or o.startswith("heater_generic "):
            out.append(o)
        elif o.startswith("fan_generic ") and not HOTEND_FAN_RE.match(o):
            out.append(o)
        elif o.startswith("temperature_sensor ") and any(w in o.lower() for w in ("chamber", "cavity", "enclosure")):
            out.append(o)
        elif o.startswith("output_pin ") and any(w in o.lower() for w in ("light", "led", "lamp")):
            out.append(o)
        elif o.startswith("led ") or o.startswith("neopixel "):
            out.append(o)
        elif FIL_SENSOR_RE.match(o):
            out.append(o)
    return out


# Macro installée par Vigie sur les imprimantes Klipper qui ne retiennent pas leurs bobines (ex. ZR Ultra) :
# « VIGIE_SPOOL T=0 TYPE=PLA COLOR=FFFFFF » se lance depuis l'écran / Fluidd / Mainsail de l'imprimante et
# enregistre la bobine dans save_variables (des nombres seulement, pour éviter tout souci de guillemets).
SPOOL_TYPES = ["PLA", "PETG", "ABS", "ASA", "TPU", "PA", "PC", "PVA", "HIPS", "PLA-CF", "PETG-CF", "PA-CF",
               "PLA+", "PET", "PP", "PA6", "PA12"]
SPOOL_MACRO = """# Ajouté par Vigie : déclare la bobine chargée sur une tête (lu par Vigie).
# Exemple : VIGIE_SPOOL T=0 TYPE=PLA COLOR=FFFFFF     (TYPE vide = tête vide)
[gcode_macro VIGIE_SPOOL]
description: Declare spool on a toolhead for Vigie (T=0 TYPE=PLA COLOR=FFFFFF)
gcode:
  {% set types = %TYPES% %}
  {% set t = params.T|default(0)|int %}
  {% set ty = params.TYPE|default("")|upper %}
  {% set co = params.COLOR|default("FFFFFF")|upper|replace("#", "") %}
  {% if ty and ty not in types %}
    {action_raise_error("Matiere inconnue : " ~ ty ~ ". Possibles : " ~ types|join(", "))}
  {% endif %}
  SAVE_VARIABLE VARIABLE=vigie_t{t}_type VALUE={types.index(ty) if ty else -1}
  SAVE_VARIABLE VARIABLE=vigie_t{t}_color VALUE={co|int(0, 16)}
  {action_respond_info("Vigie : tete " ~ (t + 1) ~ " = " ~ (ty or "vide") ~ " #" ~ co)}
""".replace("%TYPES%", json.dumps(SPOOL_TYPES))


def printer_spools(raw: dict, n: int) -> list[dict]:
    """Bobines enregistrées sur l'imprimante par la macro VIGIE_SPOOL (vide si jamais utilisée)."""
    var = ((raw.get("save_variables") or {}).get("variables")) or {}
    out = []
    for i in range(n):
        t, c = var.get(f"vigie_t{i}_type"), var.get(f"vigie_t{i}_color")
        if not isinstance(t, int):
            out.append(None)
            continue
        ftype = SPOOL_TYPES[t] if 0 <= t < len(SPOOL_TYPES) else ""
        color = f"#{int(c):06X}" if isinstance(c, int) and 0 <= c <= 0xFFFFFF else ""
        out.append({"type": ftype, "color": color, "from_printer": True})
    return out


def manual_slots(raw: dict, extruders: list[str], active_ext: str | None, manual: list | None) -> list[dict]:
    """Bobines des imprimantes qui ne les annoncent pas (ex. ZR Ultra) : enregistrées sur l'imprimante par la
    macro VIGIE_SPOOL (prioritaires), sinon déclarées dans Vigie.
    Un capteur « filament_switch_sensor filamentN » qui ne voit rien marque la tête comme vide."""
    stored = printer_spools(raw, len(extruders))
    manual = [stored[i] if i < len(stored) and stored[i] is not None else
              ((manual or [])[i] if i < len(manual or []) else None) for i in range(len(extruders))]
    if not any((m or {}).get("type") for m in manual):
        return []
    slots = []
    for i, k in enumerate(extruders):
        m = manual[i] if i < len(manual) and manual[i] else {}
        sensor = raw.get(f"filament_switch_sensor filament{i}")
        detected = sensor.get("filament_detected") if isinstance(sensor, dict) else None
        ftype = (m.get("type") or "").strip()
        empty = not ftype or detected is False
        slots.append({
            "unit": 0, "slot": i, "label": "Buse" if len(extruders) == 1 else f"Tête {i + 1}",
            "type": ftype,
            "name": ("enregistrée sur l'imprimante" if m.get("from_printer") else "déclarée dans Vigie")
                    + (" · aucun filament détecté" if ftype and detected is False else ""),
            "color": (m.get("color") or None) if not empty else None,
            "remain": None, "empty": empty, "active": active_ext == k, "manual": True,
        })
    return slots


def _label(name: str) -> str:
    return name.split(" ", 1)[-1].replace("_", " ").capitalize()


def parse_snapmaker_slots(cfg: dict | None, active_ext: str | None) -> list[dict]:
    """Bobines des 4 têtes de la Snapmaker U1 (objet Klipper « print_task_config », lu par RFID ou saisi à l'écran)."""
    if not cfg or not cfg.get("filament_exist"):
        return []
    def at(key, i, default=None):
        v = cfg.get(key) or []
        return v[i] if i < len(v) else default
    slots = []
    for i, exists in enumerate(cfg["filament_exist"]):
        ftype = at("filament_type", i, "")
        sub = at("filament_sub_type", i, "")
        vendor = at("filament_vendor", i, "")
        rgba = str(at("filament_color_rgba", i, "") or "")
        ftype = "" if ftype == "NONE" else ftype
        name = " ".join(x for x in (vendor, sub) if x and x != "NONE")
        empty = not exists or not ftype
        slots.append({
            "unit": 0, "slot": i, "label": f"Tête {i + 1}", "type": ftype, "name": name,
            "color": f"#{rgba[:6]}" if not empty and len(rgba) >= 6 else None,
            "remain": None, "empty": empty,
            "active": active_ext == ("extruder" if i == 0 else f"extruder{i}"),
        })
    return slots


def parse_status(raw: dict, meta: dict, manual: list | None = None) -> dict:
    """État Klipper brut → état normalisé. Testable sans imprimante."""
    ps = raw.get("print_stats") or {}
    wh = raw.get("webhooks") or {}
    st = ps.get("state") or "standby"
    status = STATUS.get(st, "idle")
    alarms = []
    klippy = wh.get("state", "ready")
    if klippy in ("shutdown", "error"):
        status = "error"
        alarms.append({"code": f"KLIPPY_{klippy.upper()}", "severity": "critical", "source": "klipper",
                       "message": (wh.get("state_message") or "Klipper arrêté").strip()[:300], "link": ""})
    elif klippy == "startup":
        status = "idle"
    if st == "error":
        alarms.append({"code": "PRINT_ERROR", "severity": "error", "source": "klipper",
                       "message": (ps.get("message") or "Erreur d'impression").strip()[:300], "link": ""})

    job = {}
    if status in ("printing", "paused", "finished", "error") and ps.get("filename"):
        ds = raw.get("display_status") or {}
        vsd = raw.get("virtual_sdcard") or {}
        prog = ds.get("progress") or vsd.get("progress") or 0
        info = ps.get("info") or {}
        est = meta.get("estimated_time")
        elapsed = ps.get("print_duration") or 0
        remaining = None
        if status in ("printing", "paused"):
            if est and prog:
                remaining = max(0, int(est * (1 - prog)))
            elif prog > 0.02 and elapsed:
                remaining = max(0, int(elapsed / prog - elapsed))
        job = {
            "name": ps.get("filename", "").rsplit("/", 1)[-1],
            "progress": round(prog * 100) if status != "finished" else 100,
            "layer": info.get("current_layer"),
            "total_layers": info.get("total_layer") or meta.get("layer_count"),
            "remaining_s": remaining,
            "thumbnail": bool(meta.get("thumbnails")),
        }

    temps, fans, light = [], [], None
    extruders = sorted(k for k in raw if EXTRUDER_RE.match(k))
    active_ext = (raw.get("toolhead") or {}).get("extruder")
    for k in extruders:
        v = raw[k]
        label = "Buse" if len(extruders) == 1 else f"Tête {int(k[8:] or 0) + 1}"
        temps.append({"key": k, "label": label, "current": v.get("temperature"), "target": v.get("target"),
                      "settable": True, "max": 320, "active": len(extruders) > 1 and k == active_ext})
    if "heater_bed" in raw:
        v = raw["heater_bed"]
        temps.append({"key": "heater_bed", "label": "Plateau", "current": v.get("temperature"),
                      "target": v.get("target"), "settable": True, "max": 120})
    for k, v in raw.items():
        if k.startswith("heater_generic "):
            temps.append({"key": k, "label": _label(k), "current": v.get("temperature"),
                          "target": v.get("target"), "settable": True, "max": 80})
        elif k.startswith("temperature_sensor "):
            temps.append({"key": k, "label": _label(k), "current": v.get("temperature"),
                          "target": None, "settable": False})
    if "fan" in raw:
        fans.append({"key": "fan", "label": "Pièce", "value": round((raw["fan"].get("speed") or 0) * 100),
                     "settable": True})
    for k, v in raw.items():
        if k.startswith("fan_generic "):
            fans.append({"key": k, "label": _label(k), "value": round((v.get("speed") or 0) * 100), "settable": True})
        elif k.startswith("output_pin "):
            light = (v.get("value") or 0) > 0
        elif k.startswith(("led ", "neopixel ")) and light is None:
            data = v.get("color_data") or []
            light = any(sum(c) > 0 for c in data)

    detail = {"printing": "Impression", "paused": "En pause", "finished": "Terminée", "error": "Erreur",
              "idle": "Prête"}[status]
    if klippy == "startup":
        detail = "Klipper démarre…"
    slots = parse_snapmaker_slots(raw.get("print_task_config"), active_ext)
    can_remap = bool(slots)          # seule la U1 sait rediriger un filament vers une autre tête
    if not slots:
        slots = manual_slots(raw, extruders, active_ext, manual)
    return {"status": status, "job": job, "temps": temps, "fans": fans, "light": light, "slots": slots,
            "alarms": alarms, "detail": detail, "can_remap": can_remap,
            "declarable": 0 if can_remap else len(extruders),
            "spool_write": "u1" if can_remap else None}


MAP_TABLE_RE = re.compile(r'MAP_TABLE=("?)\[.*?\]\]?\1(?=\s|$)', re.M)


def rewrite_map_table(local, pairs: list[tuple[int, int]]):
    """Si le G-code fixe lui-même la correspondance des têtes (SET_PRINT_TASK_PARAMETERS MAP_TABLE=…),
    on la remplace dans une copie par celle choisie par Vigie. Sinon, on renvoie le fichier d'origine."""
    from pathlib import Path
    path = Path(local)
    text = path.read_text(encoding="utf-8", errors="surrogateescape")
    if "MAP_TABLE=" not in text:
        return path
    value = "[" + ",".join(f"[{a},{b}]" for a, b in pairs) + "]"
    new = MAP_TABLE_RE.sub(f'MAP_TABLE="{value}"', text)
    out = path.with_name(path.stem + ".remap.part")
    out.write_text(new, encoding="utf-8", errors="surrogateescape")
    return out


class MoonrakerConnector(Connector):
    kind = "moonraker"

    def __init__(self, row, hub):
        super().__init__(row, hub)
        self.port = int(row.get("port") or 7125)
        self.api_key = (row.get("api_key") or "").strip()
        self.base = f"http://{self.host}:{self.port}"
        self.ws = None
        self.ids = itertools.count(1)
        self.pending: dict[int, asyncio.Future] = {}
        self.raw: dict = {}
        self.meta: dict = {}
        self.meta_for = None
        self.objects: list[str] = []
        self.webcam: dict | None = None
        self.stream_name = f"vigie_{self.id}"
        self.monitor_ts = 0.0
        self.state["features"] = ["pause", "resume", "stop", "gcode", "temps", "fans", "jog", "home", "estop"]

    def _headers(self):
        return {"X-Api-Key": self.api_key} if self.api_key else {}

    async def run(self):
        url = f"ws://{self.host}:{self.port}/websocket"
        if self.api_key:
            async with httpx.AsyncClient(timeout=8) as c:
                r = await c.get(f"{self.base}/access/oneshot_token", headers=self._headers())
                r.raise_for_status()
                url += f"?token={r.json()['result']}"
        async with websockets.connect(url, max_size=16 * 2**20, ping_interval=20, open_timeout=10) as ws:
            self.ws = ws
            reader = asyncio.create_task(self._reader())
            try:
                await self._setup()
                await reader
            finally:
                reader.cancel()
                self.ws = None
                for f in self.pending.values():
                    if not f.done():
                        f.set_exception(CommandError("Connexion perdue"))
                self.pending.clear()
        self.set_offline("Connexion Moonraker fermée")

    async def _reader(self):
        async for message in self.ws:
            try:
                msg = json.loads(message)
            except ValueError:
                continue
            mid = msg.get("id")
            if mid is not None and mid in self.pending:
                fut = self.pending.pop(mid)
                if not fut.done():
                    if "error" in msg:
                        fut.set_exception(CommandError(msg["error"].get("message", "Erreur Moonraker")))
                    else:
                        fut.set_result(msg.get("result"))
                continue
            method = msg.get("method")
            params = msg.get("params") or []
            if method == "notify_status_update" and params:
                deep_merge(self.raw, params[0])
                self._recompute()
            elif method == "notify_klippy_ready":
                asyncio.create_task(self._subscribe())
            elif method in ("notify_klippy_shutdown", "notify_klippy_disconnected"):
                self.raw.setdefault("webhooks", {})["state"] = "shutdown" if "shutdown" in method else "startup"
                self._recompute()
            elif method == "notify_gcode_response" and params:
                self.log_console("in", str(params[0]))

    async def call(self, method: str, params: dict | None = None, timeout: float = 15):
        if not self.ws:
            raise CommandError("Imprimante non connectée.")
        mid = next(self.ids)
        fut = asyncio.get_running_loop().create_future()
        self.pending[mid] = fut
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "method": method, "params": params or {}, "id": mid}))
        return await asyncio.wait_for(fut, timeout)

    async def _setup(self):
        await self.call("server.connection.identify", {
            "client_name": "Vigie", "version": "0.1", "type": "other", "url": "https://localhost"})
        await self._load_webcam()
        await self._subscribe()

    async def _subscribe(self):
        for _ in range(60):
            info = await self.call("printer.info")
            if info.get("state") == "ready":
                break
            self.raw.setdefault("webhooks", {}).update({"state": info.get("state"),
                                                        "state_message": info.get("state_message")})
            self._recompute()
            await asyncio.sleep(5)
        self.objects = (await self.call("printer.objects.list"))["objects"]
        subs = pick_objects(self.objects)
        res = await self.call("printer.objects.subscribe", {"objects": {o: None for o in subs}})
        self.raw = res.get("status", {})
        if any(o.startswith(("output_pin ", "led ", "neopixel ")) for o in subs):
            self.state["features"] = sorted(set(self.state["features"]) | {"light"})
        self._recompute()

    async def _load_webcam(self):
        override = (self.row.get("camera_url") or "").strip()
        if override:
            self._set_camera_from_url(override, override)
            return
        try:
            cams = (await self.call("server.webcams.list")).get("webcams", [])
        except Exception:  # noqa: BLE001
            cams = []
        cams = [c for c in cams if c.get("enabled", True)]
        if not cams:
            # Snapmaker U1 (firmware d'origine) : pas de webcam déclarée, mais une caméra
            # « monitor » qui écrit une image JPEG tant qu'on la sollicite régulièrement.
            if await self._start_snapmaker_monitor():
                self.webcam = {"stream": "", "service": "snapmaker",
                               "snapshot": f"{self.base}/server/files/camera/monitor.jpg"}
                self.state["camera"] = {"type": "snapshot", "snapshot": True}
            else:
                self.state["camera"] = {"type": "none"}
            return
        cam = cams[0]
        web = f"http://{self.host}/"
        stream = urljoin(web, cam.get("stream_url") or "")
        snap = urljoin(web, cam.get("snapshot_url") or "")
        service = (cam.get("service") or "").lower()
        self.webcam = {"stream": stream, "snapshot": snap, "service": service}
        if service in MJPEG_SERVICES or "action=stream" in stream:
            self.state["camera"] = {"type": "mjpeg", "snapshot": True}
        else:
            self.state["camera"] = {"type": "snapshot", "snapshot": True}

    async def _start_snapmaker_monitor(self) -> bool:
        try:
            res = await self.call("camera.start_monitor", {"domain": "lan", "interval": 0}, timeout=6)
        except Exception:  # noqa: BLE001  (méthode absente sur les Klipper classiques)
            return False
        self.monitor_ts = time.monotonic()
        return isinstance(res, dict) and res.get("state") == "success"

    def _set_camera_from_url(self, stream: str, snapshot: str):
        if stream.startswith(("rtsp://", "rtsps://", "rtspx://")):
            self.webcam = {"stream": stream, "snapshot": "", "service": "go2rtc"}
            self.go2rtc = (self.stream_name, stream)
            asyncio.create_task(go2rtc_register(self.stream_name, stream))
            self.state["camera"] = {"type": "go2rtc", "page": go2rtc_page(self.stream_name), "snapshot": True}
        else:
            self.webcam = {"stream": stream, "snapshot": snapshot, "service": "mjpegstreamer"}
            self.state["camera"] = {"type": "mjpeg", "snapshot": True}

    def _recompute(self):
        fn = (self.raw.get("print_stats") or {}).get("filename")
        if fn and fn != self.meta_for:
            self.meta_for = fn
            asyncio.create_task(self._load_meta(fn))
        try:
            manual = json.loads(self.row.get("manual_slots") or "[]")
        except ValueError:
            manual = []
        parsed = parse_status(self.raw, self.meta, manual)
        if not parsed["spool_write"] and self.has_spool_macro:
            parsed["spool_write"] = "macro"
        self.alarms = parsed.pop("alarms")
        self.state.update(parsed)
        self.state["online"] = True
        self.publish()

    async def _load_meta(self, fn: str):
        try:
            self.meta = await self.call("server.files.metadata", {"filename": fn})
        except Exception:  # noqa: BLE001
            self.meta = {}
        self._recompute()

    # ----- commandes -----
    async def command(self, action: str, **kw):
        if action == "pause":
            await self.call("printer.print.pause")
        elif action == "resume":
            await self.call("printer.print.resume")
        elif action == "stop":
            await self.call("printer.print.cancel")
        elif action == "estop":
            await self.call("printer.emergency_stop")
        elif action == "gcode":
            text = (kw.get("gcode") or "").strip()
            if not text:
                raise CommandError("G-code vide.")
            self.log_console("out", text)
            await self.script(text, timeout=120)
        elif action == "set_temp":
            key = kw.get("key", "")
            if not (EXTRUDER_RE.match(key) or key == "heater_bed" or key.startswith("heater_generic ")):
                raise CommandError("Cette température n'est pas réglable.")
            heater = key.split(" ", 1)[-1]
            await self.script(f"SET_HEATER_TEMPERATURE HEATER={heater} TARGET={float(kw.get('value', 0)):g}")
        elif action == "set_fan":
            key = kw.get("key", "")
            pct = max(0, min(100, float(kw.get("value", 0))))
            if key == "fan":
                await self.script(f"M106 S{int(pct * 255 / 100 + 0.5)}")
            elif key.startswith("fan_generic "):
                await self.script(f"SET_FAN_SPEED FAN={key.split(' ', 1)[1]} SPEED={pct / 100:.2f}")
            else:
                raise CommandError("Ventilateur inconnu.")
        elif action == "light":
            on = bool(kw.get("on"))
            pins = [o for o in self.raw if o.startswith("output_pin ")]
            leds = [o for o in self.raw if o.startswith(("led ", "neopixel "))]
            if pins:
                await self.script(f"SET_PIN PIN={pins[0].split(' ', 1)[1]} VALUE={1 if on else 0}")
            elif leds:
                v = 1 if on else 0
                await self.script(f"SET_LED LED={leds[0].split(' ', 1)[1]} RED={v} GREEN={v} BLUE={v} WHITE={v}")
            else:
                raise CommandError("Aucune lumière pilotable trouvée.")
        elif action == "home":
            await self.script("G28")
        elif action == "jog":
            axis = str(kw.get("axis", "")).upper()
            dist = float(kw.get("distance", 0))
            if axis not in ("X", "Y", "Z") or not dist:
                raise CommandError("Déplacement invalide.")
            feed = 600 if axis == "Z" else 6000
            await self.script(f"G91\nG1 {axis}{dist:g} F{feed}\nG90")
        else:
            await super().command(action, **kw)

    @property
    def has_spool_macro(self) -> bool:
        return "gcode_macro VIGIE_SPOOL" in (self.objects or [])

    async def set_filament(self, slot: dict, ftype: str, color: str):
        """Écrit la bobine d'une tête sur l'imprimante : U1 (SET_PRINT_FILAMENT_CONFIG) ou macro VIGIE_SPOOL."""
        i = int(slot["slot"])
        ftype = re.sub(r"[^A-Z0-9+-]", "", (ftype or "").upper())
        hexc = (color or "#FFFFFF").lstrip("#").upper()[:6]
        cfg = self.raw.get("print_task_config")
        if cfg:
            def cur(key, default):
                v = (cfg.get(key) or [])
                v = v[i] if i < len(v) else ""
                return re.sub(r"\s+", "_", str(v)) if v and v != "NONE" else default
            vendor, sub = cur("filament_vendor", "Generic"), cur("filament_sub_type", "Basic")
            await self.script(f"SET_PRINT_FILAMENT_CONFIG CONFIG_EXTRUDER={i} VENDOR={vendor} FILAMENT_TYPE={ftype or 'PLA'} "
                              f"FILAMENT_SUBTYPE={sub} FILAMENT_COLOR_RGBA={hexc}FF FORCE=1")
        elif self.has_spool_macro:
            await self.script(f"VIGIE_SPOOL T={i} TYPE={ftype} COLOR={hexc}")
        else:
            raise CommandError("Macro VIGIE_SPOOL absente : installe-la depuis Vigie (bouton « Installer sur l'imprimante »).")

    async def install_spool_macro(self):
        """Dépose vigie.cfg dans la configuration et l'inclut dans printer.cfg (copie de sauvegarde avant)."""
        if self.state.get("status") in ("printing", "paused"):
            raise CommandError("L'imprimante imprime : réessaie quand elle sera libre (Klipper doit redémarrer).")
        async with httpx.AsyncClient(timeout=30) as c:
            r = await c.get(f"{self.base}/server/files/config/printer.cfg", headers=self._headers())
            if r.status_code != 200:
                raise CommandError(f"Lecture de printer.cfg impossible ({r.status_code}).")
            original = r.text
            files = {"vigie.cfg": SPOOL_MACRO}
            if "[include vigie.cfg]" not in original:
                files["printer.cfg.vigie-backup"] = original
                files["printer.cfg"] = "[include vigie.cfg]\n" + original
            for name in sorted(files, key=lambda n: n != "printer.cfg.vigie-backup"):   # la sauvegarde d'abord
                r = await c.post(f"{self.base}/server/files/upload", headers=self._headers(),
                                 data={"root": "config"}, files={"file": (name, files[name].encode(), "text/plain")})
                if r.status_code >= 400:
                    raise CommandError(f"Écriture de {name} refusée ({r.status_code}) : {r.text[:200]}")
        await self.script("FIRMWARE_RESTART")

    async def script(self, text: str, timeout: float = 30):
        await self.call("printer.gcode.script", {"script": text}, timeout=timeout)

    # ----- caméra et miniature -----
    async def snapshot(self):
        if not self.webcam:
            return None
        if self.webcam["service"] == "go2rtc":
            return await go2rtc_frame(self.stream_name)
        if self.webcam["service"] == "snapmaker":
            # La caméra se met en veille sans sollicitation : on relance toutes les 8 s.
            age = time.monotonic() - self.monitor_ts
            if age > 30:          # caméra endormie : on la réveille et on attend la première image
                await self._start_snapmaker_monitor()
                await asyncio.sleep(1.2)
            elif age > 6:         # entretien sans bloquer l'affichage
                self.monitor_ts = time.monotonic()
                asyncio.create_task(self._start_snapmaker_monitor())
            async with httpx.AsyncClient(timeout=8) as c:
                r = await c.get(self.webcam["snapshot"], params={"t": int(time.time() * 1000)},
                                headers=self._headers())
                if r.status_code == 200 and r.content[:2] == b"\xff\xd8":
                    return r.content
            return None
        if self.webcam["snapshot"]:
            img = await http_snapshot(self.webcam["snapshot"])
            if img:
                return img
        # Pas d'URL d'instantané : on prend la première image du flux.
        try:
            async for part in http_mjpeg_frames(self.webcam["stream"]):
                return part.split(b"\r\n\r\n", 1)[1][:-2]
        except Exception:  # noqa: BLE001
            return None
        return None

    def mjpeg(self):
        if self.webcam and self.webcam["service"] != "go2rtc" and self.state["camera"]["type"] == "mjpeg":
            return http_mjpeg_frames(self.webcam["stream"])
        return None

    # ----- fichiers -----
    async def start_file(self, local, remote_name: str, display: str, plate: int, ams_mapping=None):
        """Téléverse le G-code dans le dossier « vigie » et lance l'impression."""
        if not remote_name.lower().endswith((".gcode", ".gco", ".g")):
            raise CommandError("Klipper n'imprime que des fichiers .gcode.")
        # Snapmaker U1 : correspondance filament du fichier (T0…T3) → tête physique, réglée avant le lancement.
        pairs = [(i, m) for i, m in enumerate(ams_mapping or []) if m is not None and m >= 0]
        remap = "print_task_config" in self.raw and bool(pairs)
        src = local
        if remap:
            src = await asyncio.to_thread(rewrite_map_table, local, pairs)
        try:
            await self._upload(src, remote_name, start=not remap)
        finally:
            if src != local:
                src.unlink(missing_ok=True)
        if remap:
            for logical, physical in pairs:
                await self.script(f"SET_PRINT_EXTRUDER_MAP CONFIG_EXTRUDER={logical} MAP_EXTRUDER={physical}")
            self.log_console("out", "Correspondance des têtes : " +
                             ", ".join(f"T{a} → tête {b + 1}" for a, b in pairs))
            await self.call("printer.print.start", {"filename": f"vigie/{remote_name}"})

    async def _upload(self, local, remote_name: str, start: bool):
        async with httpx.AsyncClient(timeout=httpx.Timeout(30, write=600)) as c:
            with open(local, "rb") as fh:
                r = await c.post(f"{self.base}/server/files/upload", headers=self._headers(),
                                 data={"root": "gcodes", "path": "vigie", "print": "true" if start else "false"},
                                 files={"file": (remote_name, fh, "application/octet-stream")})
        if r.status_code >= 400:
            raise CommandError(f"Envoi refusé par Moonraker ({r.status_code}) : {r.text[:200]}")

    async def list_files(self) -> list[dict]:
        files = await self.call("server.files.list", {"root": "gcodes"})
        return [{"path": f["path"], "name": f["path"].rsplit("/", 1)[-1], "size": f.get("size")}
                for f in files if f["path"].lower().endswith((".gcode", ".gco", ".g"))]

    async def download(self, remote_path: str, local) -> None:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30, read=600)) as c:
            async with c.stream("GET", f"{self.base}/server/files/gcodes/{quote(remote_path)}",
                                headers=self._headers()) as r:
                if r.status_code != 200:
                    raise CommandError(f"Téléchargement impossible ({r.status_code}).")
                with open(local, "wb") as f:
                    async for chunk in r.aiter_bytes():
                        f.write(chunk)

    async def thumbnail(self):
        thumbs = self.meta.get("thumbnails") or []
        if not thumbs or not self.meta_for:
            return None
        best = max(thumbs, key=lambda t: t.get("width", 0))
        folder = self.meta_for.rsplit("/", 1)[0] + "/" if "/" in self.meta_for else ""
        url = f"{self.base}/server/files/gcodes/{quote(folder + best['relative_path'])}"
        async with httpx.AsyncClient(timeout=8) as c:
            r = await c.get(url, headers=self._headers())
            if r.status_code == 200:
                return r.content, r.headers.get("content-type", "image/png")
        return None

    async def close(self):
        if self.webcam and self.webcam["service"] == "go2rtc":
            await go2rtc_remove(self.stream_name)
