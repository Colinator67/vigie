"""Stock de bobines : emplacements, pesée, décompte par impression, base SpoolmanDB, import Amazon,
et plan de chargement (« quel filament mettre dans quel logement de quelle imprimante »)."""
import csv
import io
import json
import logging
import re
import statistics
import time
from pathlib import Path

import httpx

from . import db, library, production
from .hub import hub

log = logging.getLogger("vigie")

MATERIALS = ["PLA", "PLA+", "PLA-CF", "PETG", "PETG-CF", "ABS", "ASA", "TPU", "PA", "PA-CF", "PA6-CF", "PA12",
             "PC", "PP", "PVA", "HIPS", "SMP", "PET", "PCTG", "PEEK"]
SPECIALS = ["", "bicolore", "tricolore", "multicolore / dégradé", "thermochromique", "photochromique",
            "transparent", "pailleté", "marbre", "bois", "métal"]
EFFECTS = ["", "silk", "matte", "phosphorescent", "brillant", "satiné"]
LOC_KINDS = ("grid", "shelf", "printer", "out", "reserve", "used")
SPOOLMANDB_URL = "https://donkie.github.io/SpoolmanDB/filaments.json"


# ================================================================ emplacements

def storage_cfg() -> dict:
    cfg = db.get_setting("storage", None) or {}
    cfg.setdefault("cols", 6)
    cfg.setdefault("rows", 4)
    cfg.setdefault("shelves", [{"name": "Étagère 1", "levels": 2}, {"name": "Étagère 2", "levels": 2}])
    return cfg


def grid_cells(cfg: dict | None = None) -> list[str]:
    cfg = cfg or storage_cfg()
    return [f"{_col(c)}{r + 1}" for r in range(int(cfg["rows"])) for c in range(int(cfg["cols"]))]


def _col(i: int) -> str:
    s = ""
    i += 1
    while i:
        i, rem = divmod(i - 1, 26)
        s = chr(65 + rem) + s
    return s


def shelf_spots(cfg: dict | None = None) -> list[str]:
    cfg = cfg or storage_cfg()
    return [f"{sh['name']} · étage {lv + 1}" for sh in cfg["shelves"] for lv in range(int(sh.get("levels") or 1))]


def printer_slots() -> list[dict]:
    """Tous les logements des imprimantes (AMS, têtes), même vides, pour y « ranger » une bobine."""
    out = []
    for c in sorted(hub.connectors.values(), key=lambda c: c.row.get("sort_order") or 0):
        if c.row["kind"] == "demo":
            continue
        slots = production.pview(c)["slots"]
        if not slots and c.state.get("declarable"):
            slots = [{"unit": 0, "slot": i, "label": "Buse" if c.state["declarable"] == 1 else f"Tête {i + 1}"}
                     for i in range(c.state["declarable"])]
        for sl in slots:
            out.append({"printer_id": c.id, "printer": c.row["name"], "slot_key": production.slot_key(c.row["kind"], sl),
                        "label": f"{c.row['name']} · {sl.get('label')}"})
    return out


def locations() -> dict:
    cfg = storage_cfg()
    return {"storage": cfg, "grid": grid_cells(cfg), "shelves": shelf_spots(cfg), "printers": printer_slots()}


def loc_label(sp: dict) -> str:
    k = sp.get("loc_kind")
    if k == "grid":
        return f"Rangement {sp.get('loc')}"
    if k == "shelf":
        return sp.get("loc") or "Étagère"
    if k == "printer":
        c = hub.connectors.get(sp.get("printer_id"))
        name = c.row["name"] if c else "Imprimante"
        label = sp.get("slot_key") or ""
        if c:
            for sl in printer_slots():
                if sl["printer_id"] == c.id and sl["slot_key"] == sp.get("slot_key"):
                    return sl["label"]
        return f"{name} · {label}"
    return {"out": "Hors stockage", "reserve": "Réserve", "used": "Terminée"}.get(k, "?")


# ================================================================ bobines

def _colors(v) -> list[str]:
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except ValueError:
            v = [v]
    out = []
    for c in v or []:
        c = str(c).strip().upper()
        if not c.startswith("#"):
            c = "#" + c
        if re.fullmatch(r"#[0-9A-F]{6}", c):
            out.append(c)
    return out[:6]


def public(row: dict) -> dict:
    sp = dict(row)
    sp["colors"] = _colors(row.get("colors"))
    sp["color"] = sp["colors"][0] if sp["colors"] else None
    sp["location"] = loc_label(sp)
    net = sp.get("net_g") or 0
    rem = sp.get("remaining_g")
    sp["percent"] = round(100 * rem / net) if net and rem is not None else None
    if not sp.get("color_name") and sp["colors"]:
        sp["color_name"] = " / ".join(dict.fromkeys(production.color_name(c) for c in sp["colors"]))
    sp["dry_alert"] = dry_alert(sp)
    return sp


# ----- séchage : matières qui reprennent l'humidité, et délai après ouverture / dernier séchage
DRY_DAYS = {"PA": 3, "PA-CF": 3, "PA6-CF": 3, "PA12": 3, "PC": 4, "PVA": 2, "TPU": 10, "PETG": 14, "PETG-CF": 14,
            "PCTG": 14, "ASA": 21, "ABS": 21}
DRY_TEMPS = {"PLA": (50, 6), "PLA+": (50, 6), "PETG": (65, 6), "ABS": (80, 4), "ASA": (80, 4), "TPU": (55, 8),
             "PA": (85, 10), "PA-CF": (85, 10), "PC": (80, 8), "PVA": (55, 8), "PP": (55, 6)}


def dry_alert(sp: dict) -> str:
    days = DRY_DAYS.get((sp.get("material") or "").upper())
    if not days or sp.get("loc_kind") == "used":
        return ""
    ref = max(x for x in (sp.get("dried_at"), sp.get("opened_at"), 0) if x is not None)
    if not ref:
        return ""
    age = (time.time() - ref) / 86400
    if age < days:
        return ""
    return f"à sécher : {'séchée' if sp.get('dried_at') else 'ouverte'} il y a {int(age)} j ({sp['material']} : {days} j max)"


