"""Vigie — serveur web (API + interface)."""
import asyncio
import re
import json
import logging
import shutil
import tempfile
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import (Body, Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile, WebSocket,
                     WebSocketDisconnect)
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import auth, db, ingest, labels, library, notifications, production, stock, vprinter
from .cameras import BOUNDARY, go2rtc_register
from .connectors.base import CommandError, explain_error
from .discovery import discover
from .hub import hub

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("vigie")
STATIC = Path(__file__).parent / "static"
VERSION = "0.6.3"

PRINTER_FIELDS = ["name", "kind", "model", "host", "port", "serial", "access_code", "api_key", "camera_url",
                  "room", "tags", "enabled", "queue_enabled"]
SECRET_FIELDS = ["access_code", "api_key"]


async def _background():
    """Tâches de fond : alarme « hors ligne » et sauvegarde automatique nocturne."""
    last_backup_day = None
    tick = 0
    while True:
        await asyncio.sleep(30)
        tick += 1
        if tick % 2 == 1:   # go2rtc a pu redémarrer : on redéclare les flux (opération idempotente)
            for c in list(hub.connectors.values()):
                if c.go2rtc:
                    await go2rtc_register(*c.go2rtc)
        for c in list(hub.connectors.values()):
            if c.state["status"] == "offline":
                hub.on_state(c)
        lt = time.localtime()
        if lt.tm_hour == 3 and last_backup_day != lt.tm_yday:
            last_backup_day = lt.tm_yday
            try:
                path = await asyncio.to_thread(db.nightly_copy)
                log.info("Sauvegarde automatique : %s", path.name)
            except Exception as e:  # noqa: BLE001
                log.error("Sauvegarde automatique impossible : %s", e)


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.conn()
    await hub.start_all()
    production.scheduler.start()
    bg = asyncio.create_task(_background())
    hot = asyncio.create_task(ingest.watch_hotfolder())
    sdb = asyncio.create_task(stock.startup_sdb())
    try:
        await vprinter.manager.start()
    except Exception:  # noqa: BLE001
        log.exception("Imprimantes virtuelles")
    yield
    await vprinter.manager.stop()
    bg.cancel()
    hot.cancel()
    sdb.cancel()
    await production.scheduler.stop()
    await hub.stop_all()


app = FastAPI(title="Vigie", version=VERSION, lifespan=lifespan, docs_url="/api/docs", redoc_url=None)
app.mount("/static", StaticFiles(directory=STATIC), name="static")
User = Depends(auth.current_user)


@app.exception_handler(CommandError)
async def _command_error(_, exc: CommandError):
    return JSONResponse({"detail": str(exc)}, status_code=400)


@app.get("/")
async def index():
    # Le numéro de version dans les liens force le navigateur à recharger les scripts après une mise à jour.
    html = (STATIC / "index.html").read_text(encoding="utf-8").replace("{{v}}", VERSION)
    return Response(html, media_type="text/html", headers={"Cache-Control": "no-cache"})


@app.get("/manifest.webmanifest")
async def manifest():
    return FileResponse(STATIC / "manifest.webmanifest", media_type="application/manifest+json")


# ---------- session ----------

@app.get("/api/session")
async def session(request: Request):
    if auth.needs_setup():
        return {"setup": True}
    try:
        user = auth.current_user(request)
    except HTTPException:
        return {"setup": False, "user": None}
    return {"setup": False, "user": user, "version": VERSION}


@app.post("/api/setup")
async def setup(response: Response, body: dict = Body(...)):
    if not auth.needs_setup():
        raise HTTPException(403, "Le compte administrateur existe déjà.")
    uid = auth.create_user(body.get("username", ""), body.get("password", ""), "admin")
    _set_cookie(response, auth.create_session(uid))
    return {"ok": True}


@app.post("/api/login")
async def login(request: Request, response: Response, body: dict = Body(...)):
    ip = request.client.host if request.client else "?"
    auth.check_rate(ip)
    row = db.q1("SELECT * FROM users WHERE username=?", (body.get("username", "").strip(),))
    if not row or not auth.check_password(body.get("password", ""), row["pw_hash"]):
        auth.record_failure(ip)
        raise HTTPException(401, "Identifiant ou mot de passe incorrect.")
    _set_cookie(response, auth.create_session(row["id"]))
    return {"ok": True}


@app.post("/api/logout")
async def logout(request: Request, response: Response):
    token = request.cookies.get(auth.SESSION_COOKIE)
    if token:
        db.ex("DELETE FROM sessions WHERE token=?", (token,))
    response.delete_cookie(auth.SESSION_COOKIE)
    return {"ok": True}


def _set_cookie(response: Response, token: str):
    response.set_cookie(auth.SESSION_COOKIE, token, max_age=auth.SESSION_DAYS * 86400, httponly=True,
                        samesite="lax")


# ---------- imprimantes ----------

def _public_row(row: dict) -> dict:
    out = dict(row)
    for f in SECRET_FIELDS:
        out[f"has_{f}"] = bool(out.pop(f, ""))
    return out


@app.get("/api/printers")
async def list_printers(user=User):
    return {"printers": hub.snapshot(),
            "configs": [_public_row(r) for r in db.q("SELECT * FROM printers ORDER BY sort_order, id")]}


def _clean(body: dict, existing: dict | None = None) -> dict:
    data = {k: body[k] for k in PRINTER_FIELDS if k in body}
    if existing:
        for f in SECRET_FIELDS:   # champ secret laissé vide = on garde la valeur actuelle
            if f in data and not data[f]:
                data.pop(f)
    if "kind" in data and data["kind"] not in ("bambu", "moonraker", "demo"):
        raise HTTPException(400, "Type d'imprimante inconnu.")
    if "name" in data and not str(data["name"]).strip():
        raise HTTPException(400, "Le nom est obligatoire.")
    if data.get("port") in ("", None):
        data["port"] = None
    if "tags" in data and isinstance(data["tags"], list):
        data["tags"] = ",".join(data["tags"])
    return data


