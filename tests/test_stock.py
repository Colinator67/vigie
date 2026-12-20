"""Tests 0.4 : stock de bobines, pesée, décompte, import, plan de chargement.

Lancer : python3 tests/test_stock.py   (depuis le dossier vigie/)
"""
import asyncio
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import db, library, production, stock  # noqa: E402
from app.hub import hub  # noqa: E402


class FakeConn:
    def __init__(self, pid, name, kind, model, slots, **extra):
        self.id, self.alarms = pid, []
        self.row = {"id": pid, "name": name, "kind": kind, "model": model, "plate_clear": 1, "queue_enabled": 1,
                    "slot_overrides": "{}", "manual_slots": "[]", "sort_order": pid}
        self.state = {"online": True, "status": "idle", "detail": "Prête", "slots": slots, "job": {}, **extra}
        self.written = []

    async def set_filament(self, slot, ftype, color):
        self.written.append((slot.get("slot"), ftype, color))


AMAZON_CSV = """Website,Order ID,Order Date,Unit Price,Quantity,ASIN,Order Status,Product Name
Amazon.fr,402-111,2026-10-01T10:00:00Z,79.96,1,B0AAA,Closed,"SUNLU PLA Filament 1.75mm 4 x 1kg, Noir Blanc Rouge Bleu"
Amazon.fr,402-111,2026-10-01T10:00:00Z,22.99,2,B0BBB,Closed,"ELEGOO Silk PLA Filament Dual Color 1.75mm Or Argent 1kg"
Amazon.fr,402-222,2026-10-03T10:00:00Z,9.99,1,B0CCC,Closed,"Câble USB-C 2 m"
Amazon.fr,402-333,2026-10-05T10:00:00Z,25.50,1,B0DDD,Closed,"Geeetech PETG Filament 1.75mm Transparent Glow in the dark 1kg"
"""


