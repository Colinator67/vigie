"""Cœur du serveur MCP OrcaSlicer : profils (système + utilisateur, héritage résolu), tranchage
en ligne de commande, lecture des résultats (temps, matière, couches, avertissements).
Fonctionne sous Windows (orca-slicer.exe) et Linux (AppImage extraite)."""
from __future__ import annotations

import datetime as _dt
import glob
import json
import os
import platform
import re
import shutil
import subprocess
import zipfile
from pathlib import Path
from typing import Any

__version__ = "1.1.3"

IS_WIN = platform.system() == "Windows"
KINDS = ("machine", "process", "filament")


# ----------------------------------------------------------------------------- configuration
def _first_existing(paths):
    for p in paths:
        if p and Path(p).exists():
            return Path(p)
    return None


def find_exe() -> Path | None:
    env = os.environ.get("ORCA_EXE")
    if env:
        return Path(env)
    if IS_WIN:
        pf = [os.environ.get("ProgramFiles", r"C:\Program Files"), os.environ.get("ProgramFiles(x86)", "")]
        cands = []
        for p in pf:
            if p:
                cands += [Path(p) / "OrcaSlicer" / "orca-slicer-console.exe", Path(p) / "OrcaSlicer" / "orca-slicer.exe"]
        cands.append(Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "OrcaSlicer" / "orca-slicer.exe")
        return _first_existing(cands)
    w = shutil.which("orca-slicer") or shutil.which("OrcaSlicer")
    return _first_existing([w, "/opt/orca/squashfs-root/AppRun", "/opt/OrcaSlicer/AppRun",
                            str(Path.home() / "OrcaSlicer" / "squashfs-root" / "AppRun")])


def find_resources(exe: Path | None) -> Path | None:
    env = os.environ.get("ORCA_RESOURCES")
    if env:
        return Path(env)
    if exe is None:
        return None
    return _first_existing([exe.parent / "resources", exe.parent.parent / "resources",
                            exe.parent.parent / "share" / "OrcaSlicer" / "resources"])


def find_datadir() -> Path:
    env = os.environ.get("ORCA_DATADIR")
    if env:
        return Path(env)
    if IS_WIN:
        return Path(os.environ.get("APPDATA", str(Path.home()))) / "OrcaSlicer"
    return Path.home() / ".config" / "OrcaSlicer"


def find_workdir() -> Path:
    p = Path(os.environ.get("ORCA_WORKDIR", str(Path.home() / "OrcaMCP")))
    p.mkdir(parents=True, exist_ok=True)
    return p


class OrcaError(RuntimeError):
    pass