@app.post("/api/printers")
async def create_printer(body: dict = Body(...), user=User):
    data = _clean(body)
    if not data.get("name") or not data.get("kind"):
        raise HTTPException(400, "Nom et type requis.")
    order = (db.q1("SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM printers") or {}).get("n", 1)
    cols = list(data) + ["sort_order", "created"]
    vals = list(data.values()) + [order, time.time()]
    pid = db.ex(f"INSERT INTO printers({','.join(cols)}) VALUES({','.join('?' * len(cols))})", vals)
    row = db.q1("SELECT * FROM printers WHERE id=?", (pid,))
    if row["enabled"]:
        await hub.add(row)
    return {"id": pid}


@app.put("/api/printers/{pid}")
async def update_printer(pid: int, body: dict = Body(...), user=User):
    row = db.q1("SELECT * FROM printers WHERE id=?", (pid,))
    if not row:
        raise HTTPException(404, "Imprimante introuvable.")
    data = _clean(body, row)
    if data:
        sets = ",".join(f"{k}=?" for k in data)
        db.ex(f"UPDATE printers SET {sets} WHERE id=?", [*data.values(), pid])
    row = db.q1("SELECT * FROM printers WHERE id=?", (pid,))
    if row["enabled"]:
        await hub.add(row)
    else:
        await hub.remove(pid)
    return {"ok": True}


@app.delete("/api/printers/{pid}")
async def delete_printer(pid: int, user=User):
    await hub.remove(pid)
    hub._alarm_cache.pop(pid, None)
    db.ex("DELETE FROM printers WHERE id=?", (pid,))
    db.ex("UPDATE alarms SET active=0, cleared_ts=? WHERE printer_id=? AND active=1", (time.time(), pid))
    return {"ok": True}


@app.post("/api/printers/reorder")
async def reorder(body: dict = Body(...), user=User):
    for i, pid in enumerate(body.get("ids", [])):
        db.ex("UPDATE printers SET sort_order=? WHERE id=?", (i, int(pid)))
        c = hub.connectors.get(int(pid))
        if c:
            c.row["sort_order"] = i
    return {"ok": True}


def _connector(pid: int):
    c = hub.connectors.get(pid)
    if not c:
        raise HTTPException(404, "Imprimante introuvable ou désactivée.")
    return c


@app.post("/api/printers/{pid}/command")
async def command(pid: int, body: dict = Body(...), user=User):
    action = body.pop("action", "")
    await _connector(pid).command(action, **body)
    return {"ok": True}


@app.post("/api/command")
async def bulk_command(body: dict = Body(...), user=User):
    """Action groupée : {"action": "pause", "ids": [1, 2]}. Renvoie le résultat par imprimante."""
    action = body.get("action", "")
    if action not in ("pause", "resume", "stop", "light", "home"):
        raise HTTPException(400, "Action groupée non autorisée.")
    extra = {k: v for k, v in body.items() if k not in ("action", "ids")}
    results = {}
    for pid in body.get("ids", []):
        c = hub.connectors.get(int(pid))
        if not c:
            continue
        try:
            await c.command(action, **extra)
            results[pid] = "ok"
        except Exception as e:  # noqa: BLE001
            results[pid] = str(e)
    return {"results": results}


@app.get("/api/printers/{pid}/console")
async def console(pid: int, user=User):
    return {"entries": _connector(pid).console}


_snap_cache: dict[int, tuple[float, bytes]] = {}
_snap_locks: dict[int, asyncio.Lock] = {}


@app.get("/api/printers/{pid}/snapshot")
async def snapshot(pid: int, max_age: float = 1, user=User):
    """Instantané caméra, mis en cache quelques secondes : plusieurs écrans ouverts ne sollicitent
    l'imprimante qu'une fois, et les requêtes simultanées attendent la même image."""
    c = _connector(pid)
    lock = _snap_locks.setdefault(pid, asyncio.Lock())
    async with lock:
        cached = _snap_cache.get(pid)
        if cached and time.monotonic() - cached[0] < max_age:
            img = cached[1]
        else:
            img = await c.snapshot()
            if img:
                _snap_cache[pid] = (time.monotonic(), img)
    if not img:
        raise HTTPException(404, "Aucune image disponible.")
    return Response(img, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.get("/api/printers/{pid}/stream")
async def stream(pid: int, user=User):
    gen = _connector(pid).mjpeg()
    if gen is None:
        raise HTTPException(404, "Pas de flux MJPEG pour cette imprimante.")
    return StreamingResponse(gen, media_type=f"multipart/x-mixed-replace; boundary={BOUNDARY}",
                             headers={"Cache-Control": "no-store"})


@app.get("/api/printers/{pid}/thumbnail")
async def thumbnail(pid: int, user=User):
    res = await _connector(pid).thumbnail()
    if not res:
        raise HTTPException(404, "Pas de miniature.")
    return Response(res[0], media_type=res[1], headers={"Cache-Control": "max-age=60"})


@app.get("/api/printers/{pid}/jobs")
async def jobs(pid: int, limit: int = 30, user=User):
    return {"jobs": db.q("SELECT * FROM jobs WHERE printer_id=? ORDER BY started DESC LIMIT ?", (pid, limit))}


@app.post("/api/discover")
async def run_discovery(user=User):
    found = await discover()
    known = {(r["host"], r["kind"]) for r in db.q("SELECT host, kind FROM printers")}
    for f in found:
        f["known"] = (f["host"], f["kind"]) in known
    return {"found": found}


@app.post("/api/printers/{pid}/plate_clear")
async def plate_clear(pid: int, body: dict = Body(default={}), user=User):
    c = _connector(pid)
    if body.get("clear", True) and c.state["status"] in ("printing", "paused"):
        raise HTTPException(400, "L'imprimante est en train d'imprimer.")
    production.set_plate_clear(pid, bool(body.get("clear", True)))
    production.scheduler.kick()
    return {"ok": True}


@app.put("/api/printers/{pid}/slots")
async def manual_slots(pid: int, body: dict = Body(...), user=User):
    """Bobines déclarées à la main (imprimantes qui ne les annoncent pas)."""
    c = _connector(pid)
    out = []
    for m in (body.get("slots") or [])[:16]:
        m = m or {}
        color = str(m.get("color") or "").strip()
        if color and not re.fullmatch(r"#[0-9A-Fa-f]{6}", color):
            raise HTTPException(400, f"Couleur invalide : {color}")
        out.append({"type": str(m.get("type") or "").strip().upper()[:20], "color": color.upper()})
    db.ex("UPDATE printers SET manual_slots=? WHERE id=?", (json.dumps(out), pid))
    c.row["manual_slots"] = json.dumps(out)
    if hasattr(c, "_recompute") and getattr(c, "raw", None):
        c._recompute()
    production.scheduler.kick()
    return {"ok": True, "slots": out}


@app.put("/api/printers/{pid}/slot")
async def edit_slot(pid: int, body: dict = Body(...), user=User):
    """Modifie la matière / couleur d'un logement : dans Vigie seulement, ou écrite sur l'imprimante (Bambu)."""
    c = _connector(pid)
    key = str(body.get("key", ""))
    slot = next((sl for sl in c.state.get("slots") or [] if production.slot_key(c.row["kind"], sl) == key), None)
    if not slot:
        raise HTTPException(404, "Logement introuvable.")
    if body.get("reset"):
        production.set_override(c.row, slot, None)
    else:
        color = str(body.get("color") or "").strip().upper()
        if color and not re.fullmatch(r"#[0-9A-F]{6}", color):
            raise HTTPException(400, f"Couleur invalide : {color}")
        ftype = str(body.get("type") or "").strip().upper()[:20]
        if body.get("push"):
            if not hasattr(c, "set_filament"):
                raise HTTPException(400, "Cette imprimante ne permet pas encore d'écrire ses bobines depuis Vigie.")
            try:
                await c.set_filament(slot, ftype, color)
            except Exception as e:  # noqa: BLE001
                raise HTTPException(502, f"Écriture sur l'imprimante impossible : {explain_error(e)}") from e
            production.set_override(c.row, slot, None)
        else:
            production.set_override(c.row, slot, {"type": ftype, "color": color,
                                                   "name": str(body.get("name") or "").strip()[:60]})
    hub.on_state(c)
    production.scheduler.kick()
    return {"ok": True}


@app.post("/api/printers/{pid}/spool_macro")
async def install_spool_macro(pid: int, user=User):
    """Installe la macro VIGIE_SPOOL (bobines enregistrées sur l'imprimante elle-même)."""
    c = _connector(pid)
    if not hasattr(c, "install_spool_macro"):
        raise HTTPException(400, "Réservé aux imprimantes Klipper.")
    try:
        await c.install_spool_macro()
    except CommandError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, explain_error(e)) from e
    return {"ok": True}