async def main():
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        db.reset_for_tests(tmp)

        # --- SpoolmanDB (fichier local simulé)
        (tmp / "spoolmandb.json").write_text(json.dumps([
            {"id": "sunlu_pla_black", "manufacturer": "Sunlu", "name": "Black", "material": "PLA", "weight": 1000,
             "spool_weight": 154, "color_hex": "111111", "color_hexes": None, "finish": None, "glow": False},
            {"id": "sunlu_pla_white", "manufacturer": "Sunlu", "name": "White", "material": "PLA", "weight": 1000,
             "spool_weight": 160, "color_hex": "FFFFFF", "color_hexes": None, "finish": None, "glow": False},
            {"id": "elegoo_silk", "manufacturer": "Elegoo", "name": "Gold Silver", "material": "PLA", "weight": 1000,
             "spool_weight": 180, "color_hex": None, "color_hexes": ["C9A227", "A8A9AD"], "finish": "glossy", "glow": False},
        ]))
        assert stock.tare_for("SUNLU", 1000) == 157
        res = stock.sdb_search("elegoo gold")
        assert res and res[0]["colors"] == ["#C9A227", "#A8A9AD"], res
        print("SpoolmanDB : OK")

        # --- bobines, emplacements, pesée
        db.set_setting("storage", {"cols": 3, "rows": 2, "shelves": [{"name": "Étagère 1", "levels": 2}]})
        assert stock.grid_cells() == ["A1", "B1", "C1", "A2", "B2", "C2"]
        ids = stock.create({"material": "pla", "colors": ["#ffffff"], "brand": "Sunlu", "price": "19,99",
                            "location": {"kind": "grid", "loc": "B2"}}, count=2)
        sp = stock.get(ids[0])
        assert sp["material"] == "PLA" and sp["tare_g"] == 157 and sp["remaining_g"] == 1000 and sp["price"] == 19.99
        assert sp["location"] == "Rangement B2" and sp["color_name"] == "blanc", sp
        try:
            stock.move(ids[0], {"kind": "grid", "loc": "Z9"})
            raise AssertionError("case hors rangement acceptée")
        except ValueError:
            pass
        sp = stock.weigh(ids[0], 857)
        assert sp["remaining_g"] == 700 and sp["percent"] == 70, sp
        print("bobines et pesée : OK")

        # --- imprimantes simulées
        x1 = FakeConn(1, "Hermes", "bambu", "X1 Carbon", [
            {"unit": 0, "slot": 0, "label": "AMS 1 · 1", "type": "PLA", "color": "#111111", "empty": False},
            {"unit": 0, "slot": 1, "label": "AMS 1 · 2", "type": "PLA", "color": "#D62828", "empty": False},
            {"unit": 0, "slot": 2, "label": "AMS 1 · 3", "type": "", "color": None, "empty": True},
            {"unit": 0, "slot": 3, "label": "AMS 1 · 4", "type": "PETG", "color": "#1E6FD9", "empty": False},
            {"unit": 255, "slot": 0, "label": "Bobine externe", "type": "PLA", "color": "#FFFFFF", "empty": False}])
        zr = FakeConn(2, "ZR", "moonraker", "ZR Ultra", [], declarable=4, can_remap=False)
        hub.connectors[1], hub.connectors[2] = x1, zr
        locs = stock.locations()
        assert {"printer_id": 1, "printer": "Hermes", "slot_key": "1", "label": "Hermes · AMS 1 · 2"} in locs["printers"]
        assert sum(1 for x in locs["printers"] if x["printer_id"] == 2) == 4
        red = stock.create({"material": "PLA", "colors": ["#D62828"], "brand": "Sunlu",
                            "location": {"kind": "printer", "printer_id": 1, "slot_key": "1"}})[0]
        other = stock.create({"material": "PLA", "colors": ["#D62828"],
                              "location": {"kind": "printer", "printer_id": 1, "slot_key": "1"}})[0]
        assert stock.get(red)["loc_kind"] == "out" and stock.get(other)["location"] == "Hermes · AMS 1 · 2"
        print("emplacements sur les imprimantes : OK")

        # --- décompte après impression (mapping AMS : filament 0 → logement 1)
        m = tmp / "j.part"
        library.build_test_3mf(m, [{"index": 1, "time": 600, "weight": 30,
                                    "filaments": [(1, "PLA", "#D62828", 20), (2, "PLA", "#FFFFFF", 10)]}],
                               model_id="BL-P001")
        f = library.add_file(m, "Logo.gcode.3mf")
        run_id = db.ex("INSERT INTO runs(queue_id, file_id, plate, printer_id, status, started, mapping, progress) "
                       "VALUES(0,?,1,1,'printing',0,?,50)", (f["id"], json.dumps([1, 2])))
        run = db.q1("SELECT * FROM runs WHERE id=?", (run_id,))
        notes = stock.consume_run(run, 0.5)
        assert stock.get(other)["remaining_g"] == 990 and notes, notes
        hist = stock.history(other)
        assert hist[0]["kind"] == "print" and hist[0]["grams"] == -10, hist
        print("décompte par impression : OK")

        # --- plan de chargement : rouge déjà en AMS 2, blanc à charger dans le logement vide (pas la bobine externe)
        qid = production.add_to_queue(f["id"], 1)
        plan = stock.load_plan(db.q1("SELECT * FROM queue WHERE id=?", (qid,)))
        p1 = plan["plans"][0]
        assert p1["name"] == "Hermes" and p1["changes"] == 1, p1
        rows = {r["index"]: r for r in p1["rows"]}
        assert rows[0]["action"] == "ok" and rows[0]["slot_key"] == "1"
        assert rows[1]["action"] == "load" and rows[1]["slot_key"] == "2" and rows[1]["spool"]["id"] == ids[0], rows[1]   # l'entamée d'abord
        res = await stock.mark_loaded(1, "2", "PLA", "#FFFFFF", ids[0], True)
        assert res["written"] == "printer" and x1.written == [(2, "PLA", "#FFFFFF")], (res, x1.written)
        assert stock.get(ids[0])["location"] == "Hermes · AMS 1 · 3"
        # ZR sans macro : écrit dans Vigie (bobines déclarées), tête n°N obligatoire
        res = await stock.mark_loaded(2, "0", "PLA", "#FFFFFF", None, True)
        assert res["written"] == "vigie" and json.loads(zr.row["manual_slots"])[0] == {"type": "PLA", "color": "#FFFFFF"}
        print("plan de chargement : OK")

        # --- import Amazon et texte collé
        items = stock.parse_amazon_csv(AMAZON_CSV.encode())
        assert len(items) == 3, items
        lot = items[0]
        assert lot["count"] == 4 and [s["color_name"] for s in lot["spools"]] == ["noir", "blanc", "rouge", "bleu"], lot
        assert lot["spools"][0]["brand"].lower() == "sunlu" and lot["spools"][0]["price"] == 19.99
        silk = items[1]
        assert silk["count"] == 2 and silk["spools"][0]["effect"] == "silk" and silk["spools"][0]["special"] == "bicolore"
        assert silk["spools"][0]["colors"] == ["#C9A227", "#A8A9AD"], silk["spools"][0]
        petg = items[2]["spools"][0]
        assert petg["material"] == "PETG" and petg["effect"] == "phosphorescent" and petg["special"] == "transparent", petg
        txt = stock.parse_text("eSun PLA+ Filament 1.75mm Gris 1kg 21,99 €\nautre chose\nPolymaker PolyTerra PLA Matte Vert 1kg")
        assert len(txt) == 2 and txt[0]["spools"][0]["material"] == "PLA+" and txt[0]["spools"][0]["price"] == 21.99
        assert txt[1]["spools"][0]["effect"] == "matte" and txt[1]["spools"][0]["brand"] == "Polymaker"
        assert stock.parse_title("Filament à mémoire de forme SMP 500g")["spools"][0]["material"] == "SMP"
        # Lots : toujours des bobines de 1 kg (réglable), couleurs réparties
        r = stock.parse_title("SUNLU PLA 10kg Filament 1.75mm, Noir", "159,90")
        assert r["count"] == 10 and r["net_g"] == 1000 and r["spools"][0]["price"] == 15.99 and "découpés" in r["check"], r
        r = stock.parse_title("Filament PLA 10kg 1.75mm 5 couleurs Noir Blanc Rouge Bleu Vert")
        assert [x["color_name"] for x in r["spools"]].count("vert") == 2 and r["count"] == 10, r
        r = stock.parse_title("ELEGOO PLA Filament 1.75mm Lot de 4 Noir 2x Blanc 2x")
        assert [x["color_name"] for x in r["spools"]] == ["noir", "noir", "blanc", "blanc"], r
        r = stock.parse_title("Kingroon PLA 1.75mm 10 x 1kg Multicolore 10 couleurs")
        assert r["count"] == 10 and r["spools"][0]["special"] == "" and r["check"] == "couleurs à préciser", r
        r = stock.parse_title("Filament PLA 1.75mm 3kg Noir Blanc")
        assert r["count"] == 3 and "vérifie la répartition" in r["check"], r
        db.set_setting("standard_spool_g", 500)
        assert stock.parse_title("PLA 2kg Rouge")["count"] == 4
        db.set_setting("standard_spool_g", 1000)
        print("import Amazon / texte : OK")
        hub.connectors.clear()
    print("Tous les tests du stock sont passés.")


if __name__ == "__main__":
    asyncio.run(main())
