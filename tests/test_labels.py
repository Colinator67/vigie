"""Tests 0.5 : photo d'étiquette (QR, OCR), catalogue, RFID Bambu, séchage, coûts.

Lancer : python3 tests/test_labels.py   (depuis le dossier vigie/)
Nécessite tesseract et libzbar (installés dans l'image Docker) ; sinon les parties concernées sont sautées.
"""
import asyncio
import io
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app import db, labels, library, stock  # noqa: E402
from app.hub import hub  # noqa: E402

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"


def label_photo(lines, qr_data=None) -> bytes:
    from PIL import Image, ImageDraw, ImageFont
    img = Image.new("RGB", (1400, 900), "white")
    d = ImageDraw.Draw(img)
    font = ImageFont.truetype(FONT, 52) if Path(FONT).exists() else ImageFont.load_default()
    y = 60
    for line in lines:
        d.text((60, y), line, fill="black", font=font)
        y += 90
    if qr_data:
        import qrcode
        q = qrcode.make(qr_data, box_size=12, border=2).convert("RGB")
        img.paste(q, (1400 - q.width - 40, 900 - q.height - 40))
    out = io.BytesIO()
    img.save(out, "JPEG", quality=90)
    return out.getvalue()


class FakeBambu:
    def __init__(self, slots):
        self.id = 7
        self.row = {"id": 7, "name": "Hermes", "kind": "bambu", "model": "X1 Carbon", "slot_overrides": "{}"}
        self.state = {"online": True, "status": "idle", "slots": slots}
        self.alarms = []