@app.post("/api/printers/{pid}/spools")
async def write_spools(pid: int, body: dict = Body(...), user=User):
    """Écrit toutes les têtes d'un coup sur l'imprimante (macro VIGIE_SPOOL ou U1)."""
    c = _connector(pid)
    if not getattr(c, "set_filament", None):
        raise HTTPException(400, "Cette imprimante ne permet pas d'écrire ses bobines.")
    for i, m in enumerate((body.get("slots") or [])[:16]):
        color = str((m or {}).get("color") or "").upper()
        if color and not re.fullmatch(r"#[0-9A-F]{6}", color):
            raise HTTPException(400, f"Couleur invalide : {color}")
        try:
            await c.set_filament({"slot": i, "unit": 0}, str((m or {}).get("type") or ""), color)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(400, f"Tête {i + 1} : {explain_error(e)}") from e
    production.scheduler.kick()
    return {"ok": True}


@app.get("/api/colors")
async def get_colors(user=User):
    return {"colors": production.custom_colors()}


@app.put("/api/colors")
async def put_colors(body: dict = Body(...), user=User):
    out = []
    for c in (body.get("colors") or [])[:200]:
        hexv = str(c.get("hex") or "").upper()
        name = str(c.get("name") or "").strip()[:40]
        if name and re.fullmatch(r"#[0-9A-F]{6}", hexv):
            out.append({"name": name, "hex": hexv})
    db.set_setting("custom_colors", out)
    hub.broadcast({"type": "colors", "colors": out})
    return {"colors": out}


@app.post("/api/printers/{pid}/queue_enabled")
async def queue_enabled(pid: int, body: dict = Body(...), user=User):
    c = _connector(pid)
    v = 1 if body.get("enabled") else 0
    db.ex("UPDATE printers SET queue_enabled=? WHERE id=?", (v, pid))
    c.row["queue_enabled"] = v
    hub.on_state(c)
    hub.broadcast({"type": "queue"})
    production.scheduler.kick()
    return {"ok": True}


@app.get("/api/printers/{pid}/files")
async def printer_files(pid: int, user=User):
    c = _connector(pid)
    if not hasattr(c, "list_files"):
        raise HTTPException(400, "Cette imprimante ne permet pas de lister ses fichiers.")
    try:
        return {"files": await c.list_files()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"Liste impossible : {e}") from e


@app.post("/api/printers/{pid}/files/import")
async def import_printer_file(pid: int, body: dict = Body(...), user=User):
    c = _connector(pid)
    path = body.get("path", "")
    name = path.rsplit("/", 1)[-1]
    if not library.ext_of(name):
        raise HTTPException(400, "Seuls les .gcode et .3mf peuvent être importés.")
    tmp = Path(tempfile.mkstemp(dir=library.files_dir(), suffix=".part")[1])
    try:
        await c.download(path, tmp)
        row = await asyncio.to_thread(library.add_file, tmp, name, body.get("folder", ""))
    except Exception as e:  # noqa: BLE001
        tmp.unlink(missing_ok=True)
        raise HTTPException(400, f"Import impossible : {e}") from e
    return {"file": row}


# ---------- compatibilité OctoPrint (envoi direct depuis Orca, PrusaSlicer, SuperSlicer) ----------

@app.get("/api/version")
async def octo_version(user=User):
    return {"api": "0.1", "server": "1.10.0", "text": "OctoPrint 1.10.0 (Vigie)"}


@app.get("/api/server")
async def octo_server(user=User):
    return {"version": "1.10.0", "safemode": None}


