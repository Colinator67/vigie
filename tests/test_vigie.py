"""Tests sans matériel : parseurs + faux serveurs Bambu (MQTT TLS) et Moonraker (WebSocket).

Lancer : python3 -m tests.test_vigie   (depuis le dossier vigie/, avec amqtt installé)
"""
import asyncio
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.connectors.bambu import BambuConnector, parse_report  # noqa: E402
from app.connectors.moonraker import MoonrakerConnector, parse_snapmaker_slots, parse_status, pick_objects  # noqa: E402

X1_REPORT = {
    "gcode_state": "RUNNING", "mc_percent": 42, "mc_remaining_time": 83, "layer_num": 101,
    "total_layer_num": 240, "subtask_name": "Support casque", "nozzle_temper": 219.8,
    "nozzle_target_temper": 220, "bed_temper": 59.9, "bed_target_temper": 60, "chamber_temper": 34,
    "cooling_fan_speed": "15", "big_fan1_speed": "10", "big_fan2_speed": "0",
    "lights_report": [{"node": "chamber_light", "mode": "on"}, {"node": "work_light", "mode": "flashing"}],
    "ams": {"tray_now": "1", "ams": [{"id": "0", "humidity": "4", "tray": [
        {"id": "0", "tray_type": "PLA", "tray_color": "FFFFFFFF", "remain": 80, "tray_sub_brands": "PLA Basic"},
        {"id": "1", "tray_type": "PETG", "tray_color": "1E6FD9FF", "remain": 45},
        {"id": "2"}, {"id": "3", "tray_type": "PLA", "tray_color": "000000FF", "remain": -1}]}]},
    "vt_tray": {"id": "254", "tray_type": "TPU", "tray_color": "FF0000FF"},
    "hms": [{"attr": 0x07002000, "code": 0x00020001}],
    "print_error": 0,
}


def test_parsers():
    s = parse_report(X1_REPORT, "X1 Carbon")
    assert s["status"] == "printing" and s["job"]["remaining_s"] == 83 * 60
    assert [t["key"] for t in s["temps"]] == ["nozzle", "bed", "chamber"]
    assert [f["value"] for f in s["fans"]] == [100, 70, 0]
    assert s["light"] is True
    assert s["slots"][1]["active"] and s["slots"][1]["color"] == "#1E6FD9"
    assert s["slots"][2]["empty"] and s["slots"][3]["remain"] is None
    assert s["slots"][-1]["label"] == "Bobine externe"
    assert s["alarms"][0]["code"] == "HMS_0700_2000_0002_0001" and s["alarms"][0]["severity"] == "error"

    a1 = parse_report({"gcode_state": "FINISH", "nozzle_temper": 30, "print_error": 0x0500C011}, "A1 mini")
    assert a1["status"] == "finished" and len(a1["fans"]) == 1
    assert a1["alarms"][0]["code"] == "ERR_0500C011"
    assert parse_report({"gcode_state": "FAILED", "print_error": 50348044}, "A1 mini")["alarms"] == []

    objs = ["webhooks", "print_stats", "virtual_sdcard", "toolhead", "extruder", "extruder1", "extruder_stepper e1",
            "heater_bed", "fan", "fan_generic exhaust", "temperature_sensor mcu", "temperature_sensor chamber",
            "output_pin caselight", "gcode_move"]
    picked = pick_objects(objs)
    assert "extruder_stepper e1" not in picked and "temperature_sensor mcu" not in picked
    assert "output_pin caselight" in picked and "extruder1" in picked

    raw = {"webhooks": {"state": "ready"}, "print_stats": {"state": "printing", "filename": "dir/vase.gcode",
           "print_duration": 600, "info": {"current_layer": 12, "total_layer": 100}},
           "virtual_sdcard": {"progress": 0.25}, "toolhead": {"extruder": "extruder1"},
           "extruder": {"temperature": 25, "target": 0}, "extruder1": {"temperature": 210, "target": 210},
           "heater_bed": {"temperature": 60, "target": 60}, "fan": {"speed": 0.5},
           "output_pin caselight": {"value": 1.0}}
    m = parse_status(raw, {"estimated_time": 4000})
    assert m["status"] == "printing" and m["job"]["progress"] == 25 and m["job"]["remaining_s"] == 3000
    assert m["temps"][1]["label"] == "Tête 2" and m["temps"][1]["active"]
    assert m["fans"][0]["value"] == 50 and m["light"] is True
    sd = parse_status({"webhooks": {"state": "shutdown", "state_message": "MCU 'mcu' shutdown: Timer too close"},
                       "print_stats": {"state": "standby"}}, {})
    assert sd["status"] == "error" and sd["alarms"][0]["severity"] == "critical"
    # Données réelles d'une Snapmaker U1 (tête 4 : PLA Basic blanc saisi à l'écran)
    u1 = {"filament_vendor": ["NONE", "NONE", "NONE", "Snapmaker"], "filament_type": ["NONE", "NONE", "NONE", "PLA"],
          "filament_sub_type": ["NONE", "NONE", "NONE", "Basic"], "filament_color_rgba": ["FFFFFFFF"] * 4,
          "filament_exist": [False, False, False, True]}
    sl = parse_snapmaker_slots(u1, "extruder3")
    assert [x["empty"] for x in sl] == [True, True, True, False]
    assert sl[3] == {"unit": 0, "slot": 3, "label": "Tête 4", "type": "PLA", "name": "Snapmaker Basic",
                     "color": "#FFFFFF", "remain": None, "empty": False, "active": True}, sl[3]
    assert "fan_generic e0_fan" not in pick_objects(["fan_generic e0_fan", "fan_generic cavity_fan"])
    assert "temperature_sensor cavity" in pick_objects(["temperature_sensor cavity"])
    print("parseurs : OK")