# ----------------------------------------------------------------------------- profils
class Profiles:
    """Index de tous les préréglages : utilisateur > système à jour (datadir/system) > système installé."""

    def __init__(self, resources: Path | None, datadir: Path):
        self.resources, self.datadir = resources, datadir
        self.index: dict[str, dict] = {}
        self.reload()

    def _scan(self, root: Path, source: str):
        if not root or not root.exists():
            return
        for f in root.rglob("*.json"):
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(d, dict) or "name" not in d:
                continue
            kind = d.get("type")
            if kind not in KINDS:
                parts = {p.lower() for p in f.parts}
                kind = next((k for k in KINDS if k in parts), None)
            if kind not in KINDS:
                continue
            name = d["name"]
            vendor = None
            try:
                rel = f.relative_to(root).parts
                vendor = rel[0] if source != "user" else "utilisateur"
            except ValueError:
                pass
            meta = dict(name=name, kind=kind, path=str(f), source=source, vendor=vendor,
                        inherits=d.get("inherits") or "",
                        selectable=str(d.get("instantiation", "true")).lower() != "false",
                        compatible=d.get("compatible_printers") or [])
            self.homonyms.setdefault(name, []).append(meta)
            if name not in self.index:
                self.index[name] = meta

    def reload(self):
        self.index = {}
        self.homonyms: dict[str, list] = {}   # même nom chez plusieurs fabricants (fdm_filament_pla…)
        self._cache = {}
        self._scan(self.datadir / "user", "user")
        self._scan(self.datadir / "system", "system")
        if self.resources:
            self._scan(self.resources / "profiles", "system")

    def get(self, name: str) -> dict:
        if name not in self.index:
            close = [n for n in self.index if name.lower() in n.lower()][:8]
            raise OrcaError(f"Préréglage introuvable : « {name} ». Proches : {close}")
        return self.index[name]

    def flatten(self, name: str, _depth=0) -> dict:
        if _depth == 0 and name in self._cache:
            return json.loads(self._cache[name])
        d = self._flatten(name, _depth)
        if _depth == 0:
            self._cache[name] = json.dumps(d)
        return d

    def _resolve_parent(self, parent: str, child: dict) -> dict:
        """Orca résout « inherits » dans le dossier du même fabricant : fdm_filament_pla de BBL
        n'est pas celui de FlyingBear. Ordre : même fabricant et même type, bibliothèque
        OrcaFilamentLibrary, profils utilisateur, puis le premier trouvé."""
        cands = self.homonyms.get(parent)
        if not cands:
            return self.get(parent)
        same_kind = [c for c in cands if c["kind"] == child["kind"]] or cands
        for pick in (lambda c: c["vendor"] == child["vendor"],
                     lambda c: c["vendor"] == "OrcaFilamentLibrary",
                     lambda c: c["source"] == "user"):
            for c in same_kind:
                if pick(c):
                    return c
        return same_kind[0]

    def _flatten(self, name: str, _depth=0, meta: dict | None = None) -> dict:
        if _depth > 30:
            raise OrcaError("Héritage circulaire dans " + name)
        meta = meta or self.get(name)
        d = json.loads(Path(meta["path"]).read_text(encoding="utf-8"))
        parent = d.get("inherits")
        if parent:
            pmeta = self._resolve_parent(parent, meta)
            # un profil utilisateur hérite d'un profil système : on garde son fabricant d'origine
            base = self._flatten(parent, _depth + 1, pmeta)
            base.update(d)
            d = base
        return d

    def root_system(self, name: str) -> str:
        """premier ancêtre système (sert aux contrôles de compatibilité des préréglages utilisateur)"""
        meta = self.get(name)
        while meta["source"] == "user" and meta["inherits"]:
            meta = self.get(meta["inherits"])
        return meta["name"]

    def listing(self, kind: str, contains: str = "", printer: str = "", source: str = "", limit: int = 200):
        printer_root = self.root_system(printer) if printer else ""
        pvendor = self.get(printer_root)["vendor"] if printer else ""
        out = []
        for m in self.index.values():
            if m["kind"] != kind or not m["selectable"]:
                continue
            if contains and contains.lower() not in m["name"].lower():
                continue
            if source and m["source"] != source:
                continue
            if printer and kind != "machine":
                try:
                    fl = self.flatten(m["name"])
                except OrcaError:
                    continue
                comp = fl.get("compatible_printers") or []
                cond = (fl.get("compatible_printers_condition") or "").strip()
                if comp:
                    if printer not in comp and printer_root not in comp:
                        continue
                elif cond:
                    continue                      # condition non évaluable ici : on écarte
                elif m["vendor"] not in (pvendor, "OrcaFilamentLibrary", "Custom", "utilisateur"):
                    continue
            out.append(dict(name=m["name"], source=m["source"], vendor=m["vendor"]))
        out.sort(key=lambda x: (x["source"] != "user", x["name"]))
        return out[:limit]


# ----------------------------------------------------------------------------- valeurs
def _stl_bounds(path: str):
    """Boîte englobante d'un STL (binaire ou texte), sans dépendance."""
    import struct
    data = Path(path).read_bytes()
    lo, hi = [1e18] * 3, [-1e18] * 3
    n = struct.unpack_from("<I", data, 80)[0] if len(data) >= 84 else 0
    if len(data) == 84 + 50 * n:
        for i in range(n):
            off = 84 + 50 * i + 12
            for k in range(3):
                v = struct.unpack_from("<3f", data, off + 12 * k)
                lo = [min(a, b) for a, b in zip(lo, v)]; hi = [max(a, b) for a, b in zip(hi, v)]
    else:
        for line in data.decode("utf-8", "ignore").splitlines():
            t = line.split()
            if len(t) == 4 and t[0] == "vertex":
                v = [float(x) for x in t[1:]]
                lo = [min(a, b) for a, b in zip(lo, v)]; hi = [max(a, b) for a, b in zip(hi, v)]
    if lo[0] > hi[0]:
        raise OrcaError("STL illisible : " + path)
    return lo, hi