@app.post("/api/files/local", status_code=201)
async def octo_upload(file: UploadFile = File(...), print_: str = Form("false", alias="print"),
                      select: str = Form("false"), path: str = Form(""), user=User):
    if not library.ext_of(file.filename or ""):
        raise HTTPException(400, "Formats acceptés : .gcode et .3mf")
    fd, tmpname = tempfile.mkstemp(dir=library.files_dir(), suffix=".part")
    with open(fd, "wb") as out:
        await asyncio.to_thread(shutil.copyfileobj, file.file, out, 1 << 20)
    want_print = print_.lower() == "true"
    cfg = ingest.slicer_settings()
    try:
        res = await ingest.receive(Path(tmpname), file.filename, "trancheur",
                                   queue_it=True if want_print else cfg["autoqueue"])
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    name = res["file"]["filename"]
    return {"done": True, "files": {"local": {"name": name, "origin": "local", "refs": {}}}}


@app.get("/api/slicer")
async def slicer_cfg(request: Request, user=User):
    host = request.headers.get("host", "").split(":")[0]
    return {**ingest.slicer_settings(), "host": host, "hotfolder": str(ingest.hotfolder())}


@app.put("/api/slicer")
async def slicer_cfg_put(body: dict = Body(...), user=User):
    cfg = ingest.slicer_settings()
    if "folder" in body:
        cfg["folder"] = ingest._clean(body["folder"])
    if "autoqueue" in body:
        cfg["autoqueue"] = bool(body["autoqueue"])
    if "quantity" in body:
        cfg["quantity"] = max(1, min(99, int(body["quantity"] or 1)))
    for key in ("by_printer", "hold_multicolor"):
        if key in body:
            cfg[key] = bool(body[key])
    db.set_setting("slicer", cfg)
    return cfg


# ---------- dossiers ----------

@app.get("/api/folders")
async def folders(user=User):
    counts = {r["folder"]: r["n"] for r in db.q(
        """SELECT folder, COUNT(*) AS n FROM files f WHERE f.version = (SELECT MAX(version) FROM files g
           WHERE g.root_id = f.root_id) GROUP BY folder""")}
    return {"folders": [{"path": p, "files": counts.get(p, 0)} for p in ingest.list_folders()],
            "root_files": counts.get("", 0)}


@app.post("/api/folders")
async def folder_create(body: dict = Body(...), user=User):
    try:
        path = ingest.create_folder(body.get("path", ""))
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    hub.broadcast({"type": "files"})
    return {"path": path}


@app.put("/api/folders")
async def folder_rename(body: dict = Body(...), user=User):
    try:
        ingest.rename_folder(body.get("from", ""), body.get("to", ""))
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    hub.broadcast({"type": "files"})
    return {"ok": True}


@app.delete("/api/folders")
async def folder_delete(path: str, user=User):
    moved = ingest.delete_folder(path)
    hub.broadcast({"type": "files"})
    return {"ok": True, "moved": moved}


# ---------- bibliothèque ----------

@app.get("/api/files")
async def files(user=User):
    return {"files": library.list_latest()}


@app.post("/api/files")
async def upload(file: UploadFile = File(...), folder: str = Form(""), tags: str = Form(""),
                 version_of: int | None = Form(None), user=User):
    if not library.ext_of(file.filename or ""):
        raise HTTPException(400, "Formats acceptés : .gcode et .3mf")
    fd, tmpname = tempfile.mkstemp(dir=library.files_dir(), suffix=".part")
    tmp = Path(tmpname)
    with open(fd, "wb") as out:
        await asyncio.to_thread(shutil.copyfileobj, file.file, out, 1 << 20)
    try:
        row = await asyncio.to_thread(library.add_file, tmp, file.filename, folder, tags, version_of)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    hub.broadcast({"type": "files"})
    return {"file": row}


@app.get("/api/files/{fid}")
async def file_detail(fid: int, user=User):
    f = library.get(fid)
    if not f:
        raise HTTPException(404, "Fichier introuvable.")
    versions = [library.public(r) for r in db.q("SELECT * FROM files WHERE root_id=? ORDER BY version DESC",
                                                (f["root_id"],))]
    compat = []
    for c in hub.connectors.values():
        rows = []
        for p in f["meta"].get("plates", []):
            ok, why = production.check_printer({"target_type": "auto", "target_value": ""}, f, p, c.state, c.row)
            fok, mapping, problems = production.match_filaments(p, production.pview(c),
                                                          db.get_setting("color_match", "approx"),
                                                          f["meta"].get("project_filaments", 0)) if ok else (False, None, [])
            rows.append({"plate": p["index"], "ok": ok, "why": why, "filament_ok": fok, "problems": problems,
                         "map": mapping if fok else None,
                         "mapping": production.describe_mapping(p, production.pview(c), mapping) if fok else []})
        compat.append({"printer_id": c.id, "name": c.row["name"], "plates": rows})
    runs = db.q("""SELECT r.*, p.name AS printer_name FROM runs r LEFT JOIN printers p ON p.id = r.printer_id
                   WHERE r.file_id IN (SELECT id FROM files WHERE root_id=?) ORDER BY r.started DESC LIMIT 20""",
                (f["root_id"],))
    costs = {p["index"]: stock.plate_cost(p) for p in f["meta"].get("plates", [])}
    return {"file": f, "versions": versions, "compat": compat, "runs": runs, "costs": costs}


@app.put("/api/files/{fid}")
async def file_update(fid: int, body: dict = Body(...), user=User):
    if not library.get(fid):
        raise HTTPException(404, "Fichier introuvable.")
    data = {k: body[k] for k in ("name", "folder", "tags", "notes") if k in body}
    if isinstance(data.get("tags"), list):
        data["tags"] = ",".join(data["tags"])
    if "folder" in data:
        data["folder"] = str(data["folder"]).strip("/ ")
    if data:
        db.ex(f"UPDATE files SET {','.join(f'{k}=?' for k in data)} WHERE id=?", [*data.values(), fid])
    hub.broadcast({"type": "files"})
    return {"file": library.get(fid)}


@app.delete("/api/files/{fid}")
async def file_delete(fid: int, user=User):
    if db.q1("SELECT id FROM queue WHERE file_id=? AND finished IS NULL", (fid,)):
        raise HTTPException(400, "Ce fichier est dans la file d'attente : retire-le de la file d'abord.")
    library.delete_file(fid)
    hub.broadcast({"type": "files"})
    return {"ok": True}


