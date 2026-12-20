"""Trancheur de Vigie : service web (port 8792) qui tranche les modèles 3D avec OrcaSlicer 2.4.2 en ligne
de commande, avec des préréglages simples, et renvoie de quoi afficher le plateau tranché.

- seule une personne connectée à Vigie peut s'en servir (son cookie est vérifié auprès de Vigie) ;
- rien n'est jamais envoyé aux imprimantes : le résultat va dans la bibliothèque de Vigie, et la mise
  en file / le lancement restent dans le parcours habituel de Vigie (validation de Colin).
Contrat : trancheur/CONTRAT.md."""
from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import shutil
import threading
import time
import traceback
import zipfile
from pathlib import Path
from urllib.parse import urlparse

import httpx
from fastapi import Body, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response

from . import orca_core as oc

VIGIE = os.environ.get("VIGIE_URL", "http://127.0.0.1").rstrip("/")
DATA = Path(os.environ.get("TRANCHEUR_DATA", "/data"))
MODELS = DATA / "modeles"
JOBS = DATA / "tranches"
for d in (MODELS, JOBS):
    d.mkdir(parents=True, exist_ok=True)
FORMATS = {".stl": "stl", ".3mf": "3mf", ".step": "step", ".stp": "step", ".obj": "obj"}
KEEP_S = 3 * 24 * 3600            # modèles et tranches gardés 3 jours

app = FastAPI(title="Trancheur de Vigie")
app.add_middleware(GZipMiddleware, minimum_size=2000, compresslevel=5)
ORCA = oc.Orca()
LOCK = threading.Lock()           # une seule tranche à la fois (Orca prend tous les cœurs)
STATE: dict[str, dict] = {}       # job -> état

# ----------------------------------------------------------------------------- préréglages
MACHINES = [  # (motif dans le nom/modèle Vigie, profil machine, famille)
    (r"x1|herm", "Bambu Lab X1 Carbon 0.4 nozzle", "X1C"),
    (r"a1.?mini", "Bambu Lab A1 mini 0.4 nozzle", "A1M"),
    (r"\bu1\b|snapmaker", "Snapmaker U1 (0.4 nozzle)", "U1"),
    (r"zr|wondermaker", "WonderMaker ZR Ultra 0.4 nozzle", "ZR"),
]
MATIERES = ["PLA", "PLA Matte", "PLA Silk", "PETG", "ABS", "ASA", "TPU"]
FILAMENTS = {
    "U1": {"PLA": ["Snapmaker PLA @U1"], "PLA Matte": ["Snapmaker PLA Matte @U1"],
           # « PLA Silk @U1 » fait planter le CLI 2.4.2 : profil Matte (mêmes températures) en repli
           "PLA Silk": ["Snapmaker PLA Matte @U1"], "PETG": ["Snapmaker PETG @U1"],
           "ABS": ["Snapmaker ABS @U1"], "ASA": ["Snapmaker ASA @U1"],
           "TPU": ["Snapmaker TPU @U1", "Generic TPU @System", "Generic TPU"]},
    "X1C": {"PLA": ["Bambu PLA Basic @BBL X1C"], "PLA Matte": ["Bambu PLA Matte @BBL X1C"],
            "PLA Silk": ["Bambu PLA Silk @BBL X1C"], "PETG": ["Bambu PETG Basic @BBL X1C"],
            "ABS": ["Bambu ABS @BBL X1C"], "ASA": ["Bambu ASA @BBL X1C 0.4 nozzle", "Bambu ASA @BBL X1C"],
            "TPU": ["Bambu TPU 95A @BBL X1C", "Bambu TPU 95A HF @BBL X1C"]},
    "A1M": {"PLA": ["Bambu PLA Basic @BBL A1M"], "PLA Matte": ["Bambu PLA Matte @BBL A1M"],
            "PLA Silk": ["Bambu PLA Silk @BBL A1M"], "PETG": ["Bambu PETG Basic @BBL A1M 0.4 nozzle", "Bambu PETG Basic @BBL A1M"],
            "ABS": ["Generic ABS @BBL A1M", "Generic ABS"], "ASA": ["Generic ASA @BBL A1M", "Generic ASA"],
            "TPU": ["Bambu TPU 95A @BBL A1M", "Generic TPU @BBL A1M", "Generic TPU"]},
    "ZR": {"PLA": ["WonderMaker PLA Basic"], "PLA Matte": ["WonderMaker PLA Matte"], "PLA Silk": ["WonderMaker PLA Silk"],
           "PETG": ["WonderMaker PETG Basic"], "ABS": ["WonderMaker ABS"], "ASA": ["WonderMaker ASA"],
           "TPU": ["WonderMaker TPU 95A"]},
}
HAUTEURS = [0.12, 0.16, 0.20, 0.24, 0.28]
RESISTANCES = {
    "legere": ("Légère", "2 parois, 10 %", dict(wall_loops=2, sparse_infill_density="10%", top_shell_layers=4, bottom_shell_layers=3)),
    "standard": ("Standard", "3 parois, 15 %", dict(wall_loops=3, sparse_infill_density="15%")),
    "solide": ("Solide", "4 parois, 30 %", dict(wall_loops=4, sparse_infill_density="30%", top_shell_layers=5, bottom_shell_layers=4)),
    "tres_solide": ("Très solide", "6 parois, 50 % gyroïde",
                    dict(wall_loops=6, sparse_infill_density="50%", sparse_infill_pattern="gyroid",
                         top_shell_layers=6, bottom_shell_layers=5)),
}
AVERTISSEMENTS_MUETS = {"not_support_traditional_timelapse"}
AVERTISSEMENTS = {
    "bed_temperature_too_high_than_filament": "Température du plateau plus haute que celle conseillée pour un des filaments.",
    "filament_too_hot": "Un filament est imprimé plus chaud que conseillé.",
}