PALETTE = ["#F2F2F2", "#E34234", "#2E86DE", "#F5B700", "#2ECC71", "#8E44AD", "#222222", "#E67E22"]


def _fmt(v: Any) -> str:
    if isinstance(v, bool):
        return "1" if v else "0"
    return str(v)


def _apply(target: dict, key: str, value: Any):
    old = target.get(key)
    if isinstance(old, list):
        if isinstance(value, list):
            target[key] = [_fmt(x) for x in value]
        else:
            target[key] = [_fmt(value)] * max(1, len(old))
    else:
        target[key] = _fmt(value)


# ----------------------------------------------------------------------------- tranchage
def _hms(s: str) -> int:
    tot = 0
    for n, u in re.findall(r"(\d+)\s*([dhms])", s):
        tot += int(n) * {"d": 86400, "h": 3600, "m": 60, "s": 1}[u]
    return tot


def _gcode_header(path: Path) -> dict:
    out, head = {}, []
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for i, line in enumerate(fh):
                head.append(line)
                if i >= 400:
                    break
        with open(path, "rb") as fb:
            fb.seek(0, 2)
            size = fb.tell()
            fb.seek(max(0, size - 40000))
            tail = fb.read().decode("utf-8", "ignore")
    except OSError:
        return out
    txt = "".join(head) + "\n" + tail
    m = re.search(r"model printing time:\s*([^;\n]+);\s*total estimated time:\s*([^\n]+)", txt)
    if m:
        out["temps_modele_s"] = _hms(m.group(1)); out["temps_total_s"] = _hms(m.group(2))
    for key, rx in (("couches", r"total layer number:\s*(\d+)"), ("hauteur_max_mm", r"max_z_height:\s*([\d.]+)")):
        m = re.search(rx, txt)
        if m:
            out[key] = float(m.group(1)) if "." in m.group(1) else int(m.group(1))
    for key, rx in (("filament_mm", r"filament used \[mm\] = ([^\n]+)"), ("filament_g", r"filament used \[g\] = ([^\n]+)"),
                    ("filament_cm3", r"filament used \[cm3\] = ([^\n]+)")):
        m = re.search(rx, txt)
        if m:
            out[key] = [float(x) for x in m.group(1).split(",") if x.strip()]
    return out


def _slice_info(three_mf: Path) -> dict:
    plates = {}
    try:
        with zipfile.ZipFile(three_mf) as z:
            xml = z.read("Metadata/slice_info.config").decode("utf-8", "ignore")
    except Exception:
        return plates
    for pl in re.findall(r"<plate>(.*?)</plate>", xml, re.S):
        md = dict(re.findall(r'<metadata key="([^"]+)" value="([^"]*)"', pl))
        idx = int(md.get("index", "0"))
        fil = [dict(re.findall(r'(\w+)="([^"]*)"', f)) for f in re.findall(r"<filament ([^>]*)/>", pl)]
        warn = [dict(re.findall(r'(\w+)="([^"]*)"', w)).get("msg") for w in re.findall(r"<warning ([^>]*)/>", pl)]
        objs = [dict(re.findall(r'(\w+)="([^"]*)"', o)).get("name") for o in re.findall(r"<object ([^>]*)/>", pl)]
        plates[idx] = dict(temps_s=float(md.get("prediction", 0) or 0), masse_g=float(md.get("weight", 0) or 0),
                           supports=md.get("support_used") == "true", objets=objs,
                           filaments=[dict(id=f.get("id"), type=f.get("type"), couleur=f.get("color"),
                                           metres=float(f.get("used_m", 0) or 0), grammes=float(f.get("used_g", 0) or 0))
                                      for f in fil],
                           avertissements=[w for w in warn if w])
    return plates


