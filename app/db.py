"""Base SQLite : schéma, accès simple et sauvegardes."""
import json
import os
import shutil
import sqlite3
import threading
import time
from pathlib import Path

DATA_DIR = Path(os.environ.get("VIGIE_DATA", "/data"))
DB_PATH = DATA_DIR / "vigie.db"
BACKUP_DIR = DATA_DIR / "backups"

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    pw_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created REAL NOT NULL,
    expires REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    key_hash TEXT UNIQUE NOT NULL,
    prefix TEXT NOT NULL,
    created REAL NOT NULL,
    last_used REAL
);
CREATE TABLE IF NOT EXISTS printers (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,             -- bambu | moonraker | demo
    model TEXT DEFAULT '',
    host TEXT DEFAULT '',
    port INTEGER,
    serial TEXT DEFAULT '',
    access_code TEXT DEFAULT '',
    api_key TEXT DEFAULT '',
    camera_url TEXT DEFAULT '',
    room TEXT DEFAULT '',
    tags TEXT DEFAULT '',
    sort_order INTEGER DEFAULT 0,
    enabled INTEGER DEFAULT 1,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS alarms (
    id INTEGER PRIMARY KEY,
    printer_id INTEGER,
    ts REAL NOT NULL,
    severity TEXT NOT NULL,         -- critical | error | warning | info
    source TEXT NOT NULL,
    code TEXT NOT NULL,
    message TEXT DEFAULT '',
    link TEXT DEFAULT '',
    active INTEGER DEFAULT 1,
    cleared_ts REAL,
    acknowledged INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS alarms_active ON alarms(active, printer_id);
CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY,
    printer_id INTEGER NOT NULL,
    name TEXT DEFAULT '',
    started REAL NOT NULL,
    ended REAL,
    status TEXT DEFAULT 'printing', -- printing | finished | cancelled | error | interrupted
    duration_s REAL
);
CREATE INDEX IF NOT EXISTS jobs_printer ON jobs(printer_id, started);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
);
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY,
    root_id INTEGER,                -- première version du fichier (elle-même pour la v1)
    version INTEGER DEFAULT 1,
    name TEXT NOT NULL,             -- nom affiché
    filename TEXT NOT NULL,         -- nom d'origine
    ext TEXT NOT NULL,              -- gcode | 3mf
    folder TEXT DEFAULT '',
    tags TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    size INTEGER DEFAULT 0,
    sha256 TEXT DEFAULT '',
    meta TEXT DEFAULT '{}',         -- JSON : plaques, filaments, temps, modèle d'imprimante
    uploaded REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS files_root ON files(root_id, version);