# ----------------------------------------------------------------------------- Bambu Lab
# Toutes les imprimantes Bambu Lab connues d'OrcaSlicer (profils machine du fabricant « BBL », ex. « Bambu Lab P1S
# 0.6 nozzle ») sont lues dans les profils au lieu d'une liste en dur : un modèle ajouté par une nouvelle version
# d'Orca apparaît tout seul. Les filaments viennent des profils compatibles avec la machine (compatible_printers).
BBL_RX = re.compile(r"^Bambu Lab (.+?) (\d\.\d) nozzle$")
BBL_ALIAS = {  # écritures courantes ou codes de modèle Bambu -> nom du modèle dans Orca
    "x1c": "X1 Carbon", "x1-c": "X1 Carbon", "x1 c": "X1 Carbon", "a1m": "A1 mini", "a1-mini": "A1 mini",
    "a1mini": "A1 mini", "h2dp": "H2D Pro", "h2d-pro": "H2D Pro", "bl-p001": "X1 Carbon", "bl-p002": "X1",
    "c11": "P1P", "c12": "P1S", "c13": "X1E", "n1": "A1 mini", "n2s": "A1", "n7": "P2S", "o1d": "H2D", "o1s": "H2S",
}
BBL_FAMILLE = {"X1 Carbon": "X1C", "A1 mini": "A1M"}   # préréglages filaments vérifiés à la main (FILAMENTS)
BBL_FILAMENTS = {  # matière -> débuts de nom des profils filament, par ordre de préférence
    "PLA": ["Bambu PLA Basic", "Generic PLA"], "PLA Matte": ["Bambu PLA Matte", "Generic PLA"],
    "PLA Silk": ["Bambu PLA Silk", "Generic PLA Silk", "Generic PLA"],
    "PETG": ["Bambu PETG Basic", "Bambu PETG HF", "Generic PETG"], "ABS": ["Bambu ABS", "Generic ABS"],
    "ASA": ["Bambu ASA", "Generic ASA"], "TPU": ["Bambu TPU 95A", "Bambu TPU 95A HF", "Generic TPU"],
}
_bbl_cache: dict = {}


def bbl_machines() -> dict[str, dict[str, str]]:
    """{"P1S": {"0.4": "Bambu Lab P1S 0.4 nozzle", "0.6": …}, …} d'après les profils d'Orca."""
    key = ("machines", id(ORCA.profiles.index))
    if key not in _bbl_cache:
        out: dict[str, dict[str, str]] = {}
        for m in ORCA.profiles.index.values():
            if m["kind"] != "machine" or not m["selectable"] or m["vendor"] != "BBL":
                continue
            g = BBL_RX.match(m["name"])
            if g:
                out.setdefault(g.group(1), {}).setdefault(g.group(2), m["name"])
        _bbl_cache[key] = out
    return _bbl_cache[key]


def bbl_model_of(p: dict) -> str | None:
    """Modèle Bambu Lab d'une imprimante de Vigie : champ « modèle » d'abord, puis son nom."""
    models = sorted(bbl_machines(), key=len, reverse=True)        # « A1 mini » avant « A1 », « H2D Pro » avant « H2D »
    for txt in (str(p.get("model") or ""), str(p.get("name") or "")):
        t = txt.lower().replace("_", " ")
        for alias, model in BBL_ALIAS.items():
            if re.search(rf"(?<![a-z0-9]){re.escape(alias)}(?![a-z0-9])", t) and model in models:
                return model
        for model in models:
            if re.search(rf"(?<![a-z0-9]){re.escape(model.lower())}(?![a-z0-9])", t):
                return model
    return None


def buse_of(machine: str) -> float:
    g = BBL_RX.match(machine) or re.search(r"(\d\.\d) ?nozzle", machine)
    return float(g.groups()[-1]) if g else 0.4


def bbl_filament(machine: str, matiere: str) -> str | None:
    """Profil filament compatible avec cette machine Bambu Lab, pour une matière (buse exacte préférée)."""
    key = ("filament", id(ORCA.profiles.index), machine, matiere)
    if key in _bbl_cache:
        return _bbl_cache[key]
    buse = f"{buse_of(machine):.1f} nozzle"
    found = None
    for prefix in BBL_FILAMENTS.get(matiere, []):
        cands = []
        for m in list(ORCA.profiles.index.values()):
            if m["kind"] != "filament" or not m["selectable"] or not m["name"].startswith(prefix + " @"):
                continue
            try:
                comp = ORCA.profiles.flatten(m["name"]).get("compatible_printers") or []
            except oc.OrcaError:
                continue
            if machine in comp:
                cands.append(m["name"])
        if cands:
            # buse exacte, puis profil générique (sans buse dans le nom), puis le plus court
            found = sorted(cands, key=lambda n: (0 if buse in n else 2 if re.search(r"\d\.\d nozzle", n) else 1,
                                                 len(n), n))[0]
            break
    _bbl_cache[key] = found
    return found


def machine_for(p: dict) -> tuple[str, str] | None:
    txt = f"{p.get('name', '')} {p.get('model', '')}".lower()
    over = _overrides().get(str(p.get("id"))) or {}
    if over.get("machine"):
        return over["machine"], over.get("famille", "")
    if p.get("kind") == "bambu" or "bambu" in txt:
        model = bbl_model_of(p)
        if model:
            buses = bbl_machines()[model]
            try:
                voulue = f"{float(over.get('buse') or p.get('nozzle_diameter') or 0.4):.1f}"
            except (TypeError, ValueError):
                voulue = "0.4"
            prof = buses.get(voulue) or buses.get("0.4") or next(iter(buses.values()))
            return prof, BBL_FAMILLE.get(model, "BBL")
    for rx, prof, fam in MACHINES:
        if re.search(rx, txt):
            return prof, fam
    return None


