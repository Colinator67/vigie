"""Dossiers de la bibliothèque, réception depuis les trancheurs (API OctoPrint, dossier surveillé)."""
import asyncio
import logging
import shutil
import time
from pathlib import Path

from . import db, library, production

log = logging.getLogger("vigie")


# ================================================================ dossiers

def _clean(path: str) -> str:
    parts = [p.strip() for p in str(path or "").replace("\\", "/").split("/")]
    return "/".join(p for p in parts if p and p not in (".", ".."))[:200]


def list_folders() -> list[str]:
    """Tous les dossiers : ceux créés à la main (même vides) et ceux des fichiers, avec leurs parents."""
    names = set(db.get_setting("folders", []) or [])
    names |= {r["folder"] for r in db.q("SELECT DISTINCT folder FROM files WHERE folder != ''")}
    full = set()
    for n in names:
        n = _clean(n)
        parts = n.split("/")
        for i in range(1, len(parts) + 1):
            if parts[0]:
                full.add("/".join(parts[:i]))
    return sorted(full, key=str.lower)


def create_folder(path: str) -> str:
    path = _clean(path)
    if not path:
        raise ValueError("Nom de dossier vide.")
    stored = set(db.get_setting("folders", []) or [])
    stored.add(path)
    db.set_setting("folders", sorted(stored))
    return path


def rename_folder(src: str, dst: str) -> None:
    """Renomme ou déplace un dossier (et tout son contenu)."""
    src, dst = _clean(src), _clean(dst)
    if not src or not dst:
        raise ValueError("Nom de dossier vide.")
    if dst == src or dst.startswith(src + "/"):
        raise ValueError("Impossible de déplacer un dossier dans lui-même.")
    for row in db.q("SELECT id, folder FROM files WHERE folder = ? OR folder LIKE ?", (src, src + "/%")):
        db.ex("UPDATE files SET folder=? WHERE id=?", (dst + row["folder"][len(src):], row["id"]))
    stored = set(db.get_setting("folders", []) or [])
    moved = {dst + f[len(src):] if f == src or f.startswith(src + "/") else f for f in stored}
    moved.add(dst)
    db.set_setting("folders", sorted(moved))


def delete_folder(path: str) -> int:
    """Supprime le dossier ; son contenu remonte dans le dossier parent. Renvoie le nombre de fichiers déplacés."""
    path = _clean(path)
    parent = path.rsplit("/", 1)[0] if "/" in path else ""
    rows = db.q("SELECT id, folder FROM files WHERE folder = ? OR folder LIKE ?", (path, path + "/%"))
    for row in rows:
        rest = row["folder"][len(path):].lstrip("/")
        db.ex("UPDATE files SET folder=? WHERE id=?", ("/".join(x for x in (parent, rest) if x), row["id"]))
    stored = set(db.get_setting("folders", []) or [])
    kept = set()
    for f in stored:
        if f == path:
            continue
        if f.startswith(path + "/"):
            f = "/".join(x for x in (parent, f[len(path) + 1:]) if x)
        kept.add(f)
    db.set_setting("folders", sorted(kept))
    return len(rows)


# ================================================================ réception depuis un trancheur

def slicer_settings() -> dict:
    cfg = db.get_setting("slicer", None) or {}
    cfg.setdefault("folder", "Depuis le trancheur")
    cfg.setdefault("autoqueue", True)          # ajouter à la file dès réception
    cfg.setdefault("quantity", 1)
    cfg.setdefault("by_printer", True)         # un sous-dossier par imprimante
    cfg.setdefault("hold_multicolor", False)   # fichiers multicolores : ranger sans mettre en file
    return cfg