def get(sid: int) -> dict | None:
    r = db.q1("SELECT * FROM spools WHERE id=?", (sid,))
    return public(r) if r else None


def list_spools(include_used: bool = False) -> list[dict]:
    sql = "SELECT * FROM spools" + ("" if include_used else " WHERE loc_kind != 'used'") + " ORDER BY material, brand, id"
    return [public(r) for r in db.q(sql)]


def event(sid: int, kind: str, grams=None, remaining=None, run_id=None, note: str = "", cost=None):
    db.ex("INSERT INTO spool_events(spool_id, ts, kind, grams, remaining, run_id, note, cost) VALUES(?,?,?,?,?,?,?,?)",
          (sid, time.time(), kind, grams, remaining, run_id, note, cost))


FIELDS = ("material", "color_name", "special", "effect", "brand", "ref", "price", "net_g", "remaining_g", "tare_g",
          "product_id", "rfid",
          "diameter", "notes", "source")


def _clean(data: dict) -> dict:
    out = {}
    for k in FIELDS:
        if k not in data:
            continue
        v = data[k]
        if k == "product_id":
            out[k] = int(v) if v not in (None, "") else None
            continue
        if k in ("price", "net_g", "remaining_g", "tare_g", "diameter"):
            if v in (None, ""):
                v = None
            else:
                try:
                    v = round(float(str(v).replace(",", ".")), 2)
                except ValueError as e:
                    raise ValueError(f"Valeur numérique invalide pour {k} : {v}") from e
                if v < 0:
                    raise ValueError(f"{k} ne peut pas être négatif.")
        else:
            v = str(v or "").strip()[:120]
        out[k] = v
    if "material" in out:
        out["material"] = out["material"].upper() or "PLA"
    if "colors" in data:
        out["colors"] = json.dumps(_colors(data["colors"]))
    return out


def create(data: dict, count: int = 1) -> list[int]:
    vals = _clean(data)
    vals.setdefault("net_g", 1000)
    if vals.get("remaining_g") is None:
        vals["remaining_g"] = vals["net_g"]
    if vals.get("tare_g") is None and vals.get("brand"):
        vals["tare_g"] = tare_for(vals["brand"], vals.get("net_g") or 1000)
    vals["created"] = time.time()
    ids = []
    for _ in range(max(1, min(int(count or 1), 50))):
        cols = ",".join(vals)
        sid = db.ex(f"INSERT INTO spools({cols}) VALUES({','.join('?' for _ in vals)})", tuple(vals.values()))
        event(sid, "create", remaining=vals["remaining_g"])
        ids.append(sid)
    loc = data.get("location")
    if loc:
        for sid in ids:
            move(sid, loc, quiet=True)
    return ids


def update(sid: int, data: dict) -> dict:
    vals = _clean(data)
    if vals:
        vals["updated"] = time.time()
        db.ex(f"UPDATE spools SET {','.join(f'{k}=?' for k in vals)} WHERE id=?", (*vals.values(), sid))
    if data.get("location"):
        move(sid, data["location"])
    return get(sid)


def delete(sid: int):
    db.ex("DELETE FROM spool_events WHERE spool_id=?", (sid,))
    db.ex("DELETE FROM spools WHERE id=?", (sid,))


def parse_location(loc: dict) -> dict:
    kind = (loc or {}).get("kind")
    if kind not in LOC_KINDS:
        raise ValueError("Emplacement inconnu.")
    out = {"loc_kind": kind, "loc": "", "printer_id": None, "slot_key": ""}
    if kind == "grid":
        cell = str(loc.get("loc") or "").upper()
        if cell not in grid_cells():
            raise ValueError(f"Case {cell} hors du rangement.")
        out["loc"] = cell
    elif kind == "shelf":
        spot = str(loc.get("loc") or "")
        if spot not in shelf_spots():
            raise ValueError("Étagère inconnue.")
        out["loc"] = spot
    elif kind == "printer":
        out["printer_id"] = int(loc.get("printer_id") or 0)
        out["slot_key"] = str(loc.get("slot_key") or "")
        if out["printer_id"] not in hub.connectors:
            raise ValueError("Imprimante inconnue.")
    return out


def move(sid: int, loc: dict, quiet: bool = False) -> dict:
    """Range la bobine. Sur une imprimante, la bobine qui occupait ce logement passe « hors stockage »."""
    dest = parse_location(loc)
    if dest["loc_kind"] == "printer":
        for other in db.q("SELECT id FROM spools WHERE loc_kind='printer' AND printer_id=? AND slot_key=? AND id!=?",
                          (dest["printer_id"], dest["slot_key"], sid)):
            db.ex("UPDATE spools SET loc_kind='out', loc='', printer_id=NULL, slot_key='' WHERE id=?", (other["id"],))
            event(other["id"], "move", note="retirée de l'imprimante (remplacée)")
    db.ex("UPDATE spools SET loc_kind=?, loc=?, printer_id=?, slot_key=?, updated=?, emptied=? WHERE id=?",
          (dest["loc_kind"], dest["loc"], dest["printer_id"], dest["slot_key"], time.time(),
           time.time() if dest["loc_kind"] == "used" else None, sid))
    if dest["loc_kind"] == "printer":
        db.ex("UPDATE spools SET opened_at=? WHERE id=? AND opened_at IS NULL", (time.time(), sid))
    sp = get(sid)
    if not quiet:
        event(sid, "load" if dest["loc_kind"] == "printer" else "empty" if dest["loc_kind"] == "used" else "move",
              note=sp["location"])
    return sp


def weigh(sid: int, gross_g: float) -> dict:
    """Pesée de la bobine entière : restant = poids mesuré − bobine vide."""
    sp = get(sid)
    if not sp:
        raise ValueError("Bobine introuvable.")
    if sp.get("tare_g") is None:
        raise ValueError("Indique d'abord le poids de la bobine vide (fiche de la bobine, ou base SpoolmanDB).")
    remaining = max(0.0, round(float(gross_g) - sp["tare_g"], 1))
    db.ex("UPDATE spools SET remaining_g=?, updated=? WHERE id=?", (remaining, time.time(), sid))
    event(sid, "weigh", grams=float(gross_g), remaining=remaining, note=f"pesée {gross_g:g} g")
    return get(sid)