class FakeHub:
    def __init__(self):
        self.states = []

    def on_state(self, c):
        self.states.append(json.loads(json.dumps(c.state)))

    def broadcast(self, msg):
        pass


async def test_bambu_mqtt(tmp: Path):
    from amqtt.broker import Broker
    cert, key = tmp / "c.pem", tmp / "k.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key), "-out", str(cert),
                    "-days", "1", "-subj", "/CN=bambu"], check=True, capture_output=True)
    broker = Broker({"listeners": {"default": {"type": "tcp", "bind": "127.0.0.1:18883", "ssl": True,
                                               "certfile": str(cert), "keyfile": str(key)}},
                     "plugins": {"amqtt.plugins.authentication.AnonymousAuthPlugin": {"allow_anonymous": True}}})
    await broker.start()

    # Fausse imprimante : répond au « pushall » et enregistre les commandes reçues.
    import ssl
    import aiomqtt
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    received = []
    ready = asyncio.Event()

    async def fake():
        async with aiomqtt.Client("127.0.0.1", 18883, tls_context=ctx, identifier="fake-printer") as printer:
            await printer.subscribe("device/SN1/request")
            ready.set()
            async for msg in printer.messages:
                data = json.loads(msg.payload)
                received.append(data)
                if data.get("pushing", {}).get("command") == "pushall":
                    await printer.publish("device/SN1/report", json.dumps({"print": X1_REPORT}))
                elif data.get("print", {}).get("command") == "pause":
                    await printer.publish("device/SN1/report", json.dumps({"print": {"gcode_state": "PAUSE"}}))

    fake_task = asyncio.create_task(fake())
    await asyncio.wait_for(ready.wait(), 10)
    hub = FakeHub()
    c = BambuConnector({"id": 1, "name": "X1C", "kind": "bambu", "model": "A1 mini", "host": "127.0.0.1",
                        "port": 18883, "serial": "SN1", "access_code": "12345678"}, hub)
    c.start()
    for _ in range(50):
        await asyncio.sleep(0.1)
        if c.state["status"] == "printing":
            break
    assert c.state["online"] and c.state["status"] == "printing", c.state
    await c.command("pause")
    await c.command("set_temp", key="nozzle", value=215)
    await c.command("jog", axis="z", distance=-1)
    await asyncio.sleep(0.5)
    assert c.state["status"] == "paused"
    gcodes = [r["print"]["param"] for r in received if r.get("print", {}).get("command") == "gcode_line"]
    assert gcodes == ["M104 S215\n", "G91\nG0 Z-1 F600\nG90\n"], gcodes
    # Envoi d'un .3mf : FTPS simulé, puis commande « project_file » par MQTT.
    from app import bambu_ftp
    uploads = []
    bambu_ftp.upload = lambda host, code, local, remote, port=990: uploads.append((host, code, remote))
    await c.start_file(tmp / "c.pem", "Support_v12.gcode.3mf", "Support", 2, [0, -1, 3])
    await asyncio.sleep(0.4)
    assert uploads == [("127.0.0.1", "12345678", "Support_v12.gcode.3mf")]
    pf = [r["print"] for r in received if r.get("print", {}).get("command") == "project_file"][0]
    assert pf["param"] == "Metadata/plate_2.gcode" and pf["url"] == "ftp:///Support_v12.gcode.3mf"
    assert pf["ams_mapping"] == [0, -1, 3] and pf["use_ams"] is True
    await c.set_filament({"unit": 0, "slot": 2}, "petg", "#1e6fd9")
    await c.set_filament({"unit": 255, "slot": 0}, "PLA", "#FFFFFF")
    await asyncio.sleep(0.4)
    fs = [r["print"] for r in received if r.get("print", {}).get("command") == "ams_filament_setting"]
    assert fs[0]["ams_id"] == 0 and fs[0]["tray_id"] == 2 and fs[0]["tray_color"] == "1E6FD9FF" \
        and fs[0]["tray_type"] == "PETG" and fs[0]["tray_info_idx"] == "GFG99", fs
    assert fs[1]["ams_id"] == 255 and fs[1]["tray_id"] == 254, fs
    await c.stop()
    fake_task.cancel()
    await broker.shutdown()
    print("Bambu MQTT (faux broker TLS) : OK")