@app.get("/api/files/{fid}/download")
async def file_download(fid: int, user=User):
    f = library.get(fid)
    if not f:
        raise HTTPException(404, "Fichier introuvable.")
    return FileResponse(library.stored_path(f), filename=f["filename"])


@app.get("/api/files/{fid}/thumb/{plate}")
async def file_thumb(fid: int, plate: int, user=User):
    p = library.thumb_path(fid, plate)
    if not p.exists():
        raise HTTPException(404, "Pas de miniature.")
    return FileResponse(p, media_type="image/png", headers={"Cache-Control": "max-age=86400"})


# ---------- production ----------

@app.get("/api/queue")
async def queue(user=User):
    return production.queue_view()


@app.post("/api/queue")
async def queue_add(body: dict = Body(...), user=User):
    f = library.get(int(body.get("file_id", 0)))
    if not f:
        raise HTTPException(404, "Fichier introuvable.")
    plate = int(body.get("plate") or 1)
    if not library.plate_info(f, plate):
        raise HTTPException(400, "Plaque inexistante.")
    try:
        qid = production.add_to_queue(f["id"], plate, int(body.get("quantity") or 1), body.get("target_type", "auto"),
                                      str(body.get("target_value", "")), body.get("position", "bottom"),
                                      body.get("substitutions"), body.get("notes", ""))
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    return {"id": qid}


@app.put("/api/queue/{qid}")
async def queue_update(qid: int, body: dict = Body(...), user=User):
    row = db.q1("SELECT * FROM queue WHERE id=?", (qid,))
    if not row:
        raise HTTPException(404, "Élément introuvable.")
    data = {k: body[k] for k in ("quantity", "hold", "target_type", "target_value", "notes", "plate") if k in body}
    if "substitutions" in body:
        data["substitutions"] = json.dumps(production.sanitize_subs(body["substitutions"]))
    if data.get("target_type", "auto") not in ("auto", "printer", "group"):
        raise HTTPException(400, "Cible inconnue.")
    if "quantity" in data:
        data["quantity"] = max(row["done_count"], 1, int(data["quantity"]))
    if data:
        db.ex(f"UPDATE queue SET {','.join(f'{k}=?' for k in data)} WHERE id=?", [*data.values(), qid])
        db.ex("UPDATE queue SET finished=? WHERE id=? AND done_count >= quantity AND finished IS NULL",
              (time.time(), qid))
        db.ex("UPDATE queue SET finished=NULL WHERE id=? AND done_count < quantity", (qid,))
    hub.broadcast({"type": "queue"})
    production.scheduler.kick()
    if "substitutions" in data or "plate" in data or "target_type" in data:
        production.notify_if_loading_needed(qid)
    return {"ok": True}


@app.delete("/api/queue/{qid}")
async def queue_delete(qid: int, user=User):
    db.ex("DELETE FROM queue WHERE id=?", (qid,))
    hub.broadcast({"type": "queue"})
    return {"ok": True}


@app.post("/api/queue/reorder")
async def queue_reorder(body: dict = Body(...), user=User):
    for i, qid in enumerate(body.get("ids", [])):
        db.ex("UPDATE queue SET priority=? WHERE id=?", (i, int(qid)))
    hub.broadcast({"type": "queue"})
    return {"ok": True}


@app.delete("/api/queue")
async def queue_clear_done(user=User):
    db.ex("DELETE FROM queue WHERE finished IS NOT NULL")
    hub.broadcast({"type": "queue"})
    return {"ok": True}


@app.get("/api/queue/{qid}/targets")
async def queue_targets(qid: int, user=User):
    """Pour « Lancer sur… » : chaque imprimante, si elle peut prendre ce travail, et sinon pourquoi."""
    item = db.q1("SELECT * FROM queue WHERE id=?", (qid,))
    if not item:
        raise HTTPException(404, "Élément introuvable.")
    f = library.get(item["file_id"])
    plate = library.plate_info(f, item["plate"]) if f else None
    if not plate:
        raise HTTPException(400, "Fichier ou plaque introuvable.")
    out = []
    for c in sorted(hub.connectors.values(), key=lambda c: c.row.get("sort_order") or 0):
        ok, why = production.check_printer({**item, "target_type": "auto"}, f, plate, c.state, c.row)
        free = c.state["online"] and c.state["status"] in production.MANUAL_STATUSES \
            and not production.active_run_for(c.id)
        fok, mapping, problems = production.match_filaments(
            plate, production.pview(c), db.get_setting("color_match", "approx"),
            f["meta"].get("project_filaments", 0), production.item_subs(item)) if ok else (False, None, [])
        out.append({"id": c.id, "name": c.row["name"], "model": c.row.get("model") or "",
                    "compatible": ok, "why": why, "free": free,
                    "busy": "" if free else (c.state.get("detail") or c.state["status"]),
                    "plate_clear": bool(c.row.get("plate_clear")),
                    "filament_ok": fok, "problems": problems, "map": mapping if fok else None,
                    "mapping": production.describe_mapping(plate, production.pview(c), mapping) if fok else []})
    return {"printers": out}


@app.post("/api/queue/{qid}/start")
async def queue_start_now(qid: int, body: dict = Body(...), user=User):
    """Lancement manuel immédiat sur une imprimante choisie (le plateau doit être libre)."""
    item = db.q1("SELECT * FROM queue WHERE id=?", (qid,))
    c = _connector(int(body.get("printer_id", 0)))
    if not item:
        raise HTTPException(404, "Élément introuvable.")
    f = library.get(item["file_id"])
    plate = library.plate_info(f, item["plate"]) if f else None
    if not plate:
        raise HTTPException(400, "Fichier ou plaque introuvable.")
    if not (c.state["online"] and c.state["status"] in production.MANUAL_STATUSES):
        raise HTTPException(400, "L'imprimante n'est pas disponible.")
    if production.active_run_for(c.id):
        raise HTTPException(400, "Un envoi est déjà en cours sur cette imprimante.")
    ok, why = production.check_printer({**item, "target_type": "auto"}, f, plate, c.state, c.row)
    if not ok:
        raise HTTPException(400, f"Imprimante incompatible : {why}.")
    fok, mapping, problems = production.match_filaments(plate, production.pview(c),
                                                        "ignore" if body.get("force") else
                                                        db.get_setting("color_match", "approx"),
                                                        f["meta"].get("project_filaments", 0),
                                                        production.item_subs(item))
    if not fok:
        raise HTTPException(400, "Bobines : " + " ; ".join(problems))
    await production.scheduler.dispatch(item, c, mapping, f)
    hub.broadcast({"type": "queue"})
    return {"ok": True}