def adjust(sid: int, remaining: float, note: str = "") -> dict:
    remaining = max(0.0, round(float(remaining), 1))
    db.ex("UPDATE spools SET remaining_g=?, updated=? WHERE id=?", (remaining, time.time(), sid))
    event(sid, "adjust", remaining=remaining, note=note)
    return get(sid)


def spools_on(pid: int) -> dict[str, dict]:
    return {r["slot_key"]: public(r) for r in
            db.q("SELECT * FROM spools WHERE loc_kind='printer' AND printer_id=?", (pid,))}


def history(sid: int) -> list[dict]:
    return db.q("SELECT * FROM spool_events WHERE spool_id=? ORDER BY ts DESC LIMIT 100", (sid,))


# ================================================================ décompte par impression

def consume_run(run: dict, factor: float) -> list[str]:
    """Retire des bobines le filament utilisé par une impression lancée par Vigie (au prorata si interrompue)."""
    if factor <= 0:
        return []
    f = library.get(run["file_id"]) if run.get("file_id") else None
    plate = library.plate_info(f, run["plate"]) if f else None
    if not plate:
        return []
    try:
        mapping = json.loads(run.get("mapping") or "null")
    except ValueError:
        mapping = None
    loaded = spools_on(run["printer_id"])
    used = [x for x in plate.get("filaments", []) if x.get("grams")]
    notes = []
    for fl in used:
        sp = None
        if mapping and fl["index"] < len(mapping) and mapping[fl["index"]] is not None and mapping[fl["index"]] >= 0:
            sp = loaded.get(str(mapping[fl["index"]]))
        elif len(used) == 1 and len(loaded) == 1:
            sp = next(iter(loaded.values()))
        elif str(fl["index"]) in loaded and not mapping:
            sp = loaded[str(fl["index"])]
        if not sp:
            continue
        grams = round(fl["grams"] * min(1.0, factor), 1)
        remaining = max(0.0, round((sp.get("remaining_g") or 0) - grams, 1))
        db.ex("UPDATE spools SET remaining_g=?, updated=? WHERE id=?", (remaining, time.time(), sp["id"]))
        cost = round(grams * sp["price"] / sp["net_g"], 2) if sp.get("price") and sp.get("net_g") else None
        event(sp["id"], "print", grams=-grams, remaining=remaining, run_id=run["id"], cost=cost,
              note=f"{f['name']}" + ("" if factor >= 1 else f" (interrompue à {round(factor * 100)} %)"))
        if cost:
            db.ex("UPDATE runs SET cost=COALESCE(cost, 0) + ? WHERE id=?", (cost, run["id"]))
        notes.append(f"{sp['material']} {sp.get('color_name') or ''} −{grams:g} g")
        if remaining < 50:
            hub.broadcast({"type": "spool_low", "spool": public({**sp, "remaining_g": remaining})})
    if notes:
        hub.broadcast({"type": "stock"})
    return notes


# ================================================================ SpoolmanDB (poids des bobines vides)

def _sdb_path() -> Path:
    return db.DATA_DIR / "spoolmandb.json"


_sdb_cache: dict = {}


def sdb_entries() -> list[dict]:
    p = _sdb_path()
    if not p.exists():
        return []
    mtime = p.stat().st_mtime
    if _sdb_cache.get("mtime") != mtime:
        try:
            raw = json.loads(p.read_text())
        except ValueError:
            raw = []
        _sdb_cache.update(mtime=mtime, data=raw, tares=None)
    return _sdb_cache["data"]


async def sdb_update() -> int:
    async with httpx.AsyncClient(timeout=60, follow_redirects=True) as c:
        r = await c.get(SPOOLMANDB_URL)
        r.raise_for_status()
        data = r.json()
    keep = ("id", "manufacturer", "name", "material", "weight", "spool_weight", "diameter", "color_hex",
            "color_hexes", "finish", "glow", "translucent", "multi_color_direction", "extruder_temp", "bed_temp")
    slim = [{k: e.get(k) for k in keep} for e in data if isinstance(e, dict)]
    _sdb_path().write_text(json.dumps(slim))
    return len(slim)


def sdb_info() -> dict:
    p = _sdb_path()
    return {"count": len(sdb_entries()), "updated": p.stat().st_mtime if p.exists() else None,
            "manufacturers": sorted({e["manufacturer"] for e in sdb_entries() if e.get("manufacturer")})}


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def tare_for(brand: str, net_g: float = 1000) -> float | None:
    """Poids typique de la bobine vide pour ce fabricant (médiane SpoolmanDB pour ce poids de filament)."""
    b = _norm(brand)
    if not b:
        return None
    vals = [e["spool_weight"] for e in sdb_entries() if e.get("spool_weight") and _norm(e.get("manufacturer")) == b
            and abs((e.get("weight") or 1000) - (net_g or 1000)) < 1]
    if not vals:
        vals = [e["spool_weight"] for e in sdb_entries() if e.get("spool_weight") and _norm(e.get("manufacturer")) == b]
    return round(statistics.median(vals)) if vals else None


def sdb_search(q: str, limit: int = 25) -> list[dict]:
    words = [_norm(w) for w in (q or "").split() if _norm(w)]
    if not words:
        return []
    out = []
    for e in sdb_entries():
        hay = _norm(f"{e.get('manufacturer')} {e.get('material')} {e.get('name')} {e.get('finish') or ''}")
        if all(w in hay for w in words):
            colors = e.get("color_hexes") or ([e["color_hex"]] if e.get("color_hex") else [])
            out.append({**e, "colors": _colors(colors)})
            if len(out) >= limit:
                break
    return out


# ================================================================ import des achats (Amazon, texte collé)