CREATE TABLE IF NOT EXISTS queue (
    id INTEGER PRIMARY KEY,
    file_id INTEGER NOT NULL,
    plate INTEGER DEFAULT 1,
    quantity INTEGER DEFAULT 1,
    done_count INTEGER DEFAULT 0,
    priority INTEGER DEFAULT 0,      -- ordre dans la file (petit = en premier)
    target_type TEXT DEFAULT 'auto', -- auto | printer | group
    target_value TEXT DEFAULT '',
    hold INTEGER DEFAULT 0,          -- 1 = mis de côté, ne sera pas lancé
    notes TEXT DEFAULT '',
    created REAL NOT NULL,
    finished REAL
);
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY,
    queue_id INTEGER,
    file_id INTEGER,
    plate INTEGER DEFAULT 1,
    printer_id INTEGER NOT NULL,
    status TEXT DEFAULT 'starting',  -- starting | printing | done | failed | cancelled
    message TEXT DEFAULT '',
    started REAL NOT NULL,
    ended REAL
);
CREATE INDEX IF NOT EXISTS runs_active ON runs(status, printer_id);
CREATE TABLE IF NOT EXISTS spools (
    id INTEGER PRIMARY KEY,
    material TEXT NOT NULL DEFAULT 'PLA',
    colors TEXT DEFAULT '[]',          -- JSON : 1 couleur, ou plusieurs (bicolore, dégradé…)
    color_name TEXT DEFAULT '',
    special TEXT DEFAULT '',           -- bicolore, thermochromique, transparent…
    effect TEXT DEFAULT '',            -- silk, matte, phosphorescent…
    brand TEXT DEFAULT '',
    ref TEXT DEFAULT '',               -- nom commercial
    price REAL,
    net_g REAL DEFAULT 1000,           -- filament neuf
    remaining_g REAL,
    tare_g REAL,                       -- bobine vide
    diameter REAL DEFAULT 1.75,
    loc_kind TEXT DEFAULT 'reserve',   -- grid | shelf | printer | out | reserve | used
    loc TEXT DEFAULT '',               -- « C3 », « Étagère 1 · étage 2 »…
    printer_id INTEGER,
    slot_key TEXT DEFAULT '',
    source TEXT DEFAULT '',            -- ex. amazon:402-…:ASIN
    notes TEXT DEFAULT '',
    created REAL NOT NULL,
    updated REAL,
    emptied REAL
);
CREATE INDEX IF NOT EXISTS spools_loc ON spools(loc_kind, printer_id, slot_key);
CREATE TABLE IF NOT EXISTS spool_events (
    id INTEGER PRIMARY KEY,
    spool_id INTEGER NOT NULL,
    ts REAL NOT NULL,
    kind TEXT NOT NULL,                -- create | print | weigh | adjust | move | load | empty
    grams REAL,
    remaining REAL,
    run_id INTEGER,
    note TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS spool_events_spool ON spool_events(spool_id, ts);
CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY,           -- catalogue : une référence de bobine (marque + gamme + couleur)
    ean TEXT DEFAULT '',
    brand TEXT DEFAULT '',
    ref TEXT DEFAULT '',
    material TEXT DEFAULT 'PLA',
    colors TEXT DEFAULT '[]',
    color_name TEXT DEFAULT '',
    special TEXT DEFAULT '',
    effect TEXT DEFAULT '',
    net_g REAL DEFAULT 1000,
    tare_g REAL,
    price REAL,
    diameter REAL DEFAULT 1.75,
    nozzle_min INTEGER,
    nozzle_max INTEGER,
    bed_min INTEGER,
    bed_max INTEGER,
    notes TEXT DEFAULT '',
    created REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS products_ean ON products(ean);
"""

# Colonnes ajoutées après la première version : (table, colonne, définition)
MIGRATIONS = [
    ("printers", "plate_clear", "INTEGER DEFAULT 0"),
    ("printers", "queue_enabled", "INTEGER DEFAULT 1"),
    ("queue", "substitutions", "TEXT DEFAULT '{}'"),
    ("printers", "manual_slots", "TEXT DEFAULT '[]'"),
    ("printers", "slot_overrides", "TEXT DEFAULT '{}'"),
    ("runs", "mapping", "TEXT DEFAULT ''"),
    ("runs", "progress", "REAL"),
    ("runs", "cost", "REAL"),
    ("spools", "product_id", "INTEGER"),
    ("spools", "rfid", "TEXT DEFAULT ''"),
    ("spools", "rfid_remain", "REAL"),
    ("spools", "dried_at", "REAL"),
    ("spools", "opened_at", "REAL"),
    ("spool_events", "cost", "REAL"),
]

_lock = threading.Lock()
_conn: sqlite3.Connection | None = None


def conn() -> sqlite3.Connection:
    global _conn
    if _conn is None:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        _conn = sqlite3.connect(DB_PATH, check_same_thread=False, isolation_level=None)
        _conn.row_factory = sqlite3.Row
        _conn.execute("PRAGMA journal_mode=WAL")
        _conn.execute("PRAGMA foreign_keys=ON")
        _conn.executescript(SCHEMA)
        for table, col, decl in MIGRATIONS:
            cols = {r[1] for r in _conn.execute(f"PRAGMA table_info({table})")}
            if col not in cols:
                _conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")
        try:
            os.chmod(DB_PATH, 0o600)
        except OSError:
            pass
    return _conn


def q(sql: str, args=()) -> list[dict]:
    with _lock:
        return [dict(r) for r in conn().execute(sql, args).fetchall()]


def q1(sql: str, args=()) -> dict | None:
    rows = q(sql, args)
    return rows[0] if rows else None


def ex(sql: str, args=()) -> int:
    """Exécute une écriture, renvoie lastrowid."""
    with _lock:
        cur = conn().execute(sql, args)
        return cur.lastrowid


def get_setting(key: str, default=None):
    row = q1("SELECT value FROM settings WHERE key=?", (key,))
    if not row:
        return default
    try:
        return json.loads(row["value"])
    except (TypeError, ValueError):
        return default


def set_setting(key: str, value) -> None:
    ex("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
       (key, json.dumps(value)))


# ---------- Sauvegardes ----------

EXPORT_TABLES = ["printers", "users", "api_keys", "settings", "jobs", "alarms", "files", "queue", "runs",
                 "spools", "spool_events", "products"]
FILES_DIR = DATA_DIR / "files"


def export_all() -> dict:
    return {
        "app": "vigie",
        "version": 1,
        "exported": time.time(),
        "tables": {t: q(f"SELECT * FROM {t}") for t in EXPORT_TABLES},
    }


def import_all(data: dict) -> None:
    if data.get("app") != "vigie":
        raise ValueError("Ce fichier n'est pas une sauvegarde Vigie.")
    tables = data.get("tables", {})
    with _lock:
        c = conn()
        c.execute("BEGIN")
        try:
            for t in EXPORT_TABLES:
                if t not in tables:
                    continue
                c.execute(f"DELETE FROM {t}")
                for row in tables[t]:
                    cols = ",".join(row.keys())
                    marks = ",".join("?" for _ in row)
                    c.execute(f"INSERT INTO {t}({cols}) VALUES({marks})", tuple(row.values()))
            c.execute("DELETE FROM sessions")
            c.execute("COMMIT")
        except Exception:
            c.execute("ROLLBACK")
            raise


def nightly_copy(keep: int = 14) -> Path:
    """Copie cohérente de la base dans /data/backups, garde les N plus récentes."""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    dest = BACKUP_DIR / time.strftime("vigie-%Y%m%d-%H%M%S.db")
    with _lock:
        target = sqlite3.connect(dest)
        conn().backup(target)
        target.close()
    files = sorted(BACKUP_DIR.glob("vigie-*.db"))
    for old in files[:-keep]:
        old.unlink(missing_ok=True)
    return dest


def reset_for_tests(path: Path) -> None:
    """Utilisé par les tests : repointe la base vers un fichier temporaire."""
    global _conn, DATA_DIR, DB_PATH, BACKUP_DIR, FILES_DIR
    if _conn:
        _conn.close()
    _conn = None
    DATA_DIR = path
    DB_PATH = path / "vigie.db"
    BACKUP_DIR = path / "backups"
    FILES_DIR = path / "files"
    if DB_PATH.exists():
        DB_PATH.unlink()
    shutil.rmtree(BACKUP_DIR, ignore_errors=True)