# ---------- stock de bobines ----------

def _stock_err(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/stock")
async def stock_list(used: bool = False, user=User):
    return {"spools": stock.list_spools(used), "locations": stock.locations(), "materials": stock.MATERIALS,
            "specials": stock.SPECIALS, "effects": stock.EFFECTS, "spooldb": stock.sdb_info(),
            "month": stock.month_stats(), "products": stock.products(), "dry_temps": stock.DRY_TEMPS,
            "settings": {"default_price_kg": db.get_setting("default_price_kg", 20),
                         "standard_spool_g": stock.standard_spool_g(),
                         "rfid_auto": db.get_setting("rfid_auto", True)}}


@app.put("/api/stock/settings")
async def stock_settings(body: dict = Body(...), user=User):
    if "default_price_kg" in body:
        db.set_setting("default_price_kg", max(0.0, float(body["default_price_kg"] or 0)))
    if "rfid_auto" in body:
        db.set_setting("rfid_auto", bool(body["rfid_auto"]))
    if "standard_spool_g" in body:
        db.set_setting("standard_spool_g", max(100.0, min(10000.0, float(body["standard_spool_g"] or 1000))))
    return {"ok": True}


@app.post("/api/stock/scan")
async def stock_scan(file: UploadFile = File(...), user=User):
    raw = await file.read()
    if len(raw) > 25 * 1024 * 1024:
        raise HTTPException(413, "Photo trop lourde (25 Mo max).")
    try:
        return await asyncio.to_thread(labels.scan, raw)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.post("/api/stock/{sid}/dry")
async def stock_dry(sid: int, body: dict = Body(default={}), user=User):
    if not stock.get(sid):
        raise HTTPException(404, "Bobine introuvable.")
    sp = stock.dry(sid, float(body.get("temp") or 0) or None, float(body.get("hours") or 0) or None)
    hub.broadcast({"type": "stock"})
    return {"spool": sp}


@app.get("/api/stock/{sid}/qr.svg")
async def stock_qr(sid: int, request: Request, user=User):
    base = str(request.base_url).rstrip("/")
    return Response(labels.qr_svg(labels.spool_url(base, sid), 40), media_type="image/svg+xml")


@app.get("/labels")
async def stock_labels(request: Request, ids: str = "", fmt: str = "50x30", user=User):
    wanted = [int(x) for x in re.findall(r"\d+", ids)]
    spools = [sp for sp in (stock.get(i) for i in wanted) if sp]
    if not spools:
        raise HTTPException(404, "Aucune bobine choisie.")
    from fastapi.responses import HTMLResponse
    return HTMLResponse(labels.labels_html(spools, str(request.base_url).rstrip("/"), fmt))


@app.get("/api/catalog")
async def catalog_list(user=User):
    return {"products": stock.products()}


@app.post("/api/catalog")
async def catalog_create(body: dict = Body(...), user=User):
    return {"product": _stock_err(stock.save_product, body)}


@app.put("/api/catalog/{pid}")
async def catalog_update(pid: int, body: dict = Body(...), user=User):
    if not stock.product(pid):
        raise HTTPException(404, "Référence introuvable.")
    return {"product": _stock_err(stock.save_product, body, pid)}


@app.delete("/api/catalog/{pid}")
async def catalog_delete(pid: int, user=User):
    stock.delete_product(pid)
    return {"ok": True}


@app.post("/api/stock")
async def stock_create(body: dict = Body(...), user=User):
    if body.get("save_product"):
        pr = _stock_err(stock.save_product, body, body.get("product_id") or None)
        body = {**body, "product_id": pr["id"]}
    ids = _stock_err(stock.create, body, int(body.get("count") or 1))
    hub.broadcast({"type": "stock"})
    return {"ids": ids, "spools": [stock.get(i) for i in ids]}


@app.get("/api/stock/{sid}")
async def stock_get(sid: int, user=User):
    sp = stock.get(sid)
    if not sp:
        raise HTTPException(404, "Bobine introuvable.")
    return {"spool": sp, "history": stock.history(sid)}


@app.put("/api/stock/{sid}")
async def stock_update(sid: int, body: dict = Body(...), user=User):
    if not stock.get(sid):
        raise HTTPException(404, "Bobine introuvable.")
    sp = _stock_err(stock.update, sid, body)
    hub.broadcast({"type": "stock"})
    return {"spool": sp}


@app.delete("/api/stock/{sid}")
async def stock_delete(sid: int, user=User):
    stock.delete(sid)
    hub.broadcast({"type": "stock"})
    return {"ok": True}


@app.post("/api/stock/{sid}/move")
async def stock_move(sid: int, body: dict = Body(...), user=User):
    sp = _stock_err(stock.move, sid, body)
    hub.broadcast({"type": "stock"})
    return {"spool": sp}


@app.post("/api/stock/{sid}/weigh")
async def stock_weigh(sid: int, body: dict = Body(...), user=User):
    try:
        gross = float(str(body.get("gross")).replace(",", "."))
    except ValueError as e:
        raise HTTPException(400, "Poids invalide.") from e
    sp = _stock_err(stock.weigh, sid, gross)
    hub.broadcast({"type": "stock"})
    return {"spool": sp}


@app.post("/api/stock/{sid}/adjust")
async def stock_adjust(sid: int, body: dict = Body(...), user=User):
    sp = _stock_err(stock.adjust, sid, float(body.get("remaining") or 0), str(body.get("note") or ""))
    hub.broadcast({"type": "stock"})
    return {"spool": sp}


@app.get("/api/storage")
async def storage_get(user=User):
    return stock.storage_cfg()


@app.put("/api/storage")
async def storage_put(body: dict = Body(...), user=User):
    cols, rows = int(body.get("cols") or 1), int(body.get("rows") or 1)
    if not (1 <= cols <= 52 and 1 <= rows <= 50):
        raise HTTPException(400, "Le rangement va de 1×1 à 52 colonnes × 50 lignes.")
    shelves = [{"name": str(sh.get("name") or f"Étagère {i + 1}").strip()[:40], "levels": max(1, min(20, int(sh.get("levels") or 1)))}
               for i, sh in enumerate(body.get("shelves") or [])][:20]
    db.set_setting("storage", {"cols": cols, "rows": rows, "shelves": shelves})
    hub.broadcast({"type": "stock"})
    return stock.storage_cfg()


@app.post("/api/spooldb/update")
async def spooldb_update(user=User):
    try:
        n = await stock.sdb_update()
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Téléchargement de SpoolmanDB impossible : {explain_error(e)}") from e
    return {"count": n, **stock.sdb_info()}


@app.get("/api/spooldb/search")
async def spooldb_search(q: str = "", user=User):
    return {"results": stock.sdb_search(q)}


@app.get("/api/spooldb/tare")
async def spooldb_tare(brand: str = "", net: float = 1000, user=User):
    return {"tare": stock.tare_for(brand, net)}


@app.post("/api/stock/import/file")
async def stock_import_file(file: UploadFile = File(...), user=User):
    raw = await file.read()
    items = stock.parse_amazon_csv(raw)
    if not items:
        raise HTTPException(400, "Aucun filament trouvé dans ce fichier. Il faut le fichier « Retail.OrderHistory » "
                                 "de l'export Amazon (voir l'aide).")
    return {"items": items}


@app.post("/api/stock/import/text")
async def stock_import_text(body: dict = Body(...), user=User):
    items = stock.parse_text(str(body.get("text") or ""))
    if not items:
        raise HTTPException(400, "Aucun filament reconnu : colle les titres des produits, un par ligne.")
    return {"items": items}


@app.post("/api/stock/import/commit")
async def stock_import_commit(body: dict = Body(...), user=User):
    created = 0
    loc = body.get("location") or {"kind": "reserve"}
    for sp in (body.get("spools") or [])[:300]:
        created += len(_stock_err(stock.create, {**sp, "location": loc}, 1))
    hub.broadcast({"type": "stock"})
    return {"created": created}


@app.get("/api/queue/{qid}/loadplan")
async def queue_loadplan(qid: int, user=User):
    item = db.q1("SELECT * FROM queue WHERE id=?", (qid,))
    if not item:
        raise HTTPException(404, "Élément introuvable.")
    return _stock_err(stock.load_plan, item)


@app.post("/api/load")
async def load_slot(body: dict = Body(...), user=User):
    try:
        return await stock.mark_loaded(int(body.get("printer_id") or 0), str(body.get("slot_key") or ""),
                                       str(body.get("type") or ""), str(body.get("color") or ""),
                                       int(body["spool_id"]) if body.get("spool_id") else None,
                                       bool(body.get("write", True)))
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"L'imprimante n'a pas accepté : {explain_error(e)}") from e