async def test_moonraker():
    import websockets
    sent_scripts = []
    status = {
        "webhooks": {"state": "ready"}, "print_stats": {"state": "printing", "filename": "benchy.gcode",
                                                         "print_duration": 300, "info": {}},
        "virtual_sdcard": {"progress": 0.1}, "extruder": {"temperature": 210, "target": 210},
        "heater_bed": {"temperature": 60, "target": 60}, "fan": {"speed": 1.0}, "toolhead": {"extruder": "extruder"},
    }

    async def handler(ws):
        async for raw in ws:
            msg = json.loads(raw)
            m, mid = msg["method"], msg["id"]
            result = {}
            if m == "printer.info":
                result = {"state": "ready"}
            elif m == "printer.objects.list":
                result = {"objects": list(status) + ["gcode_move"]}
            elif m == "printer.objects.subscribe":
                result = {"status": status, "eventtime": 1}
            elif m == "server.webcams.list":
                result = {"webcams": [{"name": "cam", "service": "mjpegstreamer-adaptive", "enabled": True,
                                       "stream_url": "/webcam/?action=stream",
                                       "snapshot_url": "/webcam/?action=snapshot"}]}
            elif m == "server.files.metadata":
                result = {"estimated_time": 3000, "thumbnails": []}
            elif m == "printer.gcode.script":
                sent_scripts.append(msg["params"]["script"])
                result = "ok"
            elif m == "printer.print.start":
                sent_scripts.append("START " + msg["params"]["filename"])
                result = "ok"
            elif m == "printer.print.pause":
                await ws.send(json.dumps({"jsonrpc": "2.0", "method": "notify_status_update",
                                          "params": [{"print_stats": {"state": "paused"}}, 2]}))
                result = "ok"
            await ws.send(json.dumps({"jsonrpc": "2.0", "result": result, "id": mid}))

    server = await websockets.serve(handler, "127.0.0.1", 17125)
    hub = FakeHub()
    c = MoonrakerConnector({"id": 2, "name": "U1", "kind": "moonraker", "host": "127.0.0.1", "port": 17125}, hub)
    c.start()
    for _ in range(50):
        await asyncio.sleep(0.1)
        if c.state["status"] == "printing" and c.meta:
            break
    assert c.state["status"] == "printing" and c.state["job"]["remaining_s"] == 2700, c.state
    assert c.state["camera"]["type"] == "mjpeg" and c.webcam["snapshot"] == "http://127.0.0.1/webcam/?action=snapshot"
    await c.command("pause")
    await c.command("set_temp", key="heater_bed", value=65)
    await c.command("set_fan", key="fan", value=50)
    await asyncio.sleep(0.2)
    assert c.state["status"] == "paused"
    assert sent_scripts == ["SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=65", "M106 S128"], sent_scripts
    # U1 : correspondance des têtes envoyée avant le lancement (téléversement simulé)
    uploads = []

    async def fake_upload(local, remote, start):
        uploads.append((remote, start))
    c._upload = fake_upload
    c.raw["print_task_config"] = {"filament_exist": [True] * 4}
    sent_scripts.clear()
    await c.start_file(Path(__file__), "Pieces_v3.gcode", "Pièces", 1, [3, -1, 1])
    assert uploads == [("Pieces_v3.gcode", False)], uploads
    assert sent_scripts == ["SET_PRINT_EXTRUDER_MAP CONFIG_EXTRUDER=0 MAP_EXTRUDER=3",
                            "SET_PRINT_EXTRUDER_MAP CONFIG_EXTRUDER=2 MAP_EXTRUDER=1",
                            "START vigie/Pieces_v3.gcode"], sent_scripts
    await c.stop()
    server.close()
    print("Moonraker (faux serveur WebSocket) : OK")