def printer_folder(f: dict) -> str:
    """Nom du sous-dossier : l'imprimante pour laquelle le fichier est tranché (ou son modèle si plusieurs)."""
    from .hub import hub
    plates = [p for p in f["meta"].get("plates", []) if p.get("sliced", True)]
    if not plates:
        return "Non tranchés"
    names = []
    for c in sorted(hub.connectors.values(), key=lambda c: c.row.get("sort_order") or 0):
        if c.row["kind"] == "demo":
            continue
        ok, _ = production.check_printer({"target_type": "auto", "target_value": ""}, f, plates[0], c.state, c.row)
        if ok:
            names.append(c.row["name"])
    if len(names) == 1:
        return names[0]
    model = (plates[0].get("printer_model") or f["meta"].get("printer_model") or "").strip()
    return model.replace("Bambu Lab ", "") or (" ou ".join(names[:2]) if names else "Autres")


async def receive(tmp: Path, filename: str, source: str, queue_it: bool | None = None,
                  folder: str | None = None) -> dict:
    """Range un fichier reçu dans la bibliothèque et l'ajoute éventuellement à la file (toutes ses plaques tranchées)."""
    cfg = slicer_settings()
    f = await asyncio.to_thread(library.add_file, tmp, filename,
                                folder if folder is not None else cfg["folder"])
    if cfg.get("by_printer"):
        base = f["folder"]
        f["folder"] = "/".join(x for x in (base, _clean(printer_folder(f))) if x)
        db.ex("UPDATE files SET folder=? WHERE id=?", (f["folder"], f["id"]))
    if f["folder"]:
        create_folder(f["folder"])
    added = []
    if cfg["autoqueue"] if queue_it is None else queue_it:
        for plate in f["meta"].get("plates", []):
            used = [x for x in plate.get("filaments", []) if x.get("grams") is None or x["grams"] > 0]
            if cfg.get("hold_multicolor") and len(used) > 1 and queue_it is None:
                continue            # tu choisiras toi-même les couleurs avant de le mettre en file
            if plate.get("sliced", True):
                added.append(production.add_to_queue(f["id"], plate["index"], int(cfg.get("quantity") or 1),
                                                     notes=f"Reçu de {source}"))
    log.info("Fichier reçu de %s : %s (%d travail(s) ajouté(s))", source, f["name"], len(added))
    from .hub import hub
    hub.broadcast({"type": "files"})
    hub.broadcast({"type": "received", "name": f["name"], "source": source, "queued": len(added)})
    return {"file": f, "queued": added}


def hotfolder() -> Path:
    d = db.DATA_DIR / "import"
    d.mkdir(parents=True, exist_ok=True)
    return d


async def watch_hotfolder():
    """Dossier surveillé : tout .3mf / .gcode déposé (partage réseau) est importé dès qu'il ne grossit plus."""
    seen: dict[Path, tuple[int, float]] = {}
    while True:
        await asyncio.sleep(4)
        try:
            folder = hotfolder()
            for p in list(folder.rglob("*")):
                if not p.is_file() or p.name.startswith((".", "~")) or not library.ext_of(p.name):
                    continue
                st = p.stat()
                prev = seen.get(p)
                seen[p] = (st.st_size, st.st_mtime)
                # Le fichier doit être stable entre deux passages et ne plus être modifié depuis 3 s.
                if prev != (st.st_size, st.st_mtime) or time.time() - st.st_mtime < 3 or st.st_size == 0:
                    continue
                sub = p.parent.relative_to(folder).as_posix()
                cfg = slicer_settings()
                target_folder = "/".join(x for x in (cfg["folder"], "" if sub == "." else sub) if x)
                tmp = library.files_dir() / f"in_{int(time.time() * 1000)}.part"
                shutil.move(str(p), tmp)
                seen.pop(p, None)
                try:
                    await receive(tmp, p.name, "dossier partagé", None, target_folder)
                except Exception as e:  # noqa: BLE001
                    log.warning("Import de %s impossible : %s", p.name, e)
                    tmp.unlink(missing_ok=True)
            for p in list(seen):
                if not p.exists():
                    seen.pop(p, None)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            log.exception("Dossier surveillé")
