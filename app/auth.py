"""Comptes, sessions et clés API."""
import hashlib
import hmac
import secrets
import time

from fastapi import HTTPException, Request, WebSocket

from . import db

SESSION_COOKIE = "vigie_session"
SESSION_DAYS = 30


def hash_password(pw: str) -> str:
    salt = secrets.token_bytes(16)
    h = hashlib.scrypt(pw.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${h.hex()}"


def check_password(pw: str, stored: str) -> bool:
    try:
        _, salt_hex, h_hex = stored.split("$")
        h = hashlib.scrypt(pw.encode(), salt=bytes.fromhex(salt_hex), n=2**14, r=8, p=1, dklen=32)
        return hmac.compare_digest(h.hex(), h_hex)
    except (ValueError, TypeError):
        return False


def needs_setup() -> bool:
    return db.q1("SELECT COUNT(*) AS n FROM users")["n"] == 0


def create_user(username: str, password: str, role: str = "admin") -> int:
    username = username.strip()
    if not username or len(password) < 8:
        raise HTTPException(400, "Nom d'utilisateur requis et mot de passe d'au moins 8 caractères.")
    if db.q1("SELECT id FROM users WHERE username=?", (username,)):
        raise HTTPException(400, "Ce nom d'utilisateur existe déjà.")
    return db.ex("INSERT INTO users(username, pw_hash, role, created) VALUES(?,?,?,?)",
                 (username, hash_password(password), role, time.time()))


def create_session(user_id: int) -> str:
    token = secrets.token_urlsafe(32)
    now = time.time()
    db.ex("INSERT INTO sessions(token, user_id, created, expires) VALUES(?,?,?,?)",
          (token, user_id, now, now + SESSION_DAYS * 86400))
    db.ex("DELETE FROM sessions WHERE expires < ?", (now,))
    return token


def _user_from_token(token: str | None) -> dict | None:
    if not token:
        return None
    row = db.q1("""SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id
                   WHERE s.token=? AND s.expires > ?""", (token, time.time()))
    return row


def _user_from_api_key(key: str | None) -> dict | None:
    if not key:
        return None
    h = hashlib.sha256(key.encode()).hexdigest()
    row = db.q1("SELECT id, name FROM api_keys WHERE key_hash=?", (h,))
    if not row:
        return None
    db.ex("UPDATE api_keys SET last_used=? WHERE id=?", (time.time(), row["id"]))
    return {"id": 0, "username": f"api:{row['name']}", "role": "api"}


def current_user(request: Request) -> dict:
    user = _user_from_token(request.cookies.get(SESSION_COOKIE)) or \
        _user_from_api_key(request.headers.get("x-api-key"))
    if not user:
        raise HTTPException(401, "Connexion requise.")
    return user


def ws_user(ws: WebSocket) -> dict | None:
    return _user_from_token(ws.cookies.get(SESSION_COOKIE)) or \
        _user_from_api_key(ws.query_params.get("api_key"))


def create_api_key(name: str) -> str:
    key = "vg_" + secrets.token_urlsafe(32)
    db.ex("INSERT INTO api_keys(name, key_hash, prefix, created) VALUES(?,?,?,?)",
          (name.strip() or "Sans nom", hashlib.sha256(key.encode()).hexdigest(), key[:8], time.time()))
    return key


# Limitation simple des tentatives de connexion (par IP).
_attempts: dict[str, list[float]] = {}


def check_rate(ip: str) -> None:
    now = time.time()
    recent = [t for t in _attempts.get(ip, []) if now - t < 300]
    _attempts[ip] = recent
    if len(recent) >= 10:
        raise HTTPException(429, "Trop de tentatives. Réessaie dans 5 minutes.")


def record_failure(ip: str) -> None:
    _attempts.setdefault(ip, []).append(time.time())