async def main():
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        db.reset_for_tests(tmp)
        (tmp / "spoolmandb.json").write_text(json.dumps([
            {"id": "x", "manufacturer": "Sunlu", "name": "Black", "material": "PETG", "weight": 1000,
             "spool_weight": 154, "color_hex": "0A0A0A", "color_hexes": None}]))

        # --- analyse du texte d'une étiquette
        g = labels.parse_label("SUNLU\nPETG FILAMENT\nColor: Black\nNet weight: 1kg\nDiameter: 1.75mm\n"
                               "Printing temp: 220-250°C\nBed temp: 70-85°C\nLot 2309A")
        assert g["brand"] == "Sunlu" and g["material"] == "PETG" and g["net_g"] == 1000, g
        assert g["nozzle_min"] == 220 and g["nozzle_max"] == 250 and g["bed_min"] == 70, g
        assert g["colors"] == ["#0A0A0A"] and g["tare_g"] == 154 and g["diameter"] == 1.75, g
        print("analyse d'étiquette : OK")

        # --- QR Vigie : planche d'étiquettes et lecture
        sid = stock.create({"material": "PLA", "colors": ["#D62828"], "brand": "Sunlu", "price": 20})[0]
        html = labels.labels_html([stock.get(sid)], "http://192.0.2.41", "50x30")
        assert "<svg" in html and f"n°{sid}" in html and "@page { size: 50mm 30mm" in html
        assert labels.spool_id_from_code(f"http://192.0.2.41/#/s/{sid}") == sid
        if shutil.which("tesseract"):
            res = labels.scan(label_photo(["Vigie"], qr_data=f"http://farm/#/s/{sid}"))
            assert res["kind"] == "spool" and res["spool"]["id"] == sid, res
            res = labels.scan(label_photo(["ELEGOO", "PLA+ FILAMENT", "Color: Red", "1.75mm  1KG",
                                           "Nozzle: 205-230°C"]))
            gg = res["guess"]
            assert res["kind"] == "guess" and gg["material"] == "PLA+" and gg["brand"] == "Elegoo", (res["text"], gg)
            assert gg["color_name"] == "rouge" and gg["nozzle_min"] == 205, gg
            # code-barres connu → référence du catalogue (QR contenant un EAN, faute de générateur EAN ici)
            pr = stock.save_product({"ean": "6938936712345", "brand": "Sunlu", "material": "PETG", "colors": ["#0A0A0A"],
                                     "net_g": 1000, "price": 18.5})
            res = labels.scan(label_photo(["x"], qr_data="6938936712345"))
            assert res["kind"] == "product" and res["product"]["id"] == pr["id"], res
            print("photo d'étiquette (QR, OCR, code-barres) : OK")
        else:
            print("tesseract absent : lecture de photo non testée")

        # --- catalogue
        again = stock.save_product({"ean": "6938936712345", "price": 17.9})
        assert again["id"] == pr["id"] and again["price"] == 17.9           # même EAN : mise à jour
        ids = stock.create({**stock.spool_from_product(again)}, count=2)
        assert stock.product(pr["id"])["count"] == 2 and stock.get(ids[0])["price"] == 17.9
        print("catalogue : OK")

        # --- RFID Bambu
        uuid = "A1B2C3D4E5F60718293A4B5C6D7E8F90"
        slots = [{"unit": 0, "slot": 0, "label": "AMS 1 · 1", "type": "PLA", "color": "#00AE42", "name": "PLA Basic",
                  "empty": False, "uuid": uuid, "remain": 80, "net_g": 1000.0},
                 {"unit": 0, "slot": 1, "label": "AMS 1 · 2", "type": "PLA", "color": "#111111", "empty": False,
                  "uuid": "0" * 32, "remain": None}]
        c = FakeBambu(slots)
        hub.connectors[7] = c
        msgs = stock.sync_rfid(c)
        sp = next(x for x in stock.list_spools() if x["rfid"] == uuid)
        assert msgs and sp["remaining_g"] == 800 and sp["location"] == "Hermes · AMS 1 · 1" and sp["brand"] == "Bambu Lab", sp
        assert stock.sync_rfid(c) == []                                       # rien n'a changé
        c.state["slots"] = [{**slots[0], "slot": 2, "label": "AMS 1 · 3", "remain": 75}, slots[1]]
        stock.sync_rfid(c)
        sp = stock.get(sp["id"])
        assert sp["slot_key"] == "2" and sp["remaining_g"] == 750, sp
        c.state["slots"] = [slots[1]]
        stock.sync_rfid(c)
        assert stock.get(sp["id"])["loc_kind"] == "out"
        c.state["online"], c.state["slots"] = False, []
        assert stock.sync_rfid(c) == []
        hub.connectors.clear()
        print("RFID Bambu : OK")

        # --- séchage et coûts
        pa = stock.create({"material": "PA-CF", "colors": ["#222222"], "price": 40})[0]
        db.ex("UPDATE spools SET opened_at=? WHERE id=?", (time.time() - 5 * 86400, pa))
        assert stock.get(pa)["dry_alert"].startswith("à sécher"), stock.get(pa)
        assert stock.dry(pa, 85, 10)["dry_alert"] == ""
        assert stock.history(pa)[0]["kind"] == "dry" and "85 °C" in stock.history(pa)[0]["note"]
        m = tmp / "c.part"
        library.build_test_3mf(m, [{"index": 1, "time": 600, "weight": 50, "filaments": [(1, "PLA", "#D62828", 50)]}])
        f = library.add_file(m, "Cout.gcode.3mf")
        db.ex("UPDATE spools SET loc_kind='printer', printer_id=9, slot_key='0' WHERE id=?", (sid,))
        rid = db.ex("INSERT INTO runs(queue_id, file_id, plate, printer_id, status, started, mapping) "
                    "VALUES(0,?,1,9,'printing',0,'[0]')", (f["id"],))
        stock.consume_run(db.q1("SELECT * FROM runs WHERE id=?", (rid,)), 1.0)
        assert db.q1("SELECT cost FROM runs WHERE id=?", (rid,))["cost"] == 1.0          # 50 g à 20 €/kg
        ms = stock.month_stats()
        assert ms["grams"] == 50 and ms["cost"] == 1.0 and ms["prints"] == 1, ms
        assert stock.plate_cost(f["meta"]["plates"][0]) == 1.0
        print("séchage et coûts : OK")
    print("Tous les tests 0.5 sont passés.")


if __name__ == "__main__":
    asyncio.run(main())