def _overrides() -> dict:
    f = DATA / "machines.json"   # {"3": {"machine": "Snapmaker U1 (0.4 nozzle)", "famille": "U1"}}
    try:
        return json.loads(f.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def filament_for(fam: str, matiere: str, machine: str = "") -> str:
    m = next((x for x in MATIERES if x.lower() == str(matiere or "PLA").strip().lower()), None)
    if not m:
        raise HTTPException(400, f"Matière inconnue : {matiere}. Choix : {', '.join(MATIERES)}.")
    verifie = not machine or machine in {prof for _, prof, _ in MACHINES}   # préréglages en dur : buses de 0,4 seulement
    for name in (FILAMENTS.get(fam, {}).get(m, []) if verifie else []):
        if name in ORCA.profiles.index:
            return name
    if machine.startswith("Bambu Lab"):
        name = bbl_filament(machine, m)
        if name:
            return name
    raise HTTPException(400, f"Pas de profil {m} pour cette imprimante.")


# Plateau (surface) supposé posé sur chaque machine : c'est lui qui donne la température du lit. Sans lui le CLI
# prend « Cool Plate » : lit à 0 °C sur la U1 (ses profils ne renseignent que hot_plate_temp), PETG/ABS refusés ailleurs.
# Réglable par imprimante dans data/machines.json : {"1": {"machine": "...", "famille": "X1C", "plateau": "Textured PEI Plate"}}
# Plateau par défaut de toutes les machines : VIGIE_PLAQUE_DEFAUT (.env), ou {"defaut": {"plateau": "..."}} dans
# data/machines.json ; sinon PEI texturé (Colin : PEI texturé sur toutes ses machines, 20/12/2026).
PLAQUE_DEFAUT = os.environ.get("VIGIE_PLAQUE_DEFAUT", "").strip() or "Textured PEI Plate"
PLAQUES: dict[str, list[str]] = {}       # famille -> plateau, si une famille doit différer du défaut
PLAQUE_CLE = {"Textured PEI Plate": "textured_plate_temp", "High Temp Plate": "hot_plate_temp",
              "Engineering Plate": "eng_plate_temp", "Cool Plate": "cool_plate_temp",
              "Supertack Plate": "supertack_plate_temp"}
PLAQUE_NOM = {"Textured PEI Plate": "PEI texturé", "High Temp Plate": "PEI lisse (haute temp.)",
              "Engineering Plate": "Engineering", "Cool Plate": "Cool Plate", "Supertack Plate": "Cool Plate SuperTack"}


def _temp(fl: dict, key: str) -> float:
    v = fl.get(key)
    v = v[0] if isinstance(v, list) and v else v
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def plaque_for(pid, fam: str, filaments: list[str]) -> tuple[str, int, dict]:
    """Plateau posé sur la machine, température du lit, et réglages à forcer. Les profils Snapmaker U1 ne donnent
    une température que pour le PEI lisse (hot_plate_temp) : pour le PEI texturé on reprend ces valeurs."""
    fl = [ORCA.profiles.flatten(f) for f in filaments]
    ov = _overrides()
    voulu = ((ov.get(str(pid)) or {}).get("plateau") or (ov.get("defaut") or {}).get("plateau")
             or (PLAQUES.get(fam) or [PLAQUE_DEFAUT])[0])
    cle = PLAQUE_CLE.get(voulu, "textured_plate_temp")
    if all(_temp(f, cle) > 0 for f in fl):
        return voulu, int(max(_temp(f, cle) for f in fl)), {}
    for autre in ("hot_plate_temp", "textured_plate_temp", "eng_plate_temp"):
        if all(_temp(f, autre) > 0 for f in fl):
            t = int(max(_temp(f, autre) for f in fl))
            t0 = int(max(_temp(f, autre + "_initial_layer") or _temp(f, autre) for f in fl))
            return voulu, t, {cle: t, cle + "_initial_layer": t0}
    raise HTTPException(400, "Température du lit inconnue pour cette matière sur cette imprimante.")


def process_for(machine: str, hauteur: float) -> tuple[str, dict]:
    """Profil process le plus proche de la hauteur voulue ; « Standard/Optimal/Fine/Draft » préférés."""
    procs = [p["name"] for p in ORCA.profiles.listing("process", printer=machine, limit=500)]
    best, score = None, 1e9
    for n in procs:
        m = re.match(r"\s*(\d+\.\d+)", n)
        if not m:
            continue
        h = float(m.group(1))
        pen = 0 if re.search(r"Standard|Optimal|Fine|Draft", n) else 0.005
        pen += 0.02 if re.search(r"Support|Benchy|Strength|Quality", n) else 0
        s = abs(h - hauteur) + pen
        if s < score:
            best, score = n, s
    if not best:
        raise oc.OrcaError(f"Aucun profil d'impression pour {machine}.")
    h = float(re.match(r"\s*(\d+\.\d+)", best).group(1))
    return best, ({} if abs(h - hauteur) < 1e-3 else {"layer_height": f"{hauteur:.2f}"})


def bed_of(machine: str) -> dict:
    fl = ORCA.profiles.flatten(machine)
    pts = [tuple(float(t) for t in str(p).split("x")) for p in fl.get("printable_area") or ["0x0", "256x256"]]
    return dict(x0=min(p[0] for p in pts), y0=min(p[1] for p in pts), x1=max(p[0] for p in pts),
                y1=max(p[1] for p in pts), hauteur=float(fl.get("printable_height") or 250),
                tetes=len(fl.get("nozzle_diameter") or [1]))


# ----------------------------------------------------------------------------- accès
@app.exception_handler(RequestValidationError)
async def _bad_request(request: Request, exc: RequestValidationError):
    champs = ", ".join(str(e.get("loc", ["?"])[-1]) for e in exc.errors())
    return JSONResponse({"detail": f"Demande incomplète ou mal formée ({champs})."}, status_code=400)

_auth_cache: dict[str, float] = {}


def creds(request: Request) -> dict:
    """Identité de la personne, transmise telle quelle à Vigie : cookie de session ou clé API."""
    h = {"cookie": request.headers.get("cookie", "")}
    if request.headers.get("x-api-key"):
        h["x-api-key"] = request.headers["x-api-key"]
    return h


async def vigie_get(path: str, who: dict):
    async with httpx.AsyncClient(timeout=10) as c:
        r = await c.get(VIGIE + path, headers={**who, "accept": "application/json"})
    r.raise_for_status()
    return r.json()


@app.middleware("http")
async def guard(request: Request, call_next):
    origin = request.headers.get("origin")
    if request.method == "OPTIONS":
        resp = Response(status_code=204)
    else:
        who = creds(request)
        cookie = json.dumps(who, sort_keys=True)
        ok = _auth_cache.get(cookie, 0) > time.time()
        if not ok:
            try:
                s = await vigie_get("/api/printers", who)
                ok = isinstance(s.get("printers"), list)
            except Exception:
                ok = False
            if ok:
                if len(_auth_cache) > 500:
                    _auth_cache.clear()
                _auth_cache[cookie] = time.time() + 60
        if not ok:
            resp = JSONResponse({"detail": "Connecte-toi à Vigie."}, status_code=401)
        else:
            try:
                resp = await call_next(request)
            except Exception as e:  # noqa
                traceback.print_exc()
                resp = JSONResponse({"detail": f"Erreur du trancheur : {e}"}, status_code=500)
    # seulement la page de Vigie (même machine) : pas un site quelconque ouvert par une personne connectée
    if origin and urlparse(origin).hostname == request.url.hostname:
        resp.headers["Access-Control-Expose-Headers"] = "Content-Length"
        resp.headers["Access-Control-Allow-Origin"] = origin
        resp.headers["Access-Control-Allow-Credentials"] = "true"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type, X-Api-Key"
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        resp.headers["Vary"] = "Origin"
    return resp


def _clean_old():
    lim = time.time() - KEEP_S
    for root in (MODELS, JOBS):
        for d in root.iterdir():
            try:
                if d.stat().st_mtime < lim:
                    shutil.rmtree(d, ignore_errors=True)
                    STATE.pop(d.name, None)
            except OSError:
                pass


# ----------------------------------------------------------------------------- routes
@app.get("/trancheur")
async def infos(request: Request):
    try:
        pr = (await vigie_get("/api/printers", creds(request))).get("printers", [])
    except Exception:
        pr = []
    out = []
    for p in pr:
        m = machine_for(p)
        if not m:
            continue
        bed = bed_of(m[0])
        tetes = _places(p, m[1], bed, m[0])
        bed.pop("tetes")
        out.append(dict(id=p["id"], nom=p["name"], machine=m[0], famille=m[1], tetes=tetes, plateau=bed,
                        en_ligne=bool(p.get("online")), etat=p.get("status"),
                        chargees=[dict(tete=i + 1, type=s.get("type") or "", couleur=s.get("color"), nom=s.get("name") or "",
                                       emplacement=s.get("label") or "")
                                  for i, s in enumerate(x for x in p.get("slots") or [] if not x.get("empty") and x.get("color"))]))
    return dict(dispo=True, version_orca="2.4.2", imprimantes=out, matieres=MATIERES, hauteurs=HAUTEURS,
                resistances=[dict(cle=k, label=v[0], detail=v[1]) for k, v in RESISTANCES.items()])


def _model_dir(mid: str) -> Path:
    if not re.fullmatch(r"m_[0-9a-f]{12}", mid or ""):
        raise HTTPException(404, "Modèle introuvable.")
    d = MODELS / mid
    if not d.exists():
        raise HTTPException(404, "Modèle introuvable (supprimé après 3 jours ?).")
    return d


def _three_mf_colours(path: Path) -> list[str]:
    try:
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
            if "Metadata/project_settings.config" in names:
                d = json.loads(z.read("Metadata/project_settings.config"))
                cols = d.get("filament_colour") or []
                used = _three_mf_used_extruders(z)
                if used and cols:
                    return [cols[i - 1] if i - 1 < len(cols) else "#F2F2F2" for i in range(1, max(used) + 1)]
                return cols[:1] or ["#F2F2F2"]
            used = _three_mf_used_extruders(z)
            return ["#F2F2F2"] * (max(used) if used else 1)
    except (zipfile.BadZipFile, ValueError, KeyError):
        raise HTTPException(400, "Ce .3mf est illisible.")


def _three_mf_used_extruders(z: zipfile.ZipFile) -> set[int]:
    used = set()
    for n in z.namelist():
        if n.endswith("model_settings.config"):
            used |= {int(v) for v in re.findall(r'key="extruder" value="(\d+)"', z.read(n).decode("utf-8", "ignore"))}
        elif n.endswith(".model"):
            txt = z.read(n).decode("utf-8", "ignore")
            # peinture couleur (mmu_segmentation / paint_color) : on ne sait pas lire les états, au moins 2 couleurs
            if "paint_color" in txt or "mmu_segmentation" in txt:
                used.add(2)
    return {u for u in used if u > 0}


def _clean_3mf(src: Path) -> Path:
    """Projet 3MF (Bambu Studio, Orca plus récent…) : les réglages du projet contiennent parfois des valeurs
    que le CLI 2.4.2 refuse (« raft_first_layer_expansion: -1 not in range »). Nos préréglages les remplacent
    au tranchage ; on ramène seulement ces valeurs dans les limites pour que le fichier s'ouvre.
    (Retirer les réglages du projet fait planter le CLI.)"""
    dst = src.with_name("modele_net.3mf")
    fixes: dict[str, str] = {}
    for _ in range(6):
        with zipfile.ZipFile(src) as zi, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zo:
            for it in zi.infolist():
                n = it.filename
                if n.endswith((".gcode", ".gcode.md5")) or n == "Metadata/slice_info.config":
                    continue
                data = zi.read(n)
                if n == "Metadata/project_settings.config" and fixes:
                    d = json.loads(data)
                    for k, v in fixes.items():
                        d[k] = [v] * len(d[k]) if isinstance(d.get(k), list) else v
                    data = json.dumps(d, indent=4).encode()
                elif n.endswith("model_settings.config") and fixes:
                    for k, v in fixes.items():
                        data = re.sub(rb'(<metadata key="' + re.escape(k.encode()) + rb'" value=")[^"]*"', rb"\g<1>" + v.encode() + b'"', data)
                zo.writestr(it, data)
        r = ORCA._run([str(dst), "--info"], timeout=180)
        bad = re.findall(r"^(\w+): \S+ not in range \[([-\d.e+]+),", (r.stdout or "") + (r.stderr or ""), re.M)
        if not bad:
            break
        for k, lo in bad:
            fixes[k] = ("%g" % float(lo))
    src.unlink()
    return dst


def _remap_3mf(src: Path, remap: list[int], dst: Path) -> Path:
    """Réaffecte les couleurs d'un projet 3MF (extrudeur de chaque objet / pièce) : couleur i -> filament remap[i-1].
    Écrit dans le dossier de la tranche (deux demandes sur le même modèle ne se marchent pas dessus)."""
    with zipfile.ZipFile(src) as zi, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zo:
        for it in zi.infolist():
            data = zi.read(it.filename)
            if it.filename.endswith(".model") and (b"paint_color" in data or b"mmu_segmentation" in data):
                raise HTTPException(400, "Ce fichier est peint couleur par couleur : il faut une tête par couleur "
                                         "(le regroupement de couleurs ne marche que pour des pièces d'une seule couleur).")
            if it.filename.endswith("model_settings.config"):
                data = re.sub(rb'(key="extruder" value=")(\d+)"',
                              lambda m: m.group(1) + str(remap[int(m.group(2)) - 1] if 0 < int(m.group(2)) <= len(remap)
                                                         else 1).encode() + b'"', data)
            zo.writestr(it, data)
    return dst


def _step_to_stl(src: Path) -> Path:
    """STEP → STL (le CLI 2.4.2 ne lit pas le STEP) avec OpenCascade (cascadio), maillage fin (0,01 mm)."""
    import cascadio
    import trimesh
    glb = src.with_suffix(".glb")
    cascadio.step_to_glb(str(src), str(glb), 0.01, 0.5)
    m = trimesh.load(str(glb), force="mesh") if glb.exists() else None
    if m is None or not len(getattr(m, "faces", [])):
        raise HTTPException(400, "Ce STEP ne contient aucun solide à imprimer.")
    m.apply_scale(1000.0)          # le glTF est en mètres
    out = src.with_name("modele.stl")
    m.export(str(out))
    glb.unlink(missing_ok=True)
    return out


def _model_info(path: Path) -> dict:
    """« --info » donne un bloc par objet : on additionne volumes et objets, et on prend la plus grande taille."""
    r = ORCA._run([str(path), "--info"], timeout=300)
    blocs, cur = [], None
    for line in (r.stdout or "").splitlines():
        if re.match(r"^\[.*\]\s*$", line):
            cur = {}
            blocs.append(cur)
            continue
        m = re.match(r"^(\w+) = (.+)$", line)
        if m and cur is not None:
            try:
                cur[m.group(1)] = float(m.group(2))
            except ValueError:
                cur[m.group(1)] = m.group(2).strip()
    blocs = [b for b in blocs if "size_x" in b]
    if not blocs:
        return {}
    return dict(size_x=max(b["size_x"] for b in blocs), size_y=max(b["size_y"] for b in blocs),
                size_z=max(b["size_z"] for b in blocs), volume=sum(float(b.get("volume", 0) or 0) for b in blocs),
                number_of_parts=len(blocs), manifold="yes" if all(b.get("manifold") == "yes" for b in blocs) else "no")


@app.post("/trancheur/modeles")
async def upload(file: UploadFile = File(...)):
    _clean_old()
    ext = Path(file.filename or "").suffix.lower()
    if ext not in FORMATS:
        raise HTTPException(400, "Formats acceptés : STL, 3MF, STEP et OBJ.")
    mid = "m_" + secrets.token_hex(6)
    d = MODELS / mid
    d.mkdir()
    nom = re.sub(r"\s+", " ", Path(file.filename).stem).strip()[:80] or "modele"
    dst = d / ("modele" + (".step" if FORMATS[ext] == "step" else ext))
    with open(dst, "wb") as out:
        await asyncio.to_thread(shutil.copyfileobj, file.file, out, 1 << 20)
    if dst.stat().st_size > 300 * 1024 * 1024:
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, "Fichier trop gros (300 Mo au plus).")
    couleurs = ["#F2F2F2"]
    try:
        if FORMATS[ext] == "3mf":
            couleurs = _three_mf_colours(dst)
            dst = await asyncio.to_thread(_clean_3mf, dst)
        elif FORMATS[ext] == "step":
            dst = await asyncio.to_thread(_step_to_stl, dst)
    except HTTPException:
        shutil.rmtree(d, ignore_errors=True)
        raise
    except Exception as e:  # noqa
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, f"Fichier illisible : {e}")
    try:
        i = await asyncio.to_thread(_model_info, dst)
    except Exception:  # noqa
        i = {}
    if "size_x" not in i:
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, "Le trancheur n'arrive pas à lire ce fichier 3D (fichier abîmé ou format non pris en charge).")
    meta = dict(id=mid, nom=nom, format=FORMATS[ext], fichier=dst.name,
                dimensions=dict(x=round(i.get("size_x", 0), 1), y=round(i.get("size_y", 0), 1), z=round(i.get("size_z", 0), 1)),
                objets=int(i.get("number_of_parts", 1) or 1), couleurs_fichier=len(couleurs), couleurs_origine=couleurs,
                volume_cm3=round(float(i.get("volume", 0) or 0) / 1000, 1), manifold=i.get("manifold") == "yes")
    (d / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    return meta


@app.get("/trancheur/modeles/{mid}/stl")
async def model_stl(mid: str):
    d = _model_dir(mid)
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    src = d / meta["fichier"]
    if src.suffix == ".stl":
        return FileResponse(src, media_type="model/stl", filename=meta["nom"] + ".stl")
    out = d / "apercu.stl"
    if not out.exists():
        def conv():
            r = ORCA._run([str(src), "--export-stl", "--outputdir", str(d)], timeout=300, cwd=str(d))
            made = [p for p in d.rglob("*.stl") if p.name not in ("apercu.stl", "modele.stl")]
            if not made:
                raise oc.OrcaError("Aperçu 3D impossible pour ce fichier.")
            import trimesh
            mesh = trimesh.util.concatenate([trimesh.load(str(x), force="mesh") for x in made])
            mesh.export(str(out))
            for x in made:
                x.unlink(missing_ok=True)
        try:
            await asyncio.to_thread(conv)
        except oc.OrcaError as e:
            raise HTTPException(500, str(e))
    return FileResponse(out, media_type="model/stl", filename=meta["nom"] + ".stl")


def _bool(v) -> bool:
    return str(v).strip().lower() in ("1", "true", "oui", "yes", "on") if isinstance(v, str) else bool(v)


@app.post("/trancheur/tranches")
async def slice_start(request: Request, body: dict = Body(...)):
    d = _model_dir(str(body.get("modele_id", "")))
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    if sum(1 for x in STATE.values() if x.get("etat") == "en_cours") >= 5:
        raise HTTPException(429, "Le trancheur a déjà 5 demandes en attente : réessaie dans quelques minutes.")
    pr = (await vigie_get("/api/printers", creds(request))).get("printers", [])
    p = next((x for x in pr if str(x["id"]) == str(body.get("imprimante_id"))), None)
    if not p:
        raise HTTPException(400, "Imprimante inconnue.")
    m = machine_for(p)
    if not m:
        raise HTTPException(400, f"Pas de profil de tranchage pour « {p['name']} ».")
    machine, fam = m
    bed = bed_of(machine)
    try:
        hauteur = round(float(body.get("hauteur") or 0.2), 2)
        quantite = int(body.get("quantite") or 1)
    except (TypeError, ValueError):
        raise HTTPException(400, "Hauteur de couche ou quantité illisible.")
    buse = buse_of(machine)
    hmin, hmax = (0.04 if buse <= 0.2 else 0.08), max(0.32, round(buse * 0.75, 2))
    if not hmin <= hauteur <= hmax:
        fr = lambda x, n: f"{x:.{n}f}".replace(".", ",")
        raise HTTPException(400, f"Hauteur de couche entre {fr(hmin, 2)} et {fr(hmax, 2)} mm avec une buse de {fr(buse, 1)}.")
    if not 1 <= quantite <= 50:
        raise HTTPException(400, "Quantité entre 1 et 50.")
    resistance = body.get("resistance") or "standard"
    if resistance not in RESISTANCES:
        raise HTTPException(400, f"Niveau de résistance inconnu : {resistance}.")
    if not isinstance(body.get("filaments") or [], list):
        raise HTTPException(400, "« filaments » doit être une liste.")
    dims = meta.get("dimensions") or {}
    larg, prof = bed["x1"] - bed["x0"], bed["y1"] - bed["y0"]
    cote = sorted([dims.get("x", 0), dims.get("y", 0), dims.get("z", 0)])
    if cote[0] > bed["hauteur"] or cote[1] > max(larg, prof) or cote[2] > (larg ** 2 + prof ** 2) ** 0.5:
        raise HTTPException(400, f"La pièce ({dims.get('x')} × {dims.get('y')} × {dims.get('z')} mm) ne tient pas sur "
                                 f"{p['name']} ({larg:.0f} × {prof:.0f} × {bed['hauteur']:.0f} mm), dans aucun sens.")
    process, over = process_for(machine, hauteur)
    over.update(RESISTANCES[resistance][2])
    supports = _bool(body.get("supports"))
    over.update(enable_support=1, support_type="tree(auto)") if supports else over.update(enable_support=0)
    # Une ligne par couleur du fichier ; « tete » = tête (U1, ZR) ou emplacement AMS (Bambu) visé.
    # Plusieurs couleurs du fichier sur la même tête = elles sont fusionnées. Les têtes choisies sont tassées
    # (T0, T1…) : Vigie réaffecte les têtes réelles au lancement, d'après les couleurs chargées.
    places = _places(p, fam, bed, machine)
    n_col = max(1, int(meta.get("couleurs_fichier") or 1))
    fils_req = [dict(f) for f in (body.get("filaments") or []) if isinstance(f, dict)][:n_col] or [{"matiere": "PLA"}]
    if len(fils_req) < n_col:
        fils_req += [dict(fils_req[-1]) for _ in range(n_col - len(fils_req))]
    for i, f in enumerate(fils_req):
        try:
            t = int(f.get("tete") or i + 1)
        except (TypeError, ValueError):
            raise HTTPException(400, "Numéro de tête illisible.")
        if not 1 <= t <= places:
            raise HTTPException(400, f"{p['name']} n'a que {places} tête(s) ou emplacement(s) : tête {t} impossible.")
        f["tete"] = t
    tetes = sorted({f["tete"] for f in fils_req})
    remap = [tetes.index(f["tete"]) + 1 for f in fils_req]          # couleur i du fichier -> filament n°
    par_tete = [next(f for f in fils_req if f["tete"] == t) for t in tetes]
    filaments = [filament_for(fam, f.get("matiere") or "PLA", machine) for f in par_tete]
    plaque, temp_lit, lit = plaque_for(p["id"], fam, filaments)
    over.update(lit)
    couleurs = [f.get("couleur") if re.fullmatch(r"#[0-9A-Fa-f]{6}", str(f.get("couleur") or "")) else None for f in par_tete]
    job = "t_" + secrets.token_hex(6)
    jd = JOBS / job
    jd.mkdir()
    model_path = d / meta["fichier"]
    if meta["format"] == "3mf" and remap != list(range(1, n_col + 1)):
        model_path = await asyncio.to_thread(_remap_3mf, model_path, remap, jd / "modele_regroupe.3mf")
    est_3mf = model_path.suffix == ".3mf"
    st = dict(job=job, etat="en_cours", etape="En attente du trancheur…", debut=time.time(), modele=meta["id"], nom=meta["nom"],
              imprimante=dict(id=p["id"], nom=p["name"], machine=machine), process=process, filaments_profils=filaments,
              plaque=dict(nom=plaque, libelle=PLAQUE_NOM.get(plaque, plaque), temperature_lit=temp_lit),
              reglages=dict(supports=supports, hauteur=hauteur, resistance=resistance,
                            # un projet 3MF est déjà posé par son auteur : l'orientation auto le dresse ou le casse
                            orienter=_bool(body.get("orienter", True)) and not est_3mf, quantite=1 if est_3mf else quantite),
              demande=fils_req, par_tete=par_tete, plateau={k: bed[k] for k in ("x0", "y0", "x1", "y1", "hauteur")},
              dimensions_fichier=dims)
    if est_3mf and quantite > 1:
        st["note"] = "Quantité ignorée pour un projet 3MF : duplique les pièces dans le fichier."
    if est_3mf and _bool(body.get("orienter", True)):
        st["note_orientation"] = "Projet 3MF : orientation de l'auteur gardée."
    STATE[job] = st
    _save(st)
    threading.Thread(target=_run_job, args=(st, model_path, machine, process, filaments, couleurs, over, plaque),
                     daemon=True).start()
    return {"job": job}


def _places(p: dict, fam: str, bed: dict, machine: str = "") -> int:
    if fam in ("X1C", "A1M", "BBL") or machine.startswith("Bambu Lab"):
        # AMS : autant d'emplacements que Vigie en voit (4 par AMS + bobine externe)
        return max(1, len(p.get("slots") or []))
    return bed["tetes"]


def _save(st: dict):
    (JOBS / st["job"] / "etat.json").write_text(json.dumps(st, ensure_ascii=False), encoding="utf-8")


def _one_slice(st, models, machine, process, filaments, couleurs, over, plaque, orient, label):
    return ORCA.slice(models, machine, process, filaments, overrides=over, arrange=True, orient=orient,
                      one_color_per_plate=False, label=label, colours=[c or "" for c in couleurs], timeout=1800,
                      plate_type=plaque)


def _run_job(st, model: Path, machine, process, filaments, couleurs, over, plaque):
    jd = JOBS / st["job"]
    try:
        with LOCK:
            ORCA.workdir = jd                      # les fichiers de travail vont dans le dossier de la tranche
            models = [str(model)] * st["reglages"]["quantite"]
            args = (st, models, machine, process, filaments, couleurs, over, plaque)
            if st["reglages"]["orienter"]:
                # L'orientation d'Orca réduit les surplombs mais dresse parfois une pièce plate (2 fois plus long) :
                # on tranche aussi tel quel et on garde le plus rapide.
                st["etape"] = "Orientation automatique et tranchage…"; _save(st)
                r1 = _one_slice(*args, True, "oriente")
                st["etape"] = "Comparaison avec la pièce telle quelle…"; _save(st)
                r0 = _one_slice(*args, False, "tel_quel")
                t1 = r1["total"]["temps_s"] if r1["ok"] else 1e12
                t0 = r0["total"]["temps_s"] if r0["ok"] else 1e12
                r, garde = (r1, "réorientée") if t1 <= t0 * 1.02 else (r0, "telle quelle")
                autre = r0 if r is r1 else r1
                h = lambda x: max((pl.get("hauteur_max_mm") or 0) for pl in x["plateaux"]) if x["ok"] and x["plateaux"] else None
                st["orientation"] = dict(choix=garde, hauteur_mm=h(r), temps_s=r["total"]["temps_s"] if r["ok"] else None,
                                         autre_hauteur_mm=h(autre), autre_temps_s=autre["total"]["temps_s"] if autre["ok"] else None)
                shutil.rmtree(autre["dossier"], ignore_errors=True)
            else:
                st["etape"] = "Agencement et tranchage…"; _save(st)
                r = _one_slice(*args, False, "tranche")
                st["orientation"] = dict(choix="telle quelle")
        if not r["ok"]:
            st.update(etat="erreur", message=_human(r["message"]), etape="")
            return
        work = Path(r["dossier"])
        shutil.move(r["projet_3mf"], jd / "tranche.gcode.3mf")
        plates, froid = [], False
        for pl in r["plateaux"]:
            g = jd / f"plateau_{pl['plateau']}.gcode"
            shutil.move(pl["gcode"], g)
            froid |= _lit_froid(g)
            fil = []
            for k, f in enumerate(pl.get("filaments") or []):
                i = int(f.get("id") or k + 1)
                dem = st["par_tete"][i - 1] if i - 1 < len(st["par_tete"]) else {}
                fil.append(dict(index=i, tete=dem.get("tete") or i, type=f.get("type"), couleur=f.get("couleur"),
                                matiere=dem.get("matiere"), grammes=f.get("grammes"), metres=f.get("metres")))
            plates.append(dict(index=pl["plateau"], temps_s=pl.get("temps_s") or pl.get("temps_total_s"),
                               masse_g=pl.get("masse_g"), couches=pl.get("couches"), hauteur_max_mm=pl.get("hauteur_max_mm"),
                               supports=pl.get("supports"), filaments=fil,
                               avertissements=sorted({AVERTISSEMENTS.get(w, w) for w in pl.get("avertissements") or []
                                                      if w not in AVERTISSEMENTS_MUETS})))
        shutil.rmtree(work, ignore_errors=True)
        if froid:
            st.update(etat="erreur", etape="", message="Le G-code produit ne chauffe pas le plateau : tranche refusée "
                      f"(plateau « {plaque} »). Choisis le plateau de cette imprimante dans les réglages du trancheur.")
            return
        st.update(etat="ok", etape="", message="Tranché.", plateaux=plates,
                  temps_s=sum(p["temps_s"] or 0 for p in plates), masse_g=round(sum(p["masse_g"] or 0 for p in plates), 1),
                  supports=any(p["supports"] for p in plates), duree_tranchage_s=round(time.time() - st["debut"], 1),
                  tour_de_purge=r.get("tour_de_purge"))
    except Exception as e:  # noqa
        traceback.print_exc()
        st.update(etat="erreur", message=_human(str(e)), etape="")
    finally:
        for x in jd.glob("jobs"):
            shutil.rmtree(x, ignore_errors=True)
        _save(st)


def _lit_froid(g: Path) -> bool:
    """Vrai si aucune consigne de chauffe du lit (M140/M190 S>0) dans le début du G-code."""
    try:
        with open(g, "r", encoding="utf-8", errors="ignore") as fh:
            for i, line in enumerate(fh):
                m = re.match(r"\s*M1(?:40|90)\b.*?S(\d+)", line)
                if m and int(m.group(1)) > 0:
                    return False
                if i > 6000:
                    break
    except OSError:
        return False
    return True


def _human(msg: str) -> str:
    lignes = [l for l in re.split(r" / | \| |\n", msg or "") if l.strip()
              and not re.search(r"orientation:|best:|costs?:|unprintability|ExtruderType|run found error", l)]
    detail = " / ".join(lignes)[:300]
    rules = [(r"not compatible with the plate type", "Cette matière ne va pas sur le plateau de cette imprimante."),
             (r"over the boundary|partly inside|outside of the plate|no object (is )?fully inside|printable size",
              "La pièce est trop grande pour le plateau de cette imprimante (ou dépasse en partie) : choisis une machine plus grande ou réduis-la."),
             (r"unprintable area", "La pièce ou la tour de purge dépasse du plateau : essaie une autre imprimante ou une pièce plus petite."),
             (r"Too small line width|layer height", "Hauteur de couche impossible avec cette buse."),
             (r"can not be parsed|Loading of a model file failed", "Le trancheur n'arrive pas à lire ce fichier 3D."),
             (r"Nothing to be sliced|\bempty\b", "Rien à trancher : la pièce est vide ou hors du plateau."),
             (r"\bsupports?\b(?!ed)", "Problème de supports : réessaie en changeant l'option Supports."),
             (r"TimeoutExpired|timed out", "Le tranchage a pris plus de 30 minutes : pièce trop complexe ?")]
    for rx, h in rules:
        if re.search(rx, msg or "", re.I):
            return f"{h} (détail : {detail})" if detail else h
    return detail or "Le tranchage a échoué."


def _job(job: str) -> dict:
    if not re.fullmatch(r"t_[0-9a-f]{12}", job or ""):
        raise HTTPException(404, "Tranche introuvable.")
    st = STATE.get(job)
    if not st:
        f = JOBS / job / "etat.json"
        if not f.exists():
            raise HTTPException(404, "Tranche introuvable (supprimée après 3 jours ?).")
        st = STATE[job] = json.loads(f.read_text(encoding="utf-8"))
        if st.get("etat") == "en_cours":            # service redémarré pendant la tranche
            st.update(etat="erreur", etape="", message="Tranchage interrompu (trancheur redémarré) : relance-le.")
    return st


@app.get("/trancheur/tranches/{job}")
async def slice_state(job: str):
    st = dict(_job(job))
    st["ecoule_s"] = round(time.time() - st["debut"], 1)
    return st


@app.get("/trancheur/tranches/{job}/gcode")
async def slice_gcode(job: str, plateau: int = 1):
    st = _job(job)
    g = JOBS / job / f"plateau_{int(plateau)}.gcode"
    if st.get("etat") != "ok" or not g.exists():
        raise HTTPException(404, "G-code pas disponible.")
    return FileResponse(g, media_type="text/plain; charset=utf-8", headers={"Cache-Control": "max-age=3600"})


@app.get("/trancheur/tranches/{job}/fichier")
async def slice_file(job: str):
    st = _job(job)
    f = JOBS / job / "tranche.gcode.3mf"
    if st.get("etat") != "ok" or not f.exists():
        raise HTTPException(404, "Fichier pas disponible.")
    return FileResponse(f, filename=_lib_name(st))


def _lib_name(st: dict) -> str:
    r = st["reglages"]
    mat = (st["demande"][0].get("matiere") or "PLA").replace(" ", "-")
    base = re.sub(r"[^\w.-]+", "-", st["nom"]).strip("-") or "piece"
    return f"{base}_{st['imprimante']['nom'].replace(' ', '-')}_{mat}_{r['hauteur']:.2f}mm.gcode.3mf"


@app.post("/trancheur/tranches/{job}/bibliotheque")
async def to_library(job: str, request: Request, body: dict = Body(default={})):
    """Bambu : le projet .gcode.3mf (tous les plateaux). Klipper/Moonraker (U1, ZR) : Vigie n'y envoie que du
    G-code, donc un fichier .gcode par plateau."""
    st = _job(job)
    if st.get("etat") != "ok":
        raise HTTPException(400, "Tranche pas prête.")
    if st.get("bibliotheque"):
        return {"file": st["bibliotheque"], "fichiers": st.get("bibliotheque_tous") or [st["bibliotheque"]], "deja": True}
    r = st["reglages"]
    tags = ",".join(["tranché par Vigie", f"{r['hauteur']:.2f} mm", RESISTANCES.get(r["resistance"], ("",))[0]]
                    + (["supports"] if r["supports"] else []))
    bambu = st["imprimante"]["machine"].startswith("Bambu Lab")
    base = _lib_name(st)
    if bambu:
        envois = [(JOBS / job / "tranche.gcode.3mf", base)]
    else:
        stem = base[: -len(".gcode.3mf")]
        pls = st.get("plateaux") or []
        envois = [(JOBS / job / f"plateau_{pl['index']}.gcode",
                   stem + (f"_plateau{pl['index']}" if len(pls) > 1 else "") + ".gcode") for pl in pls]
    rows = []
    async with httpx.AsyncClient(timeout=300) as c:
        for path, name in envois:
            if not path.exists():
                raise HTTPException(404, "Fichier tranché introuvable (supprimé ?).")
            with open(path, "rb") as fh:
                resp = await c.post(VIGIE + "/api/files", headers=creds(request),
                                    data={"folder": str(body.get("dossier") or ""), "tags": tags},
                                    files={"file": (name, fh, "application/octet-stream")})
            if resp.status_code >= 300:
                try:
                    det = resp.json().get("detail")
                except ValueError:
                    det = resp.text[:200]
                raise HTTPException(resp.status_code, f"Vigie a refusé le fichier : {det}")
            rows.append(resp.json().get("file"))
    st["bibliotheque"], st["bibliotheque_tous"] = rows[0], rows
    (JOBS / job / "etat.json").write_text(json.dumps(st, ensure_ascii=False), encoding="utf-8")
    return {"file": rows[0], "fichiers": rows}
