"""Étiquettes : lecture d'une photo (code-barres / QR + texte par OCR local) et QR Vigie à coller sur les bobines.

Tout est local : zbar pour les codes, Tesseract pour le texte. Aucun service en ligne.
"""
import io
import logging
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import stock

log = logging.getLogger("vigie")

QR_PREFIX = "VIGIE:S:"      # contenu de secours si le QR ne contient pas d'adresse


# ================================================================ lecture d'une photo

def _image(raw: bytes):
    from PIL import Image, ImageOps
    img = Image.open(io.BytesIO(raw))
    img = ImageOps.exif_transpose(img)      # photo de téléphone : remettre à l'endroit
    return img.convert("RGB")


def read_codes(img) -> list[dict]:
    """Codes-barres (EAN, UPC, Code 128…) et QR présents sur la photo."""
    try:
        from pyzbar import pyzbar
    except Exception as e:  # noqa: BLE001 - bibliothèque zbar absente
        log.info("zbar indisponible : %s", e)
        return []
    from PIL import ImageOps
    gray = ImageOps.grayscale(img)
    found, seen = [], set()
    variants = [gray]
    if max(gray.size) > 1600:
        r = 1600 / max(gray.size)
        variants.append(gray.resize((int(gray.width * r), int(gray.height * r))))
    variants += [gray.rotate(90, expand=True), ImageOps.autocontrast(gray)]
    for v in variants:
        for code in pyzbar.decode(v):
            data = code.data.decode("utf-8", errors="replace").strip()
            if data and data not in seen:
                seen.add(data)
                found.append({"type": code.type, "data": data})
        if found:
            break
    return found