BRANDS = ["Bambu Lab", "Sunlu", "eSun", "Elegoo", "Polymaker", "Prusament", "Creality", "Geeetech", "Eryone", "Jayo",
          "Kingroon", "Anycubic", "Overture", "Hatchbox", "Amazon Basics", "Fiberlogy", "Spectrum", "Formfutura",
          "Extrudr", "Fillamentum", "Sovol", "Snapmaker", "TTYT3D", "iSANMATE", "Kexcelled", "Zyltech", "Duramic",
          "Inland", "Atomic", "ColorFabb", "3DJake", "Rosa3D", "Azurefilm", "Qidi", "Flashforge", "Voxelab", "Ziro",
          "Tinmorry", "Giantarm", "Comgrow", "Kingroon", "R3D", "Amolen", "Paramount 3D", "Nanovia", "Francofil",
          "Dremel", "Wondermaker", "Proto-pasta", "Treed", "Sakata", "Raise3D", "Ultimaker", "Siraya Tech", "Yousu"]
COLOR_WORDS = [
    (r"blanc\w*|white|weiss|blanco", "#FFFFFF", "blanc"), (r"noir\w*|black|schwarz|negro", "#111111", "noir"),
    (r"rouge\w*|red\b|rot\b|rojo", "#D62828", "rouge"), (r"bleu\s?marine|navy", "#1B2A5C", "bleu marine"),
    (r"bleu\s?ciel|sky\s?blue|light\s?blue|bleu\s?clair", "#7FB7F0", "bleu clair"),
    (r"bleu\w*|blue|blau|azul", "#1E6FD9", "bleu"), (r"vert\s?fonc\w*|dark\s?green", "#1E5631", "vert foncé"),
    (r"vert\w*|green|grün|verde", "#2E9E44", "vert"), (r"jaune\w*|yellow|gelb|amarillo", "#F5D90A", "jaune"),
    (r"orange", "#F28C28", "orange"), (r"gris\s?fonc\w*|dark\s?gr[ae]y", "#4A4A4A", "gris foncé"),
    (r"gris\w*|gr[ae]y|grau", "#8E9089", "gris"), (r"argent\w*|silver", "#A8A9AD", "argent"),
    (r"\bor\b|gold|doré\w*", "#C9A227", "or"), (r"violet\w*|purple|lila", "#7B3FB5", "violet"),
    (r"rose\w*|pink", "#F28BB6", "rose"), (r"magenta", "#D1288C", "magenta"),
    (r"marron\w*|brown|braun", "#6B4226", "marron"), (r"beige|ivoire|ivory|cream|crème", "#D9C3A0", "beige"),
    (r"turquoise|teal", "#2EC4B6", "turquoise"), (r"cyan", "#22B8E0", "cyan"), (r"bronze|cuivre|copper", "#B06A2E", "cuivre"),
    (r"transparent|clear|natur\w*|natural", "#EDEDED", "transparent"),
]
SPECIAL_WORDS = [(r"dual[\s-]?colou?r|bi[\s-]?colou?r|bicolore|two[\s-]?colou?r|2 couleurs", "bicolore"),
                 (r"tri[\s-]?colou?r|tricolore|3 couleurs", "tricolore"),
                 (r"rainbow|arc[\s-]en[\s-]ciel|multicolou?r|dégradé|gradient", "multicolore / dégradé"),
                 (r"thermo\w*|temperature colou?r chang\w*|change de couleur", "thermochromique"),
                 (r"photochrom\w*|uv colou?r chang\w*", "photochromique"),
                 (r"transparent|translucent|clear", "transparent"), (r"glitter|paillet\w*|sparkle|galaxy", "pailleté"),
                 (r"marbl\w*|marbre", "marbre"), (r"wood|bois", "bois")]
EFFECT_WORDS = [(r"silk|soie|soyeux", "silk"), (r"glow|phospho\w*|lumin\w*", "phosphorescent"),
                (r"\bmatt?e?\b|\bmat\b", "matte"), (r"satin\w*", "satiné")]
FILAMENT_HINT = re.compile(r"filament|1[.,]75\s?mm|\bPLA\b|\bPETG\b|\bABS\b|\bTPU\b|\bASA\b|bobine|spool", re.I)


def parse_title(title: str, price=None, qty: int = 1) -> dict:
    """Devine matière, couleur, effet, fabricant et poids d'après le titre d'un produit."""
    t = " " + title + " "
    low = t.lower()
    material = "PLA"
    for m in sorted(MATERIALS + ["PLA PLUS", "PLA Pro", "ABS+"], key=len, reverse=True):
        if re.search(r"(?<![a-z0-9])" + re.escape(m.lower()).replace(r"\-", r"[\s-]?") + r"(?![a-z0-9])", low):
            material = {"PLA PLUS": "PLA+", "PLA Pro": "PLA+", "ABS+": "ABS"}.get(m, m)
            break
    if re.search(r"shape\s?memory|mémoire de forme", low):
        material = "SMP"
    brand = ""
    for b in sorted(set(BRANDS) | set(sdb_info()["manufacturers"] if sdb_entries() else []), key=len, reverse=True):
        if len(b) > 2 and re.search(r"(?<![a-z0-9])" + re.escape(b.lower()) + r"(?![a-z0-9])", low):
            brand = b
            break
    if not brand:
        first = title.strip().split()[0] if title.strip() else ""
        brand = first if first and first.upper() not in MATERIALS and not first[0].isdigit() else ""
    found = []          # (position dans le titre, couleur, nom) : on garde l'ordre du titre
    taken = []
    for pat, hexv, name in COLOR_WORDS:
        for mm in re.finditer(r"(?<![a-zà-ÿ])(?:" + pat + r")(?![a-zà-ÿ])", low):
            if any(a <= mm.start() < b for a, b in taken) or any(h == hexv for _, h, _ in found):
                continue
            taken.append((mm.start(), mm.end()))
            found.append((mm.start(), hexv, name))
            break
    found.sort()
    colors, names = [h for _, h, _ in found], [n for _, _, n in found]
    special = next((name for pat, name in SPECIAL_WORDS if re.search(pat, low)), "")
    effect = next((name for pat, name in EFFECT_WORDS if re.search(pat, low)), "")
    if special == "transparent" and colors == ["#EDEDED"]:
        names = ["transparent"]
    count, net, note = lot_size(low)
    if count > 1 and special == "multicolore / dégradé" and re.search(r"\d+\s*(?:couleurs|colou?rs|coloris)|multicolou?re", low) \
            and not re.search(r"rainbow|arc[\s-]en[\s-]ciel|dégradé|gradient", low):
        special = ""        # « lot multicolore » = plusieurs bobines de couleurs différentes, pas une bobine arc-en-ciel
    multi = special in ("bicolore", "tricolore", "multicolore / dégradé")
    per, check = distribute(low, count, colors, names, multi)
    if note:
        check = (check + " · " if check else "") + note
    unit_price = None
    if price not in (None, ""):
        try:
            unit_price = round(float(str(price).replace("€", "").replace(",", ".").strip()) / max(1, count), 2)
        except ValueError:
            unit_price = None
    spools = [{"material": material, "brand": brand, "special": special, "effect": effect, "net_g": net,
               "price": unit_price, **p} for p in per]
    q = max(1, int(qty or 1))
    return {"title": title.strip(), "count": count * q, "per_lot": count, "net_g": net, "check": check,
            "spools": spools * q}


