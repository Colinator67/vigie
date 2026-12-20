"""Tests 0.3 : dossiers, envoi façon OctoPrint, dossier surveillé, file épurée, modification d'un travail.

Lancer : python3 -m tests.test_ingest   (depuis le dossier vigie/)
"""
import asyncio
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import db, ingest, library  # noqa: E402
from tests.test_production import ORCA_GCODE  # noqa: E402


async def main():
    import httpx
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        db.reset_for_tests(tmp)
        from app.hub import hub
        from app.main import app
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
                r = await c.post("/api/setup", json={"username": "colin", "password": "motdepasse1"})
                c.cookies.set("vigie_session", r.cookies["vigie_session"])

                # --- dossiers
                assert (await c.post("/api/folders", json={"path": "Clients/Escape"})).status_code == 200
                up = (await c.post("/api/files", files={"file": ("A.gcode", ORCA_GCODE.encode())},
                                   data={"folder": "Clients/Escape"})).json()["file"]
                fl = (await c.get("/api/folders")).json()["folders"]
                assert [f["path"] for f in fl] == ["Clients", "Clients/Escape"], fl
                assert (await c.put("/api/folders", json={"from": "Clients", "to": "Pro/Clients"})).status_code == 200
                assert library.get(up["id"])["folder"] == "Pro/Clients/Escape"
                bad = await c.put("/api/folders", json={"from": "Pro", "to": "Pro/Sous"})
                assert bad.status_code == 400
                await c.delete("/api/folders", params={"path": "Pro/Clients"})
                assert library.get(up["id"])["folder"] == "Pro/Escape"
                print("dossiers : OK")

                # --- compatibilité OctoPrint (Orca) avec une clé API
                key = (await c.post("/api/keys", json={"name": "Orca"})).json()["key"]
                o = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t",
                                      headers={"X-Api-Key": key})
                v = (await o.get("/api/version")).json()
                assert v["text"].startswith("OctoPrint")
                pr = await c.post("/api/printers", json={"name": "Atlas", "kind": "moonraker", "host": "127.0.0.1",
                                                         "port": 9, "model": "Snapmaker U1"})
                assert pr.status_code == 200, pr.text
                await c.post("/api/printers", json={"name": "Hermes", "kind": "bambu", "host": "127.0.0.1",
                                                    "serial": "X", "code": "1", "model": "X1 Carbon"})
                r = await o.post("/api/files/local", files={"file": ("Benchy_PLA.gcode", ORCA_GCODE.encode())},
                                 data={"print": "true"})
                assert r.status_code == 201, r.text
                q = (await c.get("/api/queue")).json()["items"]
                assert len(q) == 1 and q[0]["notes"] == "Reçu de trancheur", q
                f = library.get(q[0]["file_id"])
                assert f["folder"] == "Depuis le trancheur/Atlas", f["folder"]
                r = await c.put(f"/api/printers/{pr.json()['id']}/slots",
                                json={"slots": [{"type": "pla", "color": "#ffffff"}, {"type": ""}]})
                assert r.status_code == 200 and r.json()["slots"][0] == {"type": "PLA", "color": "#FFFFFF"}, r.text
                assert (await c.put(f"/api/printers/{pr.json()['id']}/slots",
                                    json={"slots": [{"type": "PLA", "color": "rouge"}]})).status_code == 400
                for p_ in list(hub.connectors):
                    await hub.remove(p_)
                await o.aclose()
                print("envoi façon OctoPrint : OK")

                # --- modification d'un travail : cible et remplacement de couleur
                qid = q[0]["id"]
                r = await c.put(f"/api/queue/{qid}", json={"target_type": "group", "target_value": "Garage",
                                                           "substitutions": {"3": {"mode": "any"}}, "quantity": 4})
                assert r.status_code == 200
                item = (await c.get("/api/queue")).json()["items"][0]
                assert item["subs"] == {"3": {"mode": "any"}} and item["quantity"] == 4 and item["target_value"] == "Garage"
                print("modification d'un travail : OK")

                # --- dossier surveillé
                await c.put("/api/slicer", json={"autoqueue": False})
                hot = ingest.hotfolder()
                (hot / "Plaque export.gcode").write_text(ORCA_GCODE)
                (hot / "notes.txt").write_text("ignoré")
                for _ in range(20):
                    await asyncio.sleep(1)
                    if not (hot / "Plaque export.gcode").exists():
                        break
                names = [x["name"] for x in (await c.get("/api/files")).json()["files"]]
                assert "Plaque export" in names, names
                assert (hot / "notes.txt").exists()
                assert len((await c.get("/api/queue")).json()["items"]) == 1      # pas d'ajout auto
                print("dossier surveillé : OK")

                # --- un travail lancé disparaît de la liste d'attente
                pid = (await c.post("/api/printers", json={"name": "Démo", "kind": "demo"})).json()["id"]
                await asyncio.sleep(0.3)
                demo = hub.connectors[pid]
                demo.status = "idle"
                demo._refresh()
                await c.put(f"/api/queue/{qid}", json={"target_type": "auto", "quantity": 1, "substitutions": {}})
                await c.post(f"/api/printers/{pid}/plate_clear", json={"clear": True})
                await asyncio.sleep(0.5)
                item = (await c.get("/api/queue")).json()["items"][0]
                assert item["state"] == "launched" and item["running_on"], item
                for p_ in list(hub.connectors):
                    await hub.remove(p_)
                print("travaux lancés : OK")
    print("Tous les tests 0.3 sont passés.")


if __name__ == "__main__":
    asyncio.run(main())