class Orca:
    def __init__(self):
        self.exe = find_exe()
        self.resources = find_resources(self.exe)
        self.datadir = find_datadir()
        self.workdir = find_workdir()
        self.profiles = Profiles(self.resources, self.datadir)

    # -- informations
    def info(self) -> dict:
        ver = None
        if self.exe and self.exe.exists():
            try:
                r = self._run(["--help"], timeout=60)
                m = re.search(r"OrcaSlicer-([\d.]+)", r.stdout + r.stderr)
                ver = m.group(1) if m else None
            except Exception as e:  # noqa
                ver = f"? ({e})"
        cnt = {k: sum(1 for m in self.profiles.index.values() if m["kind"] == k) for k in KINDS}
        usr = {k: sum(1 for m in self.profiles.index.values() if m["kind"] == k and m["source"] == "user") for k in KINDS}
        return dict(serveur=__version__, executable=str(self.exe), version_orca=ver, ressources=str(self.resources),
                    dossier_donnees=str(self.datadir), dossier_travail=str(self.workdir),
                    profils=cnt, profils_utilisateur=usr)

    def _run(self, args: list[str], timeout=900, cwd=None) -> subprocess.CompletedProcess:
        if not self.exe or not Path(self.exe).exists():
            raise OrcaError("Exécutable OrcaSlicer introuvable : définir la variable ORCA_EXE.")
        env = dict(os.environ)
        env.setdefault("LC_ALL", "C")
        kw = {}
        if IS_WIN:
            kw["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
        return subprocess.run([str(self.exe)] + args, capture_output=True, text=True, timeout=timeout,
                              cwd=cwd, env=env, encoding="utf-8", errors="ignore", **kw)

    def model_info(self, models: list[str]) -> list[dict]:
        out = []
        for m in models:
            r = self._run([m, "--info"], timeout=120)
            d = dict(fichier=m)
            for k, v in re.findall(r"^(\w+) = (.+)$", r.stdout, re.M):
                try:
                    d[k] = float(v)
                except ValueError:
                    d[k] = v.strip()
            out.append(d)
        return out

    def full_settings(self, printer: str, process: str, filaments: list[str]) -> dict:
        job = self._job_dir("reglages")
        args = self._load_args(job, printer, process, filaments, {})[0]
        dst = job / "complet.json"
        self._run(args + ["--export-settings", str(dst)], timeout=120)
        if not dst.exists():
            raise OrcaError("Export des réglages impossible.")
        return json.loads(dst.read_text(encoding="utf-8"))

    def _job_dir(self, label: str) -> Path:
        stamp = _dt.datetime.now().strftime("%Y%m%d-%H%M%S-%f")[:-3]
        safe = re.sub(r"[^\w.-]+", "_", label)[:40] or "job"
        d = self.workdir / "jobs" / f"{stamp}_{safe}"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def _load_args(self, job: Path, printer: str, process: str, filaments: list[str], overrides: dict,
                   colours: list[str] | None = None):
        mach = self.profiles.flatten(printer)
        proc = self.profiles.flatten(process)
        fils = [self.profiles.flatten(f) for f in filaments]
        # Le CLI construit la liste des couleurs du projet à partir des filaments chargés : sans
        # « filament_colour » dans chaque fichier, il n'en compte qu'une et le tranchage multi-filament
        # échoue (« Grouping error … right nozzle » ou fichier de réglages jugé invalide).
        for i, f in enumerate(fils):
            c = (colours or [None] * len(fils))[i] if colours and i < len(colours) else None
            if not c:
                c = f.get("filament_colour") or f.get("default_filament_colour") or ""
                c = c[0] if isinstance(c, list) and c else c
            f["filament_colour"] = [c if isinstance(c, str) and c.startswith("#") else PALETTE[i % len(PALETTE)]]
        cli, placed = [], {}
        for k, v in (overrides or {}).items():
            hit = None
            for name, tgt in [("filament", f) for f in fils] + [("machine", mach), ("process", proc)]:
                if k in tgt:
                    _apply(tgt, k, v); hit = name
            if hit is None:
                cli += ["--" + k.replace("_", "-"), _fmt(v)]
                hit = "ligne de commande"
            placed[k] = hit
        for d in [mach, proc] + fils:
            d.pop("inherits", None)                   # héritage déjà résolu (le CLI ne le résout pas)
            d["from"] = "system" if str(d.get("from", "system")).lower() == "system" else "User"
        paths = []
        for i, (d, fn) in enumerate([(mach, "imprimante.json"), (proc, "process.json")]):
            p = job / fn; p.write_text(json.dumps(d, indent=1, ensure_ascii=False), encoding="utf-8"); paths.append(p)
        fpaths = []
        for i, d in enumerate(fils):
            p = job / f"filament_{i + 1}.json"; p.write_text(json.dumps(d, indent=1, ensure_ascii=False), encoding="utf-8")
            fpaths.append(p)
        args = ["--load-settings", ";".join(str(p) for p in paths)]
        if fpaths:
            args += ["--load-filaments", ";".join(str(p) for p in fpaths)]
        pts = [tuple(float(t) for t in str(p).split("x")) for p in mach.get("printable_area", ["0x0", "256x256"])]
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        exc = [tuple(float(t) for t in str(p).split("x")) for p in (mach.get("bed_exclude_area") or []) if "x" in str(p)]
        ctx = dict(bed=(min(xs), min(ys), max(xs), max(ys)),
                   exclude=(min(p[0] for p in exc), min(p[1] for p in exc), max(p[0] for p in exc), max(p[1] for p in exc))
                   if len(exc) >= 3 and max(p[0] for p in exc) > 0 else None,
                   tower=str(proc.get("enable_prime_tower", "0")) in ("1", "true") and len(fils) > 1,
                   tower_w=float(proc.get("prime_tower_width", 35) or 35),
                   tower_user=any(k in (overrides or {}) for k in ("wipe_tower_x", "wipe_tower_y")))
        return args, cli, placed, ctx

    def _tower_spots(self, ctx) -> list:
        """Positions candidates de la tour de purge. Le CLI 2.4.2 la colle au bord arrière du plateau
        (y ≈ 225 sur X1C) et la tour + sa bordure sortent alors du plateau : « G-code in unprintable
        area ». On la place nous-mêmes et on essaie un autre coin si elle gêne une pièce."""
        if not ctx["tower"] or ctx["tower_user"]:
            return [None]
        x0, y0, x1, y1 = ctx["bed"]
        w, m = ctx["tower_w"], 15.0
        back = y1 - 70.0
        return [(x1 - w - m, back), (x0 + m, back), (x1 - w - m, y0 + m), (x0 + m, y0 + m)]

    def slice(self, models: list[str], printer: str, process: str, filaments: list[str],
              overrides: dict | None = None, plate_type: str | None = None, arrange: bool = True,
              orient: bool = False, filament_per_object: list[int] | None = None,
              one_color_per_plate: bool = True, label: str = "tranchage", keep_gcode: bool = True,
              colours: list[str] | None = None, plates: list[dict] | None = None,
              timeout: int = 900) -> dict:
        """Tranche des fichiers (models) ou une liste de plateaux composés (plates, voir build_plates)."""
        if (not plates and one_color_per_plate and filament_per_object
                and len(set(filament_per_object)) > 1 and len(filament_per_object) == len(models)):
            # un plateau par couleur : le CLI ne sépare pas lui-même, on compose les plateaux
            plates = []
            for fid in sorted(set(filament_per_object)):
                plates.append(dict(nom=f"filament_{fid}", disposer=True,
                                   objets=[dict(fichier=m, filament=fid) for m, f in zip(models, filament_per_object) if f == fid]))
        job = self._job_dir(label)
        load, cli, placed, ctx = self._load_args(job, printer, process, filaments, overrides or {}, colours)
        if plates:
            lst = job / "plateaux.json"
            lst.write_text(json.dumps(self.build_plates(plates, ctx), indent=1, ensure_ascii=False), encoding="utf-8")
            inputs = ["--load-assemble-list", str(lst)]
            # le CLI refuse --arrange/--orient avec une liste d'assemblage (« Invalid parameters »)
            transform = []
        else:
            for m in models:
                if not Path(m).exists():
                    raise OrcaError("Fichier introuvable : " + m)
            inputs = [str(Path(m).resolve()) for m in models]
            transform = ["--arrange", "1" if arrange else "0", "--orient", "1" if orient else "0"]
            if filament_per_object:
                inputs += ["--load-filament-ids", ",".join(str(i) for i in filament_per_object)]
        args = inputs + load + cli
        if plate_type:
            args += ["--curr-bed-type", plate_type]
        if not one_color_per_plate or plates:
            args += ["--allow-multicolor-oneplate"]
        out3mf = re.sub(r"[^\w.-]+", "_", label) + ".gcode.3mf"
        tail = transform + ["--slice", "0", "--allow-newer-file", "--outputdir", str(job), "--export-3mf", out3mf]
        essais = []
        # avec une liste de plateaux, le CLI place lui-même la tour et dispose les objets autour :
        # imposer une position ensuite la ferait chevaucher les pièces
        spots = [None] if plates else self._tower_spots(ctx)
        for spot in spots:
            for g in glob.glob(str(job / "plate_*.gcode")) + glob.glob(str(job / "0*.log")) + [str(job / "result.json")]:
                if os.path.exists(g):
                    os.remove(g)
            extra = ["--wipe-tower-x", f"{spot[0]:.1f}", "--wipe-tower-y", f"{spot[1]:.1f}"] if spot else []
            r = self._run(args + extra + tail, timeout=timeout, cwd=str(job))
            (job / "orca_stdout.log").write_text((r.stdout or "") + "\n" + (r.stderr or ""), encoding="utf-8")
            res = {}
            rj = job / "result.json"
            if rj.exists():
                res = json.loads(rj.read_text(encoding="utf-8"))
            ok = res.get("return_code", r.returncode) == 0 and (job / out3mf).exists()
            msg = res.get("error_string") or ""
            err = [l for l in (r.stderr or "").splitlines() + (r.stdout or "").splitlines()
                   if l.strip() and "XDG" not in l and "Gtk" not in l]
            if not ok:
                # sous Windows, pas de result.json ni de sortie console : le détail est dans 00000.log
                for lg in sorted(job.glob("*.log")):
                    if lg.name != "orca_stdout.log":
                        err += [l for l in lg.read_text(encoding="utf-8", errors="replace").splitlines() if l.strip()][-3:]
            if not ok and err:
                msg = (msg + " | " if msg else "") + " / ".join(err[-4:])[-600:]
            essais.append(dict(tour=spot, ok=ok, message=msg))
            if ok or not spot or not re.search(r"unprintable area|conflict", msg, re.I):
                break
        plates_info = _slice_info(job / out3mf) if ok else {}
        rep = dict(ok=ok, message=msg or "OK", dossier=str(job),
                   projet_3mf=str(job / out3mf) if ok else None, reglages_modifies=placed, plateaux=[])
        if ctx["tower"]:
            rep["tour_de_purge"] = dict(position=essais[-1]["tour"], essais=len(essais))
        tot_t = tot_g = 0.0
        for g in sorted(glob.glob(str(job / "plate_*.gcode")), key=lambda p: int(re.search(r"plate_(\d+)", p).group(1))):
            idx = int(re.search(r"plate_(\d+)", g).group(1))
            h = _gcode_header(Path(g))
            info = plates_info.get(idx, {})
            pl = dict(plateau=idx, gcode=g if keep_gcode else None, **h, **{k: v for k, v in info.items()})
            rep["plateaux"].append(pl)
            tot_t += info.get("temps_s") or h.get("temps_total_s", 0)
            tot_g += info.get("masse_g") or sum(h.get("filament_g", []) or [0])
            if not keep_gcode:
                os.remove(g)
        rep["total"] = dict(temps_s=tot_t, temps=str(_dt.timedelta(seconds=int(tot_t))), masse_g=round(tot_g, 2),
                            plateaux=len(rep["plateaux"]))
        return rep

    @staticmethod
    def _pack(items: list[dict], ctx: dict, gap: float = 8.0, margin: float = 6.0) -> None:
        """Disposition en rangées (sans rotation) : remplit item["centre"]. items = [{"taille": (dx, dy)}]."""
        x0, y0, x1, y1 = ctx["bed"]
        ex = ctx.get("exclude")
        order = sorted(range(len(items)), key=lambda i: (-items[i]["taille"][1], -items[i]["taille"][0]))
        x, y, row_h = x0 + margin, y0 + margin, 0.0
        for i in order:
            dx, dy = items[i]["taille"]
            for _ in range(200):
                if x + dx > x1 - margin:                      # rangée pleine
                    x, y, row_h = x0 + margin, y + row_h + gap, 0.0
                if y + dy > y1 - margin:
                    raise OrcaError("Les pièces ne tiennent pas sur un seul plateau.")
                if ex and x < ex[2] + gap and y < ex[3] + gap and x + dx > ex[0] and y + dy > ex[1]:
                    x = ex[2] + gap                            # zone réservée (calibration)
                    continue
                break
            items[i]["centre"] = (x + dx / 2, y + dy / 2)
            x += dx + gap
            row_h = max(row_h, dy)

    @staticmethod
    def build_plates(plates: list[dict], ctx: dict) -> dict:
        """plates = [{"nom": "...", "disposer": true, "reglages": {clé: valeur du plateau},
        "objets": [{"fichier": "a.stl", "filament": 1, "nombre": 1, "groupe": "x", "reglages": {...}}]}].
        Les objets d'un même « groupe » sont fusionnés en un seul objet multi-pièces (positions relatives des
        fichiers conservées) : pièce multicolore. « reglages » d'un objet = réglages propres à cet objet
        (sparse_infill_density, wall_loops, enable_support…) ; « reglages » d'un plateau = réglages du plateau
        (print_sequence "by object", curr_bed_type…)."""
        x0, y0, x1, y1 = ctx["bed"]
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        out = []
        for i, p in enumerate(plates):
            groups, objs, gparams = {}, [], {}
            for o in p.get("objets", []):
                f = o.get("fichier") or o.get("path")
                if not f or not Path(f).exists():
                    raise OrcaError("Fichier introuvable : " + str(f))
                n = int(o.get("nombre", 1))
                g = o.get("groupe")
                prm = {k: _fmt(v) for k, v in (o.get("reglages") or {}).items()}
                if g is None:
                    idx = [len(groups) + 1 + k for k in range(n)]
                    groups.update({f"_seul_{len(groups) + k}": idx[k] for k in range(n)})
                else:
                    if g not in groups:
                        groups[g] = len(groups) + 1
                    idx = [groups[g]] * n
                    if prm:
                        gparams.setdefault(groups[g], {}).update(prm)
                        prm = {}
                ob = dict(path=str(Path(f).resolve()), count=n, filaments=[int(o.get("filament", 1))] * n,
                          assemble_index=idx, pos_x=[cx] * n, pos_y=[cy] * n, pos_z=[0.0] * n)
                if prm:
                    ob["print_params"] = prm
                objs.append(ob)
            arrange = bool(p.get("disposer", True))
            if p.get("disposition") == "rangees":
                # disposition calculée ici (l'auto-disposition du CLI échoue parfois sur un plateau chargé,
                # notamment avec des supports) : l'origine du STL est placée en pos_x/pos_y
                boxes = {}
                for ob in objs:
                    b = _stl_bounds(ob["path"])
                    for ai in ob["assemble_index"]:
                        bb = boxes.setdefault(ai, [list(b[0][:2]), list(b[1][:2])])
                        bb[0] = [min(bb[0][0], b[0][0]), min(bb[0][1], b[0][1])]
                        bb[1] = [max(bb[1][0], b[1][0]), max(bb[1][1], b[1][1])]
                keys = sorted(boxes)
                items = [dict(taille=(boxes[k][1][0] - boxes[k][0][0], boxes[k][1][1] - boxes[k][0][1])) for k in keys]
                Orca._pack(items, ctx, gap=float(p.get("ecart", 8.0)))
                pos = {k: (it["centre"][0] - (boxes[k][0][0] + boxes[k][1][0]) / 2,
                           it["centre"][1] - (boxes[k][0][1] + boxes[k][1][1]) / 2) for k, it in zip(keys, items)}
                for ob in objs:
                    ob["pos_x"] = [pos[a][0] for a in ob["assemble_index"]]
                    ob["pos_y"] = [pos[a][1] for a in ob["assemble_index"]]
                arrange = False
            pl = dict(plate_name=p.get("nom") or f"plateau_{i + 1}", need_arrange=arrange, objects=objs)
            if p.get("reglages"):
                pl["plate_params"] = {k: _fmt(v) for k, v in p["reglages"].items()}
            if gparams:
                pl["assembled_params"] = [dict(assemble_index=k, print_params=v) for k, v in gparams.items()]
            out.append(pl)
        return {"plates": out}

    def compare(self, models, printer, process, filaments, variants: list[dict], plate_type=None,
                arrange=True, filament_per_object=None) -> dict:
        rows = []
        for i, v in enumerate(variants):
            lab = v.get("label") or f"variante_{i + 1}"
            r = self.slice(models, printer, v.get("process") or process, v.get("filaments") or filaments,
                           overrides=v.get("overrides") or {}, plate_type=plate_type, arrange=arrange,
                           orient=bool(v.get("orient", False)), filament_per_object=filament_per_object,
                           label=lab, keep_gcode=False)
            rows.append(dict(variante=lab, ok=r["ok"], message=None if r["ok"] else r["message"],
                             temps=r["total"]["temps"], temps_s=r["total"]["temps_s"], masse_g=r["total"]["masse_g"],
                             plateaux=r["total"]["plateaux"],
                             supports=any(p.get("supports") for p in r["plateaux"]),
                             avertissements=sorted({w for p in r["plateaux"] for w in p.get("avertissements", [])}),
                             projet_3mf=r["projet_3mf"], reglages_modifies=r["reglages_modifies"]))
        base = next((x for x in rows if x["ok"]), None)
        for x in rows:
            if base and x["ok"]:
                x["ecart_temps_%"] = round(100 * (x["temps_s"] - base["temps_s"]) / max(base["temps_s"], 1), 1)
                x["ecart_masse_%"] = round(100 * (x["masse_g"] - base["masse_g"]) / max(base["masse_g"], 0.01), 1)
        return dict(reference=base["variante"] if base else None, variantes=rows)

    def save_user_preset(self, kind: str, name: str, base: str, overrides: dict, overwrite: bool = False) -> dict:
        if kind not in KINDS:
            raise OrcaError("kind doit être machine, process ou filament")
        meta = self.profiles.get(base)
        if meta["kind"] != kind:
            raise OrcaError(f"« {base} » est un préréglage {meta['kind']}, pas {kind}")
        users = sorted([p for p in (self.datadir / "user").glob("*") if p.is_dir()]) if (self.datadir / "user").exists() else []
        if not users:
            raise OrcaError("Aucun dossier utilisateur Orca trouvé (lance Orca une fois).")
        udir = next((u for u in users if u.name != "default"), users[0]) / kind
        udir.mkdir(parents=True, exist_ok=True)
        dst = udir / (re.sub(r'[<>:"/\\|?*]', "_", name) + ".json")
        if dst.exists() and not overwrite:
            raise OrcaError(f"Le préréglage existe déjà : {dst} (overwrite=true pour remplacer)")
        flat = self.profiles.flatten(base)
        d = {"from": "User", "inherits": base if meta["source"] == "system" else (meta["inherits"] or base),
             "name": name, "type": kind, "version": flat.get("version", "")}
        if meta["source"] == "user":
            d.update({k: v for k, v in json.loads(Path(meta["path"]).read_text(encoding="utf-8")).items()
                      if k not in ("name", "inherits", "from")})
        tmp = dict(flat)
        for k, v in overrides.items():
            _apply(tmp, k, v)
            d[k] = tmp[k]
        dst.write_text(json.dumps(d, indent=4, ensure_ascii=False), encoding="utf-8")
        self.profiles.reload()
        return dict(fichier=str(dst), nom=name, herite_de=d["inherits"],
                    note="Redémarre OrcaSlicer pour voir le préréglage dans la liste.")

    def open_in_gui(self, path: str) -> str:
        if not Path(path).exists():
            raise OrcaError("Fichier introuvable : " + path)
        kw = {"creationflags": 0x00000008} if IS_WIN else {"start_new_session": True}  # DETACHED_PROCESS
        subprocess.Popen([str(self.exe), str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **kw)
        return "OrcaSlicer ouvert avec " + path