def standard_spool_g() -> float:
    return float(db.get_setting("standard_spool_g", 1000) or 1000)


def _grams(v: str, unit: str) -> float:
    x = float(v.replace(",", "."))
    return x * 1000 if unit == "kg" else x


def lot_size(low: str) -> tuple[int, float, str]:
    """Nombre de bobines et poids de chacune d'après le titre : « 4 x 1kg », « lot de 10 », « 10kg »…
    Une quantité totale (« 10 kg ») est découpée en bobines du poids standard (1 kg par défaut)."""
    std = standard_spool_g()
    weights = [_grams(v, u) for v, u in re.findall(r"(\d+(?:[.,]\d+)?)\s?(kg|g)\b", low)]
    weights = [w for w in weights if 50 <= w <= 100000]
    m = re.search(r"(\d{1,2})\s*(?:x|×|\*)\s*(\d+(?:[.,]\d+)?)\s?(kg|g)\b", low) \
        or re.search(r"(\d+(?:[.,]\d+)?)\s?(kg|g)\s*(?:x|×|\*)\s*(\d{1,2})\b", low)
    if m:
        g = m.groups()
        if g[0].replace(",", "").replace(".", "").isdigit() and g[1] in ("kg", "g"):     # « 1kg x 4 »
            return int(g[2]), _grams(g[0], g[1]), ""
        return int(g[0]), _grams(g[1], g[2]), ""
    m = re.search(r"(?:lot|pack|set|paquet|bundle)\s*(?:de|of)?\s*(\d{1,2})(?!\s?(?:kg|g|mm)\b|[.,]\d)", low) \
        or re.search(r"(\d{1,2})\s*(?:rouleaux|bobines|spools|rolls|pcs|pièces|pieces|unités|packs?)\b", low)
    if m:
        n = int(m.group(1))
        small = [w for w in weights if w <= std * 1.25]
        return max(1, n), (min(small) if small else std), ""
    total = max(weights) if weights else None
    if total and total > std * 1.25:
        n = max(1, round(total / std))
        return n, std, f"{total / 1000:g} kg découpés en {n} bobines de {std / 1000:g} kg"
    n = re.search(r"(\d{1,2})\s*(?:couleurs|colou?rs|coloris)\b", low)
    if n and int(n.group(1)) > 1 and total and total > std * 1.25:
        return int(n.group(1)), std, ""
    return 1, (total if total and 100 <= total <= std * 1.25 else std), ""


def distribute(low: str, count: int, colors: list, names: list, multi: bool) -> tuple[list[dict], str]:
    """Répartit les couleurs d'un lot entre ses bobines : quantités écrites (« 2 noir, 3 blanc »),
    sinon autant de chaque couleur, sinon à vérifier."""
    if multi or not colors:
        one = {"colors": colors if multi else [], "color_name": " / ".join(names) if multi else ""}
        return [dict(one) for _ in range(count)], ("" if multi or count == 1 else "couleurs à préciser")
    if count == 1:
        return [{"colors": colors[:1], "color_name": names[0]}], (
            f"plusieurs couleurs citées ({', '.join(names)}) : vérifie" if len(colors) > 1 else "")
    # Quantités explicites par couleur : « 2x noir », « noir x2 », « 2 noir », « noir (2) »
    qty = {}
    for pat, hexv, name in COLOR_WORDS:
        if hexv not in colors:
            continue
        c = r"(?:" + pat + r")(?![a-zà-ÿ])"
        m = re.search(r"(\d{1,2})\s*(?:x|×)?\s*" + c, low) or re.search(c + r"\s*(?:x|×|\()\s*(\d{1,2})", low)
        if m and 0 < int(m.group(1)) <= count:
            qty[hexv] = int(m.group(1))
    if qty and sum(qty.values()) == count:
        out = [{"colors": [h], "color_name": names[colors.index(h)]} for h in colors for _ in range(qty.get(h, 0))]
        return out, ""
    if count % len(colors) == 0:
        k = count // len(colors)
        return [{"colors": [h], "color_name": n} for h, n in zip(colors, names) for _ in range(k)], ""
    out = [{"colors": [colors[i % len(colors)]], "color_name": names[i % len(colors)]} for i in range(count)]
    return out, f"{count} bobines pour {len(colors)} couleurs : vérifie la répartition"


def parse_amazon_csv(raw: bytes) -> list[dict]:
    """Export « Demander vos données » d'Amazon (Retail.OrderHistory.*.csv) : une ligne par article commandé."""
    text = raw.decode("utf-8-sig", errors="replace")
    rows = list(csv.DictReader(io.StringIO(text)))
    out = []
    for r in rows:
        title = r.get("Product Name") or r.get("Nom du produit") or r.get("Title") or ""
        if not title or not FILAMENT_HINT.search(title):
            continue
        if (r.get("Order Status") or "").lower() in ("cancelled", "annulée"):
            continue
        qty = int(float(r.get("Quantity") or r.get("Quantité") or 1) or 1)
        price = r.get("Unit Price") or r.get("Prix unitaire") or None
        order = r.get("Order ID") or r.get("Numéro de commande") or ""
        item = parse_title(title, price, qty)
        item.update(order=order, date=(r.get("Order Date") or "")[:10], asin=r.get("ASIN") or "",
                    source=f"amazon:{order}:{r.get('ASIN') or ''}")
        item["known"] = bool(db.q1("SELECT 1 FROM spools WHERE source=?", (item["source"],)))
        out.append(item)
    return out