def ocr_langs() -> str:
    try:
        out = subprocess.run(["tesseract", "--list-langs"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""
    langs = [x.strip() for x in out.splitlines()[1:] if x.strip() in ("fra", "eng", "deu", "spa", "ita")]
    return "+".join(langs) or "eng"


def read_text(img) -> str:
    """OCR local avec Tesseract (photo agrandie, en niveaux de gris, contraste renforcé)."""
    if not shutil.which("tesseract"):
        return ""
    from PIL import ImageFilter, ImageOps
    g = ImageOps.grayscale(img)
    scale = 2000 / max(g.size)
    if scale > 1.05 or scale < 0.7:
        g = g.resize((int(g.width * scale), int(g.height * scale)))
    g = ImageOps.autocontrast(g).filter(ImageFilter.SHARPEN)
    langs = ocr_langs()
    texts = []
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "label.png"
        g.save(p)
        for psm in ("11", "6"):        # 11 : texte épars (étiquettes) ; 6 : bloc de texte
            try:
                r = subprocess.run(["tesseract", str(p), "stdout", "-l", langs, "--psm", psm],
                                   capture_output=True, text=True, timeout=60)
                texts.append(r.stdout)
            except (OSError, subprocess.TimeoutExpired) as e:
                log.info("OCR impossible : %s", e)
    lines, seen = [], set()
    for t in texts:
        for line in t.splitlines():
            line = re.sub(r"\s+", " ", line).strip()
            if len(line) >= 2 and line.lower() not in seen:
                seen.add(line.lower())
                lines.append(line)
    return "\n".join(lines)


TEMP_RANGE = re.compile(r"(\d{2,3})\s*(?:°|º|o)?\s*C?\s*[-~–—/à]\s*(\d{2,3})\s*(?:°|º|o)?\s*C", re.I)


def parse_label(text: str) -> dict:
    """Ce qu'on peut tirer du texte d'une étiquette : matière, marque, couleur, poids, diamètre, températures."""
    low = text.lower()
    base = stock.parse_title(text.replace("\n", " "))["spools"][0]
    guess = {k: base.get(k) for k in ("material", "special", "effect", "net_g", "colors", "color_name")}
    # Marque : seulement si on la reconnaît (le premier mot d'un texte OCR est souvent du bruit).
    known = sorted(set(stock.BRANDS) | set(stock.sdb_info()["manufacturers"] if stock.sdb_entries() else []),
                   key=len, reverse=True)
    guess["brand"] = next((b for b in known if len(b) > 2 and
                           re.search(r"(?<![a-z0-9])" + re.escape(b.lower()) + r"(?![a-z0-9])", low)), "")
    # « Color : Black » / « Couleur : Noir » prime sur les couleurs trouvées ailleurs dans le texte.
    m = re.search(r"(?:colou?r|couleur|farbe)\s*[:：]?\s*([a-zà-ÿ][a-zà-ÿ \-]{2,25})", low)
    if m:
        named = stock.parse_title(m.group(1))["spools"][0]
        if named.get("colors"):
            guess["colors"], guess["color_name"] = named["colors"][:1], named["color_name"]
    if (guess.get("colors") or []) and guess.get("special") not in ("bicolore", "tricolore", "multicolore / dégradé"):
        guess["colors"] = guess["colors"][:1]
        guess["color_name"] = (guess.get("color_name") or "").split(" / ")[0]
    d = re.search(r"(1[.,]75|2[.,]85|3[.,]00?)\s*mm", low)
    guess["diameter"] = float(d.group(1).replace(",", ".")) if d else 1.75
    temps = [(int(a), int(b)) for a, b in TEMP_RANGE.findall(text) if 30 <= int(a) <= int(b) <= 450]
    nozzle = next(((a, b) for a, b in temps if a >= 150), None)
    bed = next(((a, b) for a, b in temps if b <= 130), None)
    if nozzle:
        guess["nozzle_min"], guess["nozzle_max"] = nozzle
    if bed:
        guess["bed_min"], guess["bed_max"] = bed
    # Compléments SpoolmanDB : poids de la bobine vide et teinte exacte si la référence y figure.
    if guess["brand"]:
        guess["tare_g"] = stock.tare_for(guess["brand"], guess.get("net_g") or 1000)
        words = [guess["brand"], guess.get("material") or ""]
        cname = (guess.get("color_name") or "").split(" / ")[0]
        en = {"noir": "black", "blanc": "white", "rouge": "red", "bleu": "blue", "vert": "green", "jaune": "yellow",
              "gris": "grey", "argent": "silver", "or": "gold", "violet": "purple", "rose": "pink", "marron": "brown"}
        if cname in en:
            hits = stock.sdb_search(" ".join(words + [en[cname]]), limit=5)
            if len(hits) >= 1 and hits[0]["colors"]:
                guess["colors"] = hits[0]["colors"][:1] if len(hits[0]["colors"]) == 1 else hits[0]["colors"]
                guess["sdb"] = f"{hits[0]['manufacturer']} {hits[0]['material']} {hits[0]['name']}"
    return guess


def spool_id_from_code(data: str) -> int | None:
    m = re.search(r"#/s/(\d+)\b", data) or re.match(re.escape(QR_PREFIX) + r"(\d+)$", data)
    return int(m.group(1)) if m else None


def scan(raw: bytes) -> dict:
    """Photo → bobine Vigie (QR), référence connue (code-barres) ou fiche devinée (OCR)."""
    try:
        img = _image(raw)
    except Exception as e:  # noqa: BLE001
        raise ValueError("Image illisible (formats acceptés : JPEG, PNG, HEIC converti par le téléphone).") from e
    codes = read_codes(img)
    for c in codes:
        sid = spool_id_from_code(c["data"])
        if sid and stock.get(sid):
            return {"kind": "spool", "spool": stock.get(sid), "codes": codes}
    ean = next((re.sub(r"\D", "", c["data"]) for c in codes if c["type"] in ("EAN13", "EAN8", "UPCA", "UPCE")
                or re.fullmatch(r"\d{8,14}", c["data"])), "")
    pr = stock.product_by_ean(ean) if ean else None
    if pr:
        return {"kind": "product", "product": pr, "codes": codes, "ean": ean}
    text = read_text(img)
    guess = parse_label(text) if text else {}
    return {"kind": "guess", "guess": guess, "text": text, "codes": codes, "ean": ean,
            "ocr": bool(shutil.which("tesseract"))}


# ================================================================ QR Vigie et planche d'étiquettes

def qr_svg(data: str, size_mm: float = 22) -> str:
    import qrcode
    import qrcode.image.svg
    img = qrcode.make(data, image_factory=qrcode.image.svg.SvgPathImage, border=1, box_size=10)
    svg = img.to_string(encoding="unicode")
    svg = re.sub(r"<\?xml[^>]*>", "", svg)
    return re.sub(r'width="[^"]+" height="[^"]+"', f'width="{size_mm}mm" height="{size_mm}mm"', svg, count=1)


def spool_url(base: str, sid: int) -> str:
    return f"{base.rstrip('/')}/#/s/{sid}"


def labels_html(spools: list[dict], base: str, fmt: str = "50x30") -> str:
    """Page imprimable : une étiquette par bobine (QR + n° + matière / couleur / marque)."""
    from html import escape
    w, h = {"50x30": (50, 30), "40x30": (40, 30), "62x29": (62, 29)}.get(fmt, (50, 30))
    a4 = fmt == "a4"
    if a4:
        w, h = 70, 37
    qr = min(h - 6, 24)
    items = []
    for sp in spools:
        colors = sp["colors"] or ["#ffffff"]
        step = 100 / len(colors)
        sw = (f"background:{colors[0]}" if len(colors) == 1 else
              "background:conic-gradient(" + ",".join(f"{c} {i * step}% {(i + 1) * step}%" for i, c in enumerate(colors)) + ")")
        title = f"{sp['material']} · {(sp.get('color_name') or '').capitalize()}"
        sub = " · ".join(x for x in (sp.get("brand"), sp.get("ref"), sp.get("effect"), sp.get("special")) if x)
        items.append(f"""<div class="lab">{qr_svg(spool_url(base, sp['id']), qr)}
          <div class="txt"><div class="num">n°{sp['id']}</div><div class="t">{escape(title)}</div>
          <div class="s">{escape(sub)}</div><div class="s">{int(sp.get('net_g') or 0)} g · ⌀ {sp.get('diameter') or 1.75}</div>
          <span class="sw" style="{sw}"></span></div></div>""")
    page = "size: A4; margin: 8mm" if a4 else f"size: {w}mm {h}mm; margin: 0"
    grid = ("display:grid;grid-template-columns:repeat(2,{w}mm);gap:2mm 4mm".format(w=w) if a4 else "")
    return f"""<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Étiquettes Vigie</title>
<style>@page {{ {page} }} body {{ margin:0; font-family: system-ui, sans-serif; }}
.sheet {{ {grid} }}
.lab {{ width:{w}mm; height:{h}mm; box-sizing:border-box; padding:2mm; display:flex; gap:2mm; align-items:center;
  overflow:hidden; {'' if a4 else 'page-break-after: always;'} {'border:0.2mm dashed #bbb;' if a4 else ''} }}
.lab svg {{ flex:none; }} .txt {{ min-width:0; display:grid; gap:0.4mm; position:relative; }}
.num {{ font: 700 4.2mm ui-monospace, monospace; }} .t {{ font-weight:700; font-size:3mm; line-height:1.1; }}
.s {{ font-size:2.4mm; color:#333; line-height:1.15; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }}
.sw {{ position:absolute; right:0; top:0; width:4mm; height:4mm; border-radius:50%; border:0.2mm solid #000; }}
.bar {{ padding:10px; font-size:14px; }} @media print {{ .bar {{ display:none; }} }}</style></head><body>
<div class="bar">{len(spools)} étiquette(s) · format {escape(fmt)} · <button onclick="print()">Imprimer</button></div>
<div class="sheet">{''.join(items)}</div></body></html>"""