async def test_snapmaker_camera():
    """U1 d'origine : aucune webcam déclarée, mais la méthode camera.start_monitor existe."""
    import websockets
    calls = []

    async def handler(ws):
        async for raw in ws:
            msg = json.loads(raw)
            m, mid = msg["method"], msg["id"]
            result = {}
            if m == "printer.info":
                result = {"state": "ready"}
            elif m == "printer.objects.list":
                result = {"objects": ["webhooks", "print_stats"]}
            elif m == "printer.objects.subscribe":
                result = {"status": {"webhooks": {"state": "ready"}, "print_stats": {"state": "standby"}}}
            elif m == "server.webcams.list":
                result = {"webcams": []}
            elif m == "camera.start_monitor":
                calls.append(msg["params"])
                result = {"state": "success", "url": "/files/camera/monitor.jpg"}
            await ws.send(json.dumps({"jsonrpc": "2.0", "result": result, "id": mid}))

    server = await websockets.serve(handler, "127.0.0.1", 17126)
    c = MoonrakerConnector({"id": 3, "name": "U1", "kind": "moonraker", "host": "127.0.0.1", "port": 17126},
                           FakeHub())
    c.start()
    for _ in range(50):
        await asyncio.sleep(0.1)
        if c.state["online"]:
            break
    assert c.state["camera"]["type"] == "snapshot", c.state["camera"]
    assert c.webcam["snapshot"] == "http://127.0.0.1:17126/server/files/camera/monitor.jpg"
    assert calls == [{"domain": "lan", "interval": 0}]
    await c.stop()
    server.close()
    print("Caméra Snapmaker U1 (monitor) : OK")


async def main():
    test_parsers()
    await test_moonraker()
    await test_snapmaker_camera()
    with tempfile.TemporaryDirectory() as d:
        await test_bambu_mqtt(Path(d))
    print("Tous les tests sont passés.")


if __name__ == "__main__":
    asyncio.run(main())