def parse_text(text: str) -> list[dict]:
    """Titres collés (une ligne par produit) ; un prix « 23,99 € » sur la ligne est repris."""
    out = []
    for line in (text or "").splitlines():
        line = line.strip()
        if len(line) < 6 or not FILAMENT_HINT.search(line):
            continue
        m = re.search(r"(\d+[.,]\d{2})\s?€|€\s?(\d+[.,]\d{2})", line)
        price = (m.group(1) or m.group(2)) if m else None
        item = parse_title(re.sub(r"\d+[.,]\d{2}\s?€|€\s?\d+[.,]\d{2}", "", line), price)
        item.update(source="", known=False)
        out.append(item)
    return out


# ================================================================ plan de chargement

def _key(kind: str, sl: dict) -> str:
    return production.slot_key(kind, sl)


def suggest(ftype: str, color: str, grams: float | None, exclude: set[int], tol: float | None) -> dict | None:
    """Meilleure bobine du stock pour ce filament : même matière, couleur la plus proche, assez de filament.
    On préfère les bobines rangées (pas déjà sur une imprimante) et les bobines entamées."""
    best, best_score = None, None
    for sp in list_spools():
        if sp["id"] in exclude or production._ftype(sp["material"]) != production._ftype(ftype):
            continue
        if grams and sp.get("remaining_g") is not None and sp["remaining_g"] < grams:
            continue
        dist = production.color_distance(sp["color"] or "", color or "") if sp["color"] else 999
        if tol is not None and dist > tol:
            continue
        score = (sp["loc_kind"] == "printer", round(dist / 10), sp.get("remaining_g") or 9999)
        if best_score is None or score < best_score:
            best, best_score = sp, score
    return best


def load_plan(item: dict) -> dict:
    """Pour un travail de la file : sur chaque imprimante compatible, ce qui est déjà bon et ce qu'il faut charger."""
    f = library.get(item["file_id"])
    plate = library.plate_info(f, item["plate"]) if f else None
    if not plate:
        raise ValueError("Fichier ou plaque introuvable.")
    needed = [x for x in plate.get("filaments", []) if x.get("grams") is None or x["grams"] > 0]
    mode = db.get_setting("color_match", "approx")
    tol = production.COLOR_TOLERANCE.get(mode)
    subs = production.item_subs(item)
    plans = []
    for c in sorted(hub.connectors.values(), key=lambda c: c.row.get("sort_order") or 0):
        ok, why = production.check_printer({**item, "target_type": item.get("target_type") or "auto"}, f, plate,
                                           c.state, c.row)
        if not ok or c.row["kind"] == "demo":
            continue
        pv = production.pview(c)
        kind = c.row["kind"]
        slots = list(pv["slots"])
        if not slots and pv.get("declarable"):
            slots = [{"unit": 0, "slot": i, "label": "Buse" if pv["declarable"] == 1 else f"Tête {i + 1}",
                      "type": "", "color": None, "empty": True} for i in range(pv["declarable"])]
        if kind == "bambu" and any(s["unit"] != 255 for s in slots):
            slots = [s for s in slots if s["unit"] != 255]
        if not slots:
            continue
        fixed = kind == "moonraker" and pv.get("can_remap") is False
        loaded = spools_on(c.id)
        used_keys, rows, exclude = set(), {}, set()

        def fits(sl, fl):
            if sl.get("empty") or production._ftype(sl.get("type")) != production._ftype(fl["type"]):
                return None
            sub = subs.get(str(fl["index"])) or {}
            if sub.get("mode") == "any":
                return 0.0
            if tol is None:
                return 0.0
            if not sl.get("color"):
                return None
            d = production.color_distance(sl["color"], fl["color"] or "")
            return d if d <= tol else None

        # 1) ce qui est déjà chargé
        for fl in needed:
            cands = [(fits(sl, fl), sl) for sl in slots if _key(kind, sl) not in used_keys
                     and (not fixed or sl["slot"] == fl["index"])]
            cands = [x for x in cands if x[0] is not None]
            if cands:
                sl = min(cands, key=lambda x: x[0])[1]
                used_keys.add(_key(kind, sl))
                rows[fl["index"]] = {"action": "ok", "slot": sl}
        # 2) ce qu'il faut charger : logement vide d'abord, sinon un logement dont la bobine ne sert pas
        missing = [fl for fl in needed if fl["index"] not in rows]
        for fl in missing:
            if fixed:
                target = next((sl for sl in slots if sl["slot"] == fl["index"]), None)
            else:
                free = [sl for sl in slots if _key(kind, sl) not in used_keys]
                target = next((sl for sl in free if sl.get("empty")), None) or (free[0] if free else None)
            if not target:
                rows[fl["index"]] = {"action": "impossible", "slot": None}
                continue
            used_keys.add(_key(kind, target))
            sp = suggest(fl["type"], fl["color"], fl.get("grams"), exclude, tol)
            if sp:
                exclude.add(sp["id"])
            rows[fl["index"]] = {"action": "load", "slot": target, "spool": sp}
        out_rows = []
        for fl in needed:
            r = rows[fl["index"]]
            sl = r.get("slot")
            out_rows.append({
                "index": fl["index"], "type": fl["type"], "color": fl["color"], "grams": fl.get("grams"),
                "color_name": production.color_name(fl["color"] or ""),
                "action": r["action"], "slot_key": _key(kind, sl) if sl else None,
                "slot_label": sl.get("label") if sl else None,
                "current": {"type": sl.get("type") or "", "color": sl.get("color"), "empty": bool(sl.get("empty"))} if sl else None,
                "current_spool": loaded.get(_key(kind, sl)) if sl else None,
                "spool": r.get("spool"),
            })
        changes = sum(1 for r in out_rows if r["action"] == "load")
        impossible = any(r["action"] == "impossible" for r in out_rows)
        free = production.printer_ready(c) or (c.state["online"] and c.state["status"] in production.READY_STATUSES)
        plans.append({
            "printer_id": c.id, "name": c.row["name"], "model": c.row.get("model") or "", "kind": kind,
            "online": c.state["online"], "status": c.state.get("detail") or c.state["status"], "free": bool(free),
            "changes": changes, "impossible": impossible, "fixed": fixed, "rows": out_rows,
            "slots": [{"key": _key(kind, sl), "label": sl.get("label"), "type": sl.get("type") or "",
                       "color": sl.get("color"), "empty": bool(sl.get("empty"))} for sl in slots],
            "can_write": kind == "bambu" or bool(pv.get("spool_write")) or bool(pv.get("declarable")),
        })
    plans.sort(key=lambda p: (p["impossible"], p["changes"], not p["free"], not p["online"]))
    return {"item_id": item["id"], "file": f["name"], "plate": item["plate"], "plans": plans,
            "ready": any(p["changes"] == 0 and not p["impossible"] for p in plans)}