# ---------- imprimantes virtuelles Bambu (envoi depuis Orca / Bambu Studio) ----------

@app.get("/api/vprinters")
async def vprinters_list(user=User):
    bambu = [{"id": c.id, "name": c.row["name"], "model": c.row.get("model") or ""}
             for c in hub.connectors.values() if c.row.get("kind") == "bambu"]
    return {**await asyncio.to_thread(vprinter.manager.status),
            "models": {k: v[0] for k, v in vprinter.MODELS.items()}, "bambu_printers": bambu}


@app.post("/api/vprinters")
async def vprinters_create(body: dict = Body(...), user=User):
    try:
        vp = vprinter.save_config(body)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    await vprinter.manager.start()
    return {"vprinter": vp}


@app.put("/api/vprinters/{vid}")
async def vprinters_update(vid: int, body: dict = Body(...), user=User):
    try:
        vp = vprinter.save_config(body, vid)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    await vprinter.manager.start()
    return {"vprinter": vp}


@app.delete("/api/vprinters/{vid}")
async def vprinters_delete(vid: int, user=User):
    vprinter.delete_config(vid)
    await vprinter.manager.start()
    return {"ok": True}


@app.get("/api/vprinters/vigie-ca.crt")
async def vprinters_ca(user=User):
    pem = await asyncio.to_thread(vprinter.ca_pem)
    return Response(pem, media_type="application/x-pem-file",
                    headers={"Content-Disposition": 'attachment; filename="vigie-ca.crt"'})


@app.get("/api/plan")
async def get_plan(hours: int = 48, user=User):
    return production.plan(max(6, min(hours, 168)))


@app.get("/api/presence")
async def get_presence(user=User):
    return production.presence_cfg()


@app.put("/api/presence")
async def put_presence(body: dict = Body(...), user=User):
    cfg = {"enabled": bool(body.get("enabled")), "weekly": [], "exceptions": []}
    for w in body.get("weekly", []):
        days = sorted({int(d) for d in w.get("days", []) if 0 <= int(d) <= 6})
        if days and w.get("start") and w.get("end"):
            cfg["weekly"].append({"days": days, "start": w["start"], "end": w["end"]})
    now = time.time()
    for e in body.get("exceptions", []):
        if float(e.get("end", 0)) > now:
            cfg["exceptions"].append({"start": float(e["start"]), "end": float(e["end"]),
                                      "present": bool(e.get("present"))})
    db.set_setting("presence", cfg)
    hub.broadcast({"type": "queue"})
    return cfg


@app.put("/api/production/settings")
async def production_settings(body: dict = Body(...), user=User):
    if "auto_dispatch" in body:
        db.set_setting("auto_dispatch", bool(body["auto_dispatch"]))
    if body.get("color_match") in ("strict", "approx", "ignore"):
        db.set_setting("color_match", body["color_match"])
    hub.broadcast({"type": "queue"})
    production.scheduler.kick()
    return {"ok": True}


# ---------- alarmes ----------

