"""Tests 0.6 : imprimante virtuelle Bambu, vue comme par Orca (liaison, MQTT TLS vérifié, FTPS implicite).

Lancer : python3 tests/test_vprinter.py   (depuis le dossier vigie/)
"""
import asyncio
import json
import socket
import ssl
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import bambu_ftp, db, library, vprinter  # noqa: E402
from app.hub import hub  # noqa: E402

BASE = 21000


class FakeX1:
    """Vraie imprimante (cible) : son état brut sert de miroir au trancheur."""
    def __init__(self):
        self.id = 4
        self.row = {"id": 4, "name": "Hermes", "kind": "bambu", "model": "X1 Carbon", "plate_clear": 1,
                    "queue_enabled": 1, "slot_overrides": "{}", "sort_order": 0}
        self.raw = {"gcode_state": "RUNNING", "mc_percent": 42, "nozzle_temper": 220,
                    "ams": {"ams": [{"id": "0", "tray": [{"id": "0", "tray_type": "PLA", "tray_color": "D62828FF"}]}]}}
        self.state = {"online": True, "status": "printing", "slots": [], "job": {}}
        self.alarms = []


async def main():
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        db.reset_for_tests(tmp)
        vprinter.PORTS.update(mqtt=BASE + 1, ftp=BASE + 2, bind=BASE + 3, bind_tls=BASE + 4, ssdp=BASE + 5, pasv=BASE + 100)
        hub.connectors[4] = FakeX1()
        vp = vprinter.save_config({"name": "Vigie X1C", "model": "BL-P001", "ip": "127.0.0.1", "target_printer_id": 4})
        assert len(vp["serial"]) == 15 and vp["serial"].startswith("00M00A") and len(vp["access_code"]) == 8
        await vprinter.manager.start()
        inst = vprinter.manager.instances[vp["id"]]
        assert not inst.errors, inst.errors

        # --- annonce SSDP
        msg = vprinter.ssdp_message(vp, "192.0.2.42", False).decode()
        assert "NOTIFY * HTTP/1.1" in msg and "Location: 192.0.2.42" in msg and f"USN: {vp['serial']}" in msg
        assert "DevModel.bambu.com: BL-P001" in msg and "DevBind.bambu.com: free" in msg

        # --- liaison (port TLS 3002)
        cctx = ssl.create_default_context(cafile=str(vprinter._ca_paths()[0]))
        cctx.check_hostname = False                       # comme le trancheur : chaîne vérifiée, nom ignoré
        r, w = await asyncio.open_connection("127.0.0.1", BASE + 4, ssl=cctx)
        w.write(vprinter.bind_frame({"login": {"command": "detect", "sequence_id": "20000"}}))
        await w.drain()
        resp = vprinter.parse_bind_frame(await r.read(4096))
        w.close()
        assert resp["login"]["id"] == vp["serial"] and resp["login"]["model"] == "BL-P001", resp
        print("annonce et liaison : OK")

        # --- MQTT sur TLS, certificat vérifié par l'autorité Vigie
        import aiomqtt
        got = []
        async with aiomqtt.Client("127.0.0.1", BASE + 1, username="bblp", password=vp["access_code"],
                                  tls_context=cctx, identifier="orca") as cl:
            await cl.subscribe(f"device/{vp['serial']}/report")
            await cl.publish(f"device/{vp['serial']}/request", json.dumps({"info": {"command": "get_version", "sequence_id": "7"}}))
            await cl.publish(f"device/{vp['serial']}/request", json.dumps({"pushing": {"command": "pushall"}}))

            async def collect():
                async for m in cl.messages:
                    got.append(json.loads(m.payload))
                    if any("info" in g for g in got) and sum(1 for g in got if "print" in g) >= 2:
                        return
            await asyncio.wait_for(collect(), 10)
        status = next(g for g in got if "print" in g)["print"]
        assert status["gcode_state"] == "IDLE" and status["sdcard"] is True and status["home_flag"] & 0x100
        assert status["ams"]["ams"][0]["tray"][0]["tray_color"] == "D62828FF"     # bobines de la vraie X1-C
        assert status["mc_percent"] == 0
        ver = next(g for g in got if "info" in g)["info"]
        assert ver["sequence_id"] == "7" and ver["module"][0]["product_name"] == "X1 Carbon"
        # mauvais code : refusé
        try:
            async with aiomqtt.Client("127.0.0.1", BASE + 1, username="bblp", password="00000000", tls_context=cctx):
                raise AssertionError("code faux accepté")
        except aiomqtt.MqttError:
            pass
        msgs = [j["msg"] for j in inst.journal]
        assert "trancheur connecté" in msgs and any("code d'accès refusé" in m for m in msgs), msgs
        # simple test de port (Test-NetConnection) : noté, sans planter le serveur
        r2, w2 = await asyncio.open_connection("127.0.0.1", BASE + 1)
        w2.close()
        await asyncio.sleep(0.3)
        assert any("négociation chiffrée" in j["msg"] for j in inst.journal), list(inst.journal)
        # certificat non reconnu par le client → raison explicite
        bad = ssl.create_default_context()
        bad.check_hostname = False
        try:
            await asyncio.open_connection("127.0.0.1", BASE + 1, ssl=bad)
        except ssl.SSLError:
            pass
        await asyncio.sleep(0.3)
        assert any("printer.cer" in j["msg"] for j in inst.journal), list(inst.journal)[-3:]
        # postes distants (Tailscale) : annonce envoyée directement
        vprinter.manager.seen_peer("100.64.0.10")
        vprinter.manager.seen_peer("127.0.0.1")
        assert "100.64.0.10" in vprinter.manager.remote_peers() and "127.0.0.1" not in vprinter.manager.remote_peers()
        assert db.get_setting("vprinter_peers")
        print("MQTT (TLS vérifié) et journal : OK")

        # --- « Envoyer » : FTPS implicite, avec le client Bambu de Vigie (réutilisation de session TLS)
        m = tmp / "orca.3mf"
        library.build_test_3mf(m, [
            {"index": 1, "time": 600, "weight": 20, "filaments": [(1, "PLA", "#D62828", 20)]},
            {"index": 2, "time": 900, "weight": 30, "filaments": [(1, "PLA", "#D62828", 10), (2, "PLA", "#FFFFFF", 20)]},
        ], model_id="BL-P001")
        await asyncio.to_thread(bambu_ftp.upload, "127.0.0.1", vp["access_code"], m, "Logo club.gcode.3mf", BASE + 2)
        for _ in range(30):
            await asyncio.sleep(0.1)
            if inst.last_file:
                break
        assert inst.last_file and inst.last_file["name"] == "Logo club", inst.last_file
        q = db.q("SELECT * FROM queue ORDER BY id")
        assert {x["plate"] for x in q} == {1, 2}, q
        f = library.get(q[0]["file_id"])
        assert f["folder"].startswith("Depuis le trancheur"), f["folder"]
        print("envoi FTPS : OK")

        # --- « Imprimer » : plaque 2, bobines choisies dans Orca → cible et remplacements
        async with aiomqtt.Client("127.0.0.1", BASE + 1, username="bblp", password=vp["access_code"],
                                  tls_context=cctx, identifier="orca2") as cl:
            await cl.subscribe(f"device/{vp['serial']}/report")
            await cl.publish(f"device/{vp['serial']}/request", json.dumps({"print": {
                "command": "project_file", "sequence_id": "9", "param": "Metadata/plate_2.gcode",
                "file": "Logo club.gcode.3mf", "url": "ftp:///Logo club.gcode.3mf", "subtask_name": "Logo club",
                "use_ams": True, "ams_mapping": [0, 2]}}))

            async def ack():
                async for msg in cl.messages:
                    p = json.loads(msg.payload).get("print", {})
                    if p.get("command") == "project_file":
                        return p
            a = await asyncio.wait_for(ack(), 10)
        assert a["result"] == "SUCCESS"
        await asyncio.sleep(0.3)
        q = db.q("SELECT * FROM queue ORDER BY id")
        assert len(q) == 1 and q[0]["plate"] == 2 and q[0]["target_type"] == "printer" and q[0]["target_value"] == "4", q
        subs = json.loads(q[0]["substitutions"])
        assert subs["1"]["slot"] == 2 and subs["0"]["printer_id"] == 4, subs
        print("impression avec choix AMS : OK")

        await vprinter.manager.stop()
        hub.connectors.clear()
        # ports libérés
        s = socket.socket()
        s.bind(("127.0.0.1", BASE + 1))
        s.close()
    print("Tous les tests 0.6 sont passés.")


if __name__ == "__main__":
    asyncio.run(main())