async def mark_loaded(pid: int, slot_key: str, ftype: str, color: str, spool_id: int | None, write: bool) -> dict:
    """« C'est chargé » : la bobine du stock va dans ce logement, et l'imprimante est mise au courant si possible."""
    c = hub.connectors.get(pid)
    if not c:
        raise ValueError("Imprimante inconnue.")
    if spool_id:
        move(spool_id, {"kind": "printer", "printer_id": pid, "slot_key": slot_key})
        sp = get(spool_id)
        ftype, color = sp["material"] or ftype, sp["color"] or color or ""     # ce qui est vraiment chargé
    slot = next((sl for sl in c.state.get("slots") or [] if production.slot_key(c.row["kind"], sl) == slot_key), None)
    wrote = "stock"
    if write:
        if getattr(c, "set_filament", None) and (c.row["kind"] == "bambu" or c.state.get("spool_write")):
            await c.set_filament(slot or {"unit": 0, "slot": int(slot_key) if slot_key.isdigit() else 0},
                                 ftype, color)
            if slot:
                # Affichage immédiat en attendant que l'imprimante renvoie son état : la modification
                # s'efface toute seule dès que l'imprimante annonce la nouvelle bobine.
                production.set_override(c.row, slot, {"type": (ftype or "").upper(), "color": (color or "").upper(),
                                                      "name": ""})
            wrote = "printer"
        elif c.row["kind"] == "moonraker" and c.state.get("declarable"):
            try:
                manual = json.loads(c.row.get("manual_slots") or "[]")
            except ValueError:
                manual = []
            i = int(slot_key)
            manual += [{}] * (i + 1 - len(manual))
            manual[i] = {"type": (ftype or "").upper(), "color": (color or "").upper()}
            c.row["manual_slots"] = json.dumps(manual)
            db.ex("UPDATE printers SET manual_slots=? WHERE id=?", (c.row["manual_slots"], pid))
            if getattr(c, "raw", None):
                c._recompute()
            wrote = "vigie"
        elif slot:
            production.set_override(c.row, slot, {"type": (ftype or "").upper(), "color": (color or "").upper(),
                                                  "name": ""})
            wrote = "vigie"
    hub.on_state(c)
    hub.broadcast({"type": "stock"})
    hub.broadcast({"type": "queue"})
    production.scheduler.kick()
    return {"ok": True, "written": wrote}


async def startup_sdb():
    """Télécharge SpoolmanDB au premier démarrage (sans bloquer)."""
    if _sdb_path().exists():
        return
    try:
        n = await sdb_update()
        log.info("SpoolmanDB : %d filaments téléchargés", n)
    except Exception as e:  # noqa: BLE001
        log.info("SpoolmanDB indisponible pour l'instant : %s", e)



# ================================================================ séchage, coûts, statistiques

def dry(sid: int, temp: float | None, hours: float | None) -> dict:
    db.ex("UPDATE spools SET dried_at=?, updated=? WHERE id=?", (time.time(), time.time(), sid))
    note = " · ".join(x for x in (f"{temp:g} °C" if temp else "", f"{hours:g} h" if hours else "") if x)
    event(sid, "dry", note=note)
    return get(sid)


def month_stats() -> dict:
    t = time.localtime()
    start = time.mktime((t.tm_year, t.tm_mon, 1, 0, 0, 0, 0, 0, -1))
    r = db.q1("SELECT -COALESCE(SUM(grams), 0) AS g, COALESCE(SUM(cost), 0) AS c, COUNT(DISTINCT run_id) AS n "
              "FROM spool_events WHERE kind='print' AND ts >= ?", (start,))
    return {"grams": round(r["g"], 1), "cost": round(r["c"], 2), "prints": r["n"]}


def price_per_g(material: str) -> float:
    """Prix moyen au gramme de cette matière dans le stock (sinon le prix par défaut des réglages)."""
    rows = db.q("SELECT price, net_g FROM spools WHERE UPPER(material)=? AND price > 0 AND net_g > 0",
                ((material or "").upper(),))
    if rows:
        return sum(r["price"] / r["net_g"] for r in rows) / len(rows)
    return float(db.get_setting("default_price_kg", 20) or 20) / 1000


def plate_cost(plate: dict) -> float | None:
    fils = [f for f in plate.get("filaments", []) if f.get("grams")]
    if not fils:
        return None
    return round(sum(f["grams"] * price_per_g(f["type"]) for f in fils), 2)


# ================================================================ catalogue (références de bobines)

PRODUCT_FIELDS = ("ean", "brand", "ref", "material", "color_name", "special", "effect", "net_g", "tare_g", "price",
                  "diameter", "nozzle_min", "nozzle_max", "bed_min", "bed_max", "notes")


def product_public(row: dict) -> dict:
    pr = dict(row)
    pr["colors"] = _colors(row.get("colors"))
    pr["color"] = pr["colors"][0] if pr["colors"] else None
    pr["count"] = (db.q1("SELECT COUNT(*) AS n FROM spools WHERE product_id=? AND loc_kind!='used'", (row["id"],))
                   or {}).get("n", 0)
    if not pr.get("color_name") and pr["colors"]:
        pr["color_name"] = " / ".join(dict.fromkeys(production.color_name(c) for c in pr["colors"]))
    return pr