@app.get("/api/alarms")
async def alarms(active: int | None = None, printer_id: int | None = None, limit: int = 200, user=User):
    sql = "SELECT a.*, p.name AS printer_name FROM alarms a LEFT JOIN printers p ON p.id = a.printer_id WHERE 1=1"
    args: list = []
    if active is not None:
        sql += " AND a.active=?"
        args.append(active)
    if printer_id is not None:
        sql += " AND a.printer_id=?"
        args.append(printer_id)
    sql += " ORDER BY a.active DESC, a.ts DESC LIMIT ?"
    args.append(min(limit, 1000))
    return {"alarms": db.q(sql, args)}


@app.post("/api/alarms/acknowledge")
async def acknowledge(body: dict = Body(default={}), user=User):
    ids = body.get("ids")
    if ids:
        for i in ids:
            db.ex("UPDATE alarms SET acknowledged=1 WHERE id=?", (int(i),))
    else:
        db.ex("UPDATE alarms SET acknowledged=1")
    return {"ok": True}


@app.delete("/api/alarms/history")
async def clear_history(user=User):
    db.ex("DELETE FROM alarms WHERE active=0")
    return {"ok": True}


# ---------- utilisateurs et clés API ----------

def _admin(user: dict):
    if user.get("role") not in ("admin", "api"):
        raise HTTPException(403, "Réservé aux administrateurs.")


@app.get("/api/users")
async def users(user=User):
    return {"users": db.q("SELECT id, username, role, created FROM users ORDER BY id")}


@app.post("/api/users")
async def add_user(body: dict = Body(...), user=User):
    _admin(user)
    uid = auth.create_user(body.get("username", ""), body.get("password", ""), "admin")
    return {"id": uid}


@app.delete("/api/users/{uid}")
async def del_user(uid: int, user=User):
    _admin(user)
    if uid == user.get("id"):
        raise HTTPException(400, "Tu ne peux pas supprimer ton propre compte.")
    if db.q1("SELECT COUNT(*) AS n FROM users")["n"] <= 1:
        raise HTTPException(400, "Il faut garder au moins un compte.")
    db.ex("DELETE FROM users WHERE id=?", (uid,))
    return {"ok": True}


@app.post("/api/me/password")
async def change_password(body: dict = Body(...), user=User):
    row = db.q1("SELECT * FROM users WHERE id=?", (user["id"],))
    if not row or not auth.check_password(body.get("current", ""), row["pw_hash"]):
        raise HTTPException(400, "Mot de passe actuel incorrect.")
    if len(body.get("new", "")) < 8:
        raise HTTPException(400, "Le nouveau mot de passe doit faire au moins 8 caractères.")
    db.ex("UPDATE users SET pw_hash=? WHERE id=?", (auth.hash_password(body["new"]), user["id"]))
    return {"ok": True}


@app.get("/api/keys")
async def keys(user=User):
    return {"keys": db.q("SELECT id, name, prefix, created, last_used FROM api_keys ORDER BY id")}


@app.post("/api/keys")
async def add_key(body: dict = Body(...), user=User):
    _admin(user)
    return {"key": auth.create_api_key(body.get("name", ""))}


@app.delete("/api/keys/{kid}")
async def del_key(kid: int, user=User):
    _admin(user)
    db.ex("DELETE FROM api_keys WHERE id=?", (kid,))
    return {"ok": True}


# ---------- sauvegarde ----------

@app.get("/api/backup")
async def backup(user=User):
    _admin(user)
    name = time.strftime("vigie-sauvegarde-%Y%m%d-%H%M.json")
    return JSONResponse(db.export_all(), headers={"Content-Disposition": f'attachment; filename="{name}"'})


@app.post("/api/restore")
async def restore(body: dict = Body(...), user=User):
    _admin(user)
    try:
        await asyncio.to_thread(db.nightly_copy)   # copie de sécurité avant d'écraser
        db.import_all(body)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    await hub.stop_all()
    hub._alarm_cache.clear()
    notifications.reset()
    await hub.start_all()
    return {"ok": True}


@app.get("/api/settings")
async def get_settings(user=User):
    out = {r["key"]: db.get_setting(r["key"]) for r in db.q("SELECT key FROM settings")}
    if notifications.SETTING_KEY in out:     # le jeton ntfy ne sort jamais par l'API
        out[notifications.SETTING_KEY] = notifications.public(notifications.normalize(out[notifications.SETTING_KEY]))
    return {"settings": out}


@app.put("/api/settings")
async def put_settings(body: dict = Body(...), user=User):
    for k, v in body.items():
        if k == notifications.SETTING_KEY:   # réglé par /api/notifications (jeton conservé, valeurs vérifiées)
            continue
        db.set_setting(k, v)
    return {"ok": True}


# ---------- notifications poussées (ntfy) ----------

@app.get("/api/notifications")
async def get_notifications(user=User):
    n = notifications.get()
    return {**notifications.public(notifications.normalize(db.get_setting(notifications.SETTING_KEY, {}))),
            "last_sent": n.last_sent, "last_error": n.last_error}


@app.put("/api/notifications")
async def put_notifications(body: dict = Body(...), user=User):
    _admin(user)
    old = notifications.normalize(db.get_setting(notifications.SETTING_KEY, {}))
    cfg = notifications.normalize({**old, **body, "events": {**old["events"], **(body.get("events") or {})}})
    if "token" not in body:          # jeton absent de la demande : on garde celui qui est enregistré
        cfg["token"] = old["token"]
    problem = notifications.check(cfg)
    if cfg["enabled"] and problem:
        raise HTTPException(400, problem)
    db.set_setting(notifications.SETTING_KEY, cfg)
    return notifications.public(cfg)


@app.post("/api/notifications/test")
async def test_notifications(user=User):
    _admin(user)
    try:
        note = await asyncio.to_thread(notifications.get().notify_test)
    except RuntimeError as e:
        raise HTTPException(400, str(e)) from e
    return {"ok": True, "title": note["title"]}


# ---------- temps réel ----------

@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    if not auth.ws_user(ws):
        await ws.close(code=4401)
        return
    await ws.accept()
    hub.clients.add(ws)
    try:
        await ws.send_json({"type": "hello", "printers": hub.snapshot()})
        while True:
            await ws.receive_text()   # pings du navigateur
    except WebSocketDisconnect:
        pass
    finally:
        hub.clients.discard(ws)