def products() -> list[dict]:
    return [product_public(r) for r in db.q("SELECT * FROM products ORDER BY brand, material, ref, color_name")]


def product(pid: int) -> dict | None:
    r = db.q1("SELECT * FROM products WHERE id=?", (pid,))
    return product_public(r) if r else None


def product_by_ean(ean: str) -> dict | None:
    ean = re.sub(r"\D", "", ean or "")
    if not ean:
        return None
    r = db.q1("SELECT * FROM products WHERE ean=?", (ean,))
    return product_public(r) if r else None


def _product_vals(data: dict) -> dict:
    out = {}
    for k in PRODUCT_FIELDS:
        if k not in data:
            continue
        v = data[k]
        if k in ("net_g", "tare_g", "price", "diameter", "nozzle_min", "nozzle_max", "bed_min", "bed_max"):
            if v in (None, ""):
                v = None
            else:
                try:
                    v = float(str(v).replace(",", "."))
                except ValueError as e:
                    raise ValueError(f"Valeur numérique invalide pour {k} : {v}") from e
                if k.startswith(("nozzle", "bed")):
                    v = int(v)
        elif k == "ean":
            v = re.sub(r"\D", "", str(v or ""))[:14]
        else:
            v = str(v or "").strip()[:120]
        out[k] = v
    if "material" in out:
        out["material"] = (out["material"] or "PLA").upper()
    if "colors" in data:
        out["colors"] = json.dumps(_colors(data["colors"]))
    return out


def save_product(data: dict, pid: int | None = None) -> dict:
    vals = _product_vals(data)
    if vals.get("ean"):
        other = db.q1("SELECT id FROM products WHERE ean=? AND id!=?", (vals["ean"], pid or 0))
        if other:
            pid = pid or other["id"]          # même code-barres : on met à jour la référence existante
    if pid:
        if vals:
            db.ex(f"UPDATE products SET {','.join(f'{k}=?' for k in vals)} WHERE id=?", (*vals.values(), pid))
    else:
        vals["created"] = time.time()
        pid = db.ex(f"INSERT INTO products({','.join(vals)}) VALUES({','.join('?' for _ in vals)})", tuple(vals.values()))
    return product(pid)


def delete_product(pid: int):
    db.ex("UPDATE spools SET product_id=NULL WHERE product_id=?", (pid,))
    db.ex("DELETE FROM products WHERE id=?", (pid,))


def spool_from_product(pr: dict) -> dict:
    keys = ("material", "brand", "ref", "colors", "color_name", "special", "effect", "net_g", "tare_g", "price", "diameter")
    return {**{k: pr.get(k) for k in keys}, "product_id": pr["id"]}


# ================================================================ RFID des bobines Bambu

_rfid_sig: dict[int, tuple] = {}
NO_UUID = {"", "0" * 32}


def sync_rfid(c) -> list[str]:
    """Bobines Bambu à puce : ajout automatique au stock, suivi du logement et du restant annoncé par l'AMS."""
    if c.row.get("kind") != "bambu" or not db.get_setting("rfid_auto", True):
        return []
    slots = c.state.get("slots") or []
    if not slots or not c.state.get("online"):
        return []                    # pas encore de rapport : surtout ne rien « retirer »
    sig = tuple((production.slot_key("bambu", s), s.get("uuid") or "", s.get("remain")) for s in slots)
    if _rfid_sig.get(c.id) == sig:
        return []
    _rfid_sig[c.id] = sig
    msgs = []
    present = {}
    for sl in slots:
        uuid = (sl.get("uuid") or "").upper()
        if uuid in NO_UUID or sl.get("empty"):
            continue
        key = production.slot_key("bambu", sl)
        present[key] = uuid
        sp = db.q1("SELECT * FROM spools WHERE rfid=?", (uuid,))
        net = float(sl.get("net_g") or 1000)
        remain = sl.get("remain")
        remaining = round(net * remain / 100, 1) if isinstance(remain, (int, float)) and remain >= 0 else None
        if not sp:
            sid = create({"material": sl.get("type") or "PLA", "colors": [sl["color"]] if sl.get("color") else [],
                          "brand": "Bambu Lab", "ref": sl.get("name") or "", "net_g": net,
                          "remaining_g": remaining if remaining is not None else net,
                          "tare_g": tare_for("Bambu Lab", net) or 250, "rfid": uuid, "source": "rfid",
                          "location": {"kind": "printer", "printer_id": c.id, "slot_key": key}})[0]
            db.ex("UPDATE spools SET rfid_remain=? WHERE id=?", (remain, sid))
            new = get(sid)
            msgs.append(f"Nouvelle bobine Bambu ajoutée au stock : n°{sid} {new['material']} {new['color_name']} "
                        f"({c.row['name']} · {sl.get('label')})")
            continue
        if not (sp["loc_kind"] == "printer" and sp["printer_id"] == c.id and sp["slot_key"] == key):
            move(sp["id"], {"kind": "printer", "printer_id": c.id, "slot_key": key})
            msgs.append(f"Bobine n°{sp['id']} détectée sur {c.row['name']} · {sl.get('label')}")
        if remaining is not None and remain != sp.get("rfid_remain"):
            db.ex("UPDATE spools SET remaining_g=?, rfid_remain=?, updated=? WHERE id=?",
                  (remaining, remain, time.time(), sp["id"]))
            event(sp["id"], "adjust", remaining=remaining, note=f"AMS : {remain} %")
    # Bobines à puce qui ne sont plus dans leur logement : sorties de l'AMS → hors stockage.
    for sp in db.q("SELECT * FROM spools WHERE loc_kind='printer' AND printer_id=? AND rfid != ''", (c.id,)):
        if present.get(sp["slot_key"]) != sp["rfid"]:
            db.ex("UPDATE spools SET loc_kind='out', printer_id=NULL, slot_key='' WHERE id=?", (sp["id"],))
            event(sp["id"], "move", note="retirée de l'AMS (RFID)")
    for m in msgs:
        hub.broadcast({"type": "rfid", "message": m})
    hub.broadcast({"type": "stock"})
    return msgs
