"""Imprimantes virtuelles Bambu : Vigie se présente à Orca / Bambu Studio comme une imprimante Bambu en réseau local.

Le trancheur la voit dans son onglet « Appareil » (annonce SSDP), s'y lie avec le code d'accès (ports 3000/3002),
discute avec elle en MQTT sur TLS (8883) et y dépose ses fichiers en FTPS implicite (990). Un fichier reçu part
dans la bibliothèque et la file d'attente de Vigie ; « Imprimer » (commande project_file) garde en plus la plaque
et le choix des bobines AMS fait dans le trancheur.

Le trancheur ne vérifie le certificat qu'auprès de son magasin interne (resources/cert/printer.cer) : il faut y
ajouter l'autorité de Vigie (voir Réglages). Chaque imprimante virtuelle a sa propre adresse IP, car les ports
sont fixes. Protocole établi d'après le comportement des imprimantes réelles et le projet libre Bambuddy.
"""
import asyncio
import copy
import hmac
import ipaddress
import json
import logging
import os
import random
import re
import socket
import ssl
import struct
import subprocess
import tempfile
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import db

log = logging.getLogger("vigie")

# Code modèle annoncé (SSDP / bind) → (nom produit, préfixe de numéro de série)
MODELS = {
    "BL-P001": ("X1 Carbon", "00M00A"), "BL-P002": ("X1", "00M00A"), "C13": ("X1E", "03W00A"),
    "C11": ("P1P", "01S00A"), "C12": ("P1S", "01P00A"), "N7": ("P2S", "22E00A"),
    "N2S": ("A1", "03900A"), "N1": ("A1 mini", "03000A"), "O1D": ("H2D", "09400A"), "O1S": ("H2S", "09400A"),
}
PORTS = {"mqtt": 8883, "ftp": 990, "bind": 3000, "bind_tls": 3002, "ssdp": 2021, "pasv": 50000}
SEARCH_TARGET = "urn:bambulab-com:device:3dprinter:1"
FW_VERSION = "01.07.00.00"


def vp_dir() -> Path:
    d = db.DATA_DIR / "vprinters"
    d.mkdir(parents=True, exist_ok=True)
    return d


# ================================================================ réseau

# Adresse du serveur, si la détection automatique échoue (variable VIGIE_IP du fichier .env, facultative).
SERVER_IP_OVERRIDE = os.environ.get("VIGIE_IP", "").strip()
# Exemple affiché dans les messages quand aucune adresse n'est connue.
EXAMPLE_IP = SERVER_IP_OVERRIDE or "192.168.1.10"

def default_iface_ip() -> tuple[str, str]:
    """(interface, adresse IPv4) de la route par défaut du serveur."""
    iface = ""
    try:
        for line in Path("/proc/net/route").read_text().splitlines()[1:]:
            parts = line.split()
            if len(parts) > 2 and parts[1] == "00000000":
                iface = parts[0]
                break
    except OSError:
        pass
    ip = ""
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
    except OSError:
        pass
    return iface, ip or SERVER_IP_OVERRIDE


def host_ips() -> set[str]:
    out = set()
    try:
        r = subprocess.run(["ip", "-4", "-o", "addr", "show"], capture_output=True, text=True, timeout=5)
        out |= set(re.findall(r"inet (\d+\.\d+\.\d+\.\d+)/", r.stdout))
    except (OSError, subprocess.TimeoutExpired):
        pass
    _, ip = default_iface_ip()
    if ip:
        out.add(ip)
    out.add("127.0.0.1")
    return out


def ensure_ip(ip: str) -> str:
    """Ajoute l'adresse au serveur si besoin (le conteneur a le droit NET_ADMIN). Renvoie '' ou l'erreur."""
    if not ip or ip in host_ips():
        return ""
    iface, main = default_iface_ip()
    if not iface:
        return "interface réseau introuvable"
    try:
        prefix = 24
        if main and ipaddress.ip_address(ip) not in ipaddress.ip_network(f"{main}/{prefix}", strict=False):
            return f"{ip} n'est pas sur le réseau du serveur ({main})"
        r = subprocess.run(["ip", "addr", "add", f"{ip}/{prefix}", "dev", iface], capture_output=True, text=True,
                           timeout=10)
        if r.returncode != 0 and "File exists" not in r.stderr:
            return (r.stderr.strip() or "ajout impossible") + " (droit NET_ADMIN manquant ?)"
        log.info("Adresse %s ajoutée sur %s pour une imprimante virtuelle", ip, iface)
        return ""
    except (OSError, subprocess.TimeoutExpired, ValueError) as e:
        return str(e)


# ================================================================ certificats

def _ca_paths():
    d = vp_dir()
    return d / "vigie_ca.crt", d / "vigie_ca.key"


def ensure_ca():
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID
    crt_p, key_p = _ca_paths()
    if crt_p.exists() and key_p.exists():
        return (serialization.load_pem_private_key(key_p.read_bytes(), None),
                x509.load_pem_x509_certificate(crt_p.read_bytes()))
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    skid = x509.SubjectKeyIdentifier.from_public_key(key.public_key())
    # Nom unique : un trancheur qui fait confiance à plusieurs autorités les distingue par leur nom.
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"Vigie Printer CA {skid.digest.hex()[:8].upper()}"),
                      x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Vigie")])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=7300))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(x509.KeyUsage(digital_signature=True, key_cert_sign=True, crl_sign=True,
                                         content_commitment=False, key_encipherment=False, data_encipherment=False,
                                         key_agreement=False, encipher_only=False, decipher_only=False), critical=True)
            .add_extension(skid, critical=False)
            .sign(key, hashes.SHA256()))
    key_p.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                                        serialization.NoEncryption()))
    os.chmod(key_p, 0o600)
    crt_p.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return key, cert


def ca_pem() -> bytes:
    ensure_ca()
    return _ca_paths()[0].read_bytes()


def ca_fingerprint() -> str:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes
    cert = x509.load_pem_x509_certificate(ca_pem())
    return cert.fingerprint(hashes.SHA256()).hex(":").upper()[:47]


def printer_cert(serial: str, ip: str) -> tuple[Path, Path]:
    """Certificat de l'imprimante virtuelle (CN = numéro de série, comme les vraies), signé par l'autorité Vigie."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
    d = vp_dir()
    crt_p, key_p = d / f"{serial}.crt", d / f"{serial}.key"
    ca_key, ca_cert = ensure_ca()
    if crt_p.exists() and key_p.exists():
        try:
            cert = x509.load_pem_x509_certificate(crt_p.read_bytes())
            sans = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
            if cert.issuer == ca_cert.subject and (not ip or ipaddress.ip_address(ip) in sans.get_values_for_type(x509.IPAddress)):
                return crt_p, key_p
        except Exception:  # noqa: BLE001 - certificat illisible : on le refait
            pass
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = datetime.now(timezone.utc)
    sans = [x509.DNSName(serial), x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
    if ip and ip != "127.0.0.1":
        sans.append(x509.IPAddress(ipaddress.ip_address(ip)))
    ca_skid = ca_cert.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value
    cert = (x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, serial)]))
            .issuer_name(ca_cert.subject).public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=3650))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.SubjectAlternativeName(sans), critical=False)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(ca_skid), critical=False)
            .sign(ca_key, hashes.SHA256()))
    key_p.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                                        serialization.NoEncryption()))
    os.chmod(key_p, 0o600)
    crt_p.write_bytes(cert.public_bytes(serialization.Encoding.PEM) + ca_cert.public_bytes(serialization.Encoding.PEM))
    return crt_p, key_p


def server_ctx(crt: Path, key: Path) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(str(crt), str(key))
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    # Suites RSA/AES-GCM attendues par la bibliothèque réseau des trancheurs Bambu.
    ctx.set_ciphers("DEFAULT:AES256-GCM-SHA384:AES128-GCM-SHA256")
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


# ================================================================ configuration

def configs() -> list[dict]:
    return [dict(v) for v in (db.get_setting("virtual_printers", []) or [])]


def new_serial(model: str) -> str:
    prefix = MODELS.get(model, MODELS["BL-P001"])[1]
    return prefix + "".join(random.choice("0123456789") for _ in range(9))


def save_config(data: dict, vid: int | None = None) -> dict:
    items = configs()
    model = data.get("model") or "BL-P001"
    if model not in MODELS:
        raise ValueError("Modèle inconnu.")
    ip = (data.get("ip") or "").strip()
    if ip:
        try:
            ipaddress.IPv4Address(ip)
        except ValueError as e:
            raise ValueError(f"Adresse IP invalide : {ip}") from e

    _, main_ip = default_iface_ip()
    eff = ip or main_ip
    other = next((v for v in items if v["id"] != vid and (v.get("ip") or main_ip) == eff), None)
    if other:
        raise ValueError(f"L'adresse {eff} est déjà prise par « {other['name']} » : chaque imprimante virtuelle "
                         f"a besoin de sa propre adresse (par exemple une adresse libre comme "
                         f"{re.sub(r'[.]\d+$', '.201', main_ip or EXAMPLE_IP)}).")
    code = re.sub(r"\s", "", str(data.get("access_code") or ""))
    if code and not re.fullmatch(r"[0-9A-Za-z]{8}", code):
        raise ValueError("Le code d'accès fait 8 caractères (chiffres ou lettres).")
    target = data.get("target_printer_id")
    if vid:
        cur = next((v for v in items if v["id"] == vid), None)
        if not cur:
            raise ValueError("Imprimante virtuelle introuvable.")
        if model != cur["model"]:
            cur["serial"] = new_serial(model)
        cur.update(name=(data.get("name") or cur["name"]).strip()[:40], model=model, ip=ip,
                   access_code=code or cur["access_code"], target_printer_id=int(target) if target else None,
                   enabled=bool(data.get("enabled", cur.get("enabled", True))))
        out = cur
    else:
        out = {"id": max([v["id"] for v in items] + [0]) + 1,
               "name": (data.get("name") or f"Vigie {MODELS[model][0]}").strip()[:40], "model": model,
               "serial": new_serial(model), "ip": ip,
               "access_code": code or "".join(random.choice("0123456789") for _ in range(8)),
               "target_printer_id": int(target) if target else None, "enabled": bool(data.get("enabled", True))}
        items.append(out)
    db.set_setting("virtual_printers", items)
    return out


def delete_config(vid: int):
    db.set_setting("virtual_printers", [v for v in configs() if v["id"] != vid])


# ================================================================ annonce SSDP (port UDP 2021)

def ssdp_message(vp: dict, ip: str, reply: bool) -> bytes:
    head = ("HTTP/1.1 200 OK\r\n" if reply else "NOTIFY * HTTP/1.1\r\nHost: 239.255.255.250:1990\r\n")
    lines = [
        "Server: UPnP/1.0", f"Location: {ip}",
        f"ST: {SEARCH_TARGET}" if reply else f"NT: {SEARCH_TARGET}",
        *([] if reply else ["NTS: ssdp:alive"]),
        f"USN: {vp['serial']}", "Cache-Control: max-age=1800",
        f"DevModel.bambu.com: {vp['model']}", f"DevName.bambu.com: {vp['name']}",
        "DevSignal.bambu.com: -44", "DevConnect.bambu.com: lan", "DevBind.bambu.com: free",
        "Devseclink.bambu.com: secure", "DevInf.bambu.com: wlan0", f"DevVersion.bambu.com: {FW_VERSION}",
        "DevCap.bambu.com: 1",
    ]
    return (head + "\r\n".join(lines) + "\r\n\r\n").encode()


def _peer(writer) -> str:
    return str((writer.get_extra_info("peername") or ("?",))[0])


def tls_reason(e: Exception) -> str:
    txt = f"{getattr(e, 'reason', '') or ''} {e}".upper()
    if "UNKNOWN_CA" in txt or "BAD_CERTIFICATE" in txt or "CERTIFICATE_UNKNOWN" in txt:
        return ("le trancheur refuse le certificat de Vigie : l'autorité Vigie n'est pas dans son printer.cer "
                "(ou Orca n'a pas été redémarré depuis)")
    if isinstance(e, (asyncio.TimeoutError, TimeoutError)):
        return "négociation chiffrée trop longue (abandonnée)"
    if isinstance(e, (ConnectionError, asyncio.IncompleteReadError)) or "EOF" in txt:
        return ("connexion coupée pendant la négociation chiffrée : si c'était Orca, il refuse le certificat de Vigie "
                "(autorité absente de son printer.cer, ou Orca pas redémarré) ; à ignorer si c'était un test de port")
    return f"négociation chiffrée échouée : {e}"


class _SSDP(asyncio.DatagramProtocol):
    def __init__(self, mgr):
        self.mgr = mgr
        self.transport = None

    def connection_made(self, transport):
        self.transport = transport

    def datagram_received(self, data, addr):
        text = data.decode(errors="ignore")
        if "M-SEARCH" not in text or (SEARCH_TARGET not in text and "ssdp:all" not in text.lower()):
            return
        for inst in self.mgr.running():
            try:
                self.transport.sendto(ssdp_message(inst.cfg, inst.ip, True), addr)
            except OSError:
                pass

    def notify_all(self):
        # Diffusion sur le réseau local, plus un envoi direct aux postes déjà venus de plus loin (Tailscale) :
        # la diffusion ne traverse pas le VPN, sans cela Orca perd l'imprimante après son redémarrage.
        targets = ["255.255.255.255", "239.255.255.250", *self.mgr.remote_peers()]
        for inst in self.mgr.running():
            for target in targets:
                try:
                    self.transport.sendto(ssdp_message(inst.cfg, inst.ip, False), (target, PORTS["ssdp"]))
                except OSError:
                    pass


# ================================================================ liaison « bind » (3000 en clair, 3002 en TLS)

def bind_frame(payload: dict) -> bytes:
    body = json.dumps(payload, separators=(",", ":")).encode()
    return b"\xa5\xa5" + struct.pack("<H", len(body) + 6) + body + b"\xa7\xa7"


def parse_bind_frame(data: bytes) -> dict | None:
    if len(data) < 6 or data[:2] != b"\xa5\xa5" or data[-2:] != b"\xa7\xa7":
        return None
    try:
        return json.loads(data[4:-2])
    except ValueError:
        return None


# ================================================================ MQTT minimal (8883, TLS)

def _mqtt_str(b: bytes, i: int) -> tuple[str, int]:
    n = (b[i] << 8) | b[i + 1]
    return b[i + 2:i + 2 + n].decode("utf-8", "replace"), i + 2 + n


def _mqtt_len(n: int) -> bytes:
    out = bytearray()
    while True:
        byte, n = n % 128, n // 128
        out.append(byte | (0x80 if n else 0))
        if not n:
            return bytes(out)


def mqtt_publish(topic: str, payload: bytes) -> bytes:
    t = topic.encode()
    body = struct.pack(">H", len(t)) + t + payload
    return bytes([0x30]) + _mqtt_len(len(body)) + body


class Instance:
    """Une imprimante virtuelle et ses services réseau."""

    def __init__(self, mgr, cfg: dict, ip: str):
        self.mgr, self.cfg, self.ip = mgr, cfg, ip
        self.servers: list[asyncio.base_events.Server] = []
        self.clients: dict[int, tuple[asyncio.StreamWriter, str]] = {}
        self.errors: list[str] = []
        self.state, self.cur_file, self.prepare = "IDLE", "", "0"
        self.seq = 0
        self.last_file = None
        self.tasks: list[asyncio.Task] = []
        self.ctx = None
        self.journal: deque = deque(maxlen=40)      # connexions des trancheurs, pour le diagnostic

    def note(self, service: str, peer: str, msg: str, level=logging.INFO):
        self.journal.append({"t": time.time(), "service": service, "peer": peer, "msg": msg,
                             "level": "warn" if level >= logging.WARNING else "info"})
        log.log(level, "Imprimante virtuelle %s [%s, %s] : %s", self.cfg["name"], service, peer, msg)

    def _wrap(self, service: str, ctx, handler):
        """Accepte la connexion, fait la négociation TLS nous-mêmes pour pouvoir en noter les échecs."""
        async def run(reader, writer):
            peer = str((writer.get_extra_info("peername") or ("?",))[0])
            self.mgr.seen_peer(peer)
            if ctx is not None:
                try:
                    await asyncio.wait_for(writer.start_tls(ctx), 15)
                except Exception as e:  # noqa: BLE001
                    self.note(service, peer, tls_reason(e), logging.WARNING)
                    writer.close()
                    return
            try:
                await handler(reader, writer)
            except Exception as e:  # noqa: BLE001
                self.note(service, peer, f"erreur interne : {e!r}", logging.WARNING)
                log.exception("Imprimante virtuelle %s (%s)", self.cfg["name"], service)
                writer.close()
        return run

    @property
    def serial(self) -> str:
        return self.cfg["serial"]

    # ----- démarrage
    async def start(self):
        crt, key = await asyncio.to_thread(printer_cert, self.serial, self.ip)
        self.ctx = server_ctx(crt, key)
        specs = [("bind", PORTS["bind"], None, self._bind_client), ("bind_tls", PORTS["bind_tls"], self.ctx, self._bind_client),
                 ("mqtt", PORTS["mqtt"], self.ctx, self._mqtt_client), ("ftp", PORTS["ftp"], self.ctx, self._ftp_client)]
        for name, port, ctx, handler in specs:
            try:
                self.servers.append(await asyncio.start_server(self._wrap(name, ctx, handler), self.ip, port))
            except OSError as e:
                busy = "already in use" in str(e) or getattr(e, "errno", 0) == 98
                self.errors.append(f"port {port} déjà occupé sur {self.ip} (une autre imprimante virtuelle a la même adresse ?)"
                                   if busy else f"port {port} ({name}) : {e.strerror or e}")
                if busy:
                    break
        self.tasks.append(asyncio.create_task(self._push_loop()))
        log.info("Imprimante virtuelle « %s » (%s) sur %s%s", self.cfg["name"], self.serial, self.ip,
                 f" — {'; '.join(self.errors)}" if self.errors else "")

    async def stop(self):
        for t in self.tasks:
            t.cancel()
        for w, _ in list(self.clients.values()):
            w.close()
        for s in self.servers:
            s.close()
        for s in self.servers:
            try:
                await asyncio.wait_for(s.wait_closed(), 2)
            except (asyncio.TimeoutError, Exception):  # noqa: BLE001
                pass
        self.servers.clear()

    def status(self) -> dict:
        return {"id": self.cfg["id"], "running": bool(self.servers) and not self.errors, "ip": self.ip,
                "errors": self.errors, "slicers": len(self.clients), "last_file": self.last_file,
                "journal": list(self.journal)[::-1][:20]}

    # ----- liaison
    async def _bind_client(self, reader, writer):
        try:
            data = await asyncio.wait_for(reader.read(4096), 10)
            req = parse_bind_frame(data) or {}
            if (req.get("login") or {}).get("command") == "detect":
                self.note("liaison", _peer(writer), "détection par le trancheur : répondu")
                writer.write(bind_frame({"login": {
                    "bind": "free", "command": "detect", "connect": "lan", "dev_cap": 1, "id": self.serial,
                    "model": self.cfg["model"], "name": self.cfg["name"], "sequence_id": 3021, "version": FW_VERSION}}))
                await writer.drain()
        except (asyncio.TimeoutError, OSError, ssl.SSLError):
            pass
        finally:
            writer.close()

    # ----- état présenté au trancheur
    def _target(self):
        from .hub import hub
        tid = self.cfg.get("target_printer_id")
        c = hub.connectors.get(tid) if tid else None
        return c if c is not None and c.row.get("kind") == "bambu" and getattr(c, "raw", None) else None

    def status_report(self) -> dict:
        self.seq += 1
        c = self._target()
        if c:
            p = copy.deepcopy(c.raw)          # l'état réel : bobines AMS, buse… (synchronisation des filaments)
        else:
            p = {"bed_temper": 25.0, "bed_target_temper": 0.0, "nozzle_temper": 25.0, "nozzle_target_temper": 0.0,
                 "chamber_temper": 25.0, "cooling_fan_speed": "0", "big_fan1_speed": "0", "big_fan2_speed": "0",
                 "heatbreak_fan_speed": "0", "wifi_signal": "-44dBm", "spd_lvl": 1, "spd_mag": 100,
                 "online": {"ahb": False, "rfid": False, "version": 7}, "ams_status": 0, "hw_switch_state": 0,
                 "lights_report": [{"node": "chamber_light", "mode": "on"}], "nozzle_diameter": "0.4",
                 "nozzle_type": "hardened_steel",
                 "ipcam": {"ipcam_dev": "1", "ipcam_record": "enable", "timelapse": "disable", "resolution": "1080p"}}
        p.update({"sequence_id": str(self.seq), "command": "push_status", "msg": 0,
                  "gcode_state": self.state, "gcode_file": self.cur_file, "gcode_file_prepare_percent": self.prepare,
                  "subtask_name": re.sub(r"(\.gcode)?\.3mf$", "", self.cur_file) if self.cur_file else "",
                  "mc_print_stage": "", "mc_percent": 0, "mc_remaining_time": 0, "stg": [], "stg_cur": 0,
                  "layer_num": 0, "total_layer_num": 0, "print_error": 0, "hms": [],
                  # Carte SD présente : sinon le trancheur refuse d'« envoyer ».
                  "home_flag": int(p.get("home_flag") or 0) | 0x100, "sdcard": True,
                  "storage": {"free": 1_000_000_000, "total": 32_000_000_000}})
        return {"print": p}

    def version_report(self, seq: str) -> dict:
        name = MODELS.get(self.cfg["model"], ("X1 Carbon",))[0]
        mods = [("ota", FW_VERSION, "OTA"), ("esp32", "01.07.22.25", "AP05"), ("rv1126", "00.00.27.38", "AP05"),
                ("th", "00.00.04.00", "TH07"), ("mc", "00.00.10.00", "MC07")]
        return {"info": {"command": "get_version", "sequence_id": seq, "module": [
            {"name": n, "product_name": name, "sw_ver": v, "sw_new_ver": "", "hw_ver": h, "sn": self.serial, "flag": 0}
            for n, v, h in mods]}}

    async def _send(self, writer, topic_serial: str, payload: dict):
        writer.write(mqtt_publish(f"device/{topic_serial}/report", json.dumps(payload).encode()))
        await writer.drain()

    async def broadcast(self, payload: dict):
        for w, ser in list(self.clients.values()):
            try:
                await asyncio.wait_for(self._send(w, ser, payload), 5)
            except (OSError, asyncio.TimeoutError):
                pass

    async def _push_loop(self):
        while True:
            await asyncio.sleep(3)
            if self.clients:
                await self.broadcast(self.status_report())

    def set_state(self, state: str, filename: str | None = None, prepare: str = "0"):
        self.state, self.prepare = state, prepare
        if filename is not None:
            self.cur_file = filename
        asyncio.get_event_loop().create_task(self.broadcast(self.status_report()))

    async def _mqtt_client(self, reader, writer):
        cid = id(writer)
        authed = False
        peer = _peer(writer)
        why = "connexion fermée par le trancheur"
        try:
            while True:
                head = await asyncio.wait_for(reader.readexactly(1), None if authed else 60)
                n, mult = 0, 1
                for _ in range(4):
                    b = (await reader.readexactly(1))[0]
                    n += (b & 0x7F) * mult
                    mult *= 128
                    if not b & 0x80:
                        break
                body = await reader.readexactly(n) if n else b""
                kind = head[0] >> 4
                if kind == 1:                               # CONNECT
                    _, i = _mqtt_str(body, 0)
                    flags = body[i + 1]
                    i += 4
                    _, i = _mqtt_str(body, i)                # identifiant client
                    if flags & 0x04:                          # « will » éventuel
                        _, i = _mqtt_str(body, i)
                        _, i = _mqtt_str(body, i)
                    user, i = _mqtt_str(body, i) if flags & 0x80 else ("", i)
                    pw, i = _mqtt_str(body, i) if flags & 0x40 else ("", i)
                    if user != "bblp" or not hmac.compare_digest(pw, self.cfg["access_code"]):
                        writer.write(bytes([0x20, 2, 0, 5]))
                        await writer.drain()
                        self.note("mqtt", peer, "code d'accès refusé (vérifie le code saisi dans Orca)", logging.WARNING)
                        authed = False
                        return
                    writer.write(bytes([0x20, 2, 0, 0]))
                    await writer.drain()
                    authed = True
                    self.note("mqtt", peer, "trancheur connecté")
                    self.clients[cid] = (writer, self.serial)
                    sock = writer.get_extra_info("socket")
                    if sock is not None:
                        try:
                            sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
                        except OSError:
                            pass
                    await self._send(writer, self.serial, self.status_report())
                elif not authed:
                    return
                elif kind == 8:                             # SUBSCRIBE
                    pid = body[:2]
                    i, qos = 2, []
                    while i < len(body):
                        topic, i = _mqtt_str(body, i)
                        qos.append(min(body[i], 1))
                        i += 1
                        m = re.match(r"device/([^/]+)/report", topic)
                        if m and m.group(1) != "+":
                            self.clients[cid] = (writer, m.group(1))
                    writer.write(bytes([0x90]) + _mqtt_len(2 + len(qos)) + pid + bytes(qos))
                    await writer.drain()
                    await self._send(writer, self.clients[cid][1], self.status_report())
                elif kind == 3:                             # PUBLISH
                    qos = (head[0] >> 1) & 3
                    topic, i = _mqtt_str(body, 0)
                    if qos:
                        writer.write(bytes([0x40, 2]) + body[i:i + 2])
                        await writer.drain()
                        i += 2
                    await self._on_request(writer, cid, body[i:])
                elif kind == 12:                            # PINGREQ
                    writer.write(bytes([0xD0, 0]))
                    await writer.drain()
                elif kind == 14:                            # DISCONNECT
                    why = "trancheur déconnecté"
                    return
        except asyncio.TimeoutError:
            why = "pas d'identification dans les 60 s"
        except (asyncio.IncompleteReadError, OSError, ssl.SSLError, IndexError) as e:
            if not isinstance(e, asyncio.IncompleteReadError):
                why = f"connexion coupée : {e}"
        finally:
            self.clients.pop(cid, None)
            writer.close()
            if authed:
                self.note("mqtt", peer, why)

    async def _on_request(self, writer, cid, payload: bytes):
        try:
            data = json.loads(payload)
        except ValueError:
            return
        ser = self.clients.get(cid, (None, self.serial))[1]
        if (data.get("pushing") or {}).get("command") in ("pushall", "start"):
            await self._send(writer, ser, self.status_report())
        info = data.get("info") or {}
        if info.get("command") == "get_version":
            await self._send(writer, ser, self.version_report(str(info.get("sequence_id", "0"))))
        pr = data.get("print") or {}
        cmd = pr.get("command")
        if cmd in ("project_file", "gcode_file"):
            fname = Path(str(pr.get("file") or pr.get("url") or pr.get("subtask_name") or "")).name
            self.set_state("PREPARE", fname)
            await self._send(writer, ser, {"print": {
                "command": cmd, "sequence_id": str(pr.get("sequence_id", "0")), "param": pr.get("param", ""),
                "subtask_name": pr.get("subtask_name", ""), "gcode_state": "PREPARE", "gcode_file": fname,
                "gcode_file_prepare_percent": "0", "result": "SUCCESS", "msg": 0}})
            await self.mgr.on_print_command(self, pr)
        elif cmd == "ams_filament_setting":
            c = self._target()                       # modifier une bobine depuis le trancheur : vers la vraie imprimante
            if c and getattr(c, "client", None):
                try:
                    await c._publish({"print": pr})
                except Exception:  # noqa: BLE001
                    pass

    # ----- FTPS implicite (990)
    async def _ftp_client(self, reader, writer):
        async def reply(code, text):
            writer.write(f"{code} {text}\r\n".encode())
            await writer.drain()

        authed, user, prot_p, pasv, cwd = False, "", False, None, "/"
        try:
            await reply(220, "Bambu FTP ready")
            while True:
                line = await asyncio.wait_for(reader.readline(), 300)
                if not line:
                    return
                cmd, _, arg = line.decode("utf-8", "replace").strip().partition(" ")
                cmd = cmd.upper()
                if cmd == "USER":
                    user = arg
                    await reply(331, "Password required")
                elif cmd == "PASS":
                    authed = user == "bblp" and hmac.compare_digest(arg, self.cfg["access_code"])
                    if not authed:
                        self.note("ftp", _peer(writer), "code d'accès refusé pour l'envoi", logging.WARNING)
                    await reply(230 if authed else 530, "Logged in" if authed else "Login incorrect")
                elif cmd in ("QUIT",):
                    await reply(221, "Bye")
                    return
                elif not authed:
                    await reply(530, "Please login")
                elif cmd == "SYST":
                    await reply(215, "UNIX Type: L8")
                elif cmd == "FEAT":
                    writer.write(b"211-Features:\r\n PASV\r\n EPSV\r\n PBSZ\r\n PROT\r\n SIZE\r\n UTF8\r\n211 End\r\n")
                    await writer.drain()
                elif cmd == "PBSZ":
                    await reply(200, "PBSZ=0")
                elif cmd == "PROT":
                    prot_p = arg.upper() == "P"
                    await reply(200, f"Protection level {arg.upper()}")
                elif cmd in ("TYPE", "MODE", "STRU", "OPTS", "NOOP", "ALLO"):
                    await reply(200, "OK")
                elif cmd == "PWD":
                    await reply(257, f'"{cwd}" is current directory')
                elif cmd == "CWD":
                    cwd = arg if arg.startswith("/") else "/" + arg.strip("/")
                    await reply(250, "OK")
                elif cmd == "CDUP":
                    cwd = "/"
                    await reply(250, "OK")
                elif cmd == "MKD":
                    await reply(257, f'"{arg}" created')
                elif cmd in ("DELE", "RMD"):
                    await reply(250, "OK")
                elif cmd in ("SIZE", "MDTM"):
                    await reply(550, "No such file")
                elif cmd in ("PASV", "EPSV"):
                    if pasv:
                        pasv.close()
                    pasv = await self._open_pasv(prot_p)
                    if not pasv:
                        await reply(425, "No passive port available")
                        continue
                    if cmd == "EPSV":
                        await reply(229, f"Entering Extended Passive Mode (|||{pasv.port}|)")
                    else:
                        h = self.ip.replace(".", ",")
                        await reply(227, f"Entering Passive Mode ({h},{pasv.port >> 8},{pasv.port & 255})")
                elif cmd in ("STOR", "LIST", "NLST", "RETR"):
                    if not pasv:
                        await reply(425, "Use PASV first")
                        continue
                    if cmd == "RETR":
                        await reply(550, "No such file")
                        pasv.close()
                        pasv = None
                        continue
                    await reply(150, "Opening data connection")
                    try:
                        dr, dw = await asyncio.wait_for(pasv.conn, 30)
                    except asyncio.TimeoutError:
                        await reply(425, "Data connection timeout")
                        pasv.close()
                        pasv = None
                        continue
                    if cmd == "STOR":
                        ok, path, size = await self._receive(dr, arg)
                        dw.close()
                        await reply(226 if ok else 451, "Transfer complete" if ok else "Transfer failed")
                        self.note("ftp", _peer(writer), f"fichier reçu : {Path(arg).name} ({size // 1024} Ko)" if ok
                                  else f"envoi interrompu : {Path(arg).name}", logging.INFO if ok else logging.WARNING)
                        if ok and size:
                            await self.mgr.on_file(self, path, Path(arg).name)
                    else:
                        dw.close()
                        await reply(226, "Transfer complete")
                    pasv.close()
                    pasv = None
                else:
                    await reply(502, "Command not implemented")
        except (asyncio.TimeoutError, OSError, ssl.SSLError, ConnectionError):
            pass
        finally:
            if pasv:
                pasv.close()
            writer.close()

    async def _open_pasv(self, tls: bool):
        base = PORTS["pasv"] + (int(self.cfg["id"]) % 50) * 20
        loop = asyncio.get_running_loop()
        for port in range(base, base + 20):
            fut, done = loop.create_future(), asyncio.Event()

            async def on_conn(r, w, fut=fut, done=done):
                if fut.done():
                    w.close()
                    return
                fut.set_result((r, w))
                await done.wait()                    # la connexion reste ouverte jusqu'à la fin du transfert

            try:
                srv = await asyncio.start_server(on_conn, self.ip, port, ssl=self.ctx if tls else None)
            except OSError:
                continue
            return _Pasv(srv, port, fut, done)
        return None

    async def _receive(self, reader, name: str):
        tmp = Path(tempfile.mkstemp(dir=self.mgr.incoming(), suffix=".part")[1])
        size = 0
        ok = True
        try:
            with open(tmp, "wb") as f:
                while True:
                    try:
                        chunk = await asyncio.wait_for(reader.read(1 << 16), 120)
                    except (ssl.SSLError, ConnectionResetError):
                        break                        # fin sans « close_notify » : le fichier est complet
                    if not chunk:
                        break
                    f.write(chunk)
                    size += len(chunk)
        except (OSError, asyncio.TimeoutError):
            ok = False
        if not ok or not size:
            tmp.unlink(missing_ok=True)
        return ok, tmp, size


class _Pasv:
    def __init__(self, srv, port, fut, done):
        self.srv, self.port, self.conn, self.done = srv, port, fut, done

    def close(self):
        self.done.set()
        self.srv.close()


# ================================================================ gestionnaire

class Manager:
    def __init__(self):
        self.instances: dict[int, Instance] = {}
        self.ssdp = None
        self.ssdp_task = None
        self.recent: dict[str, dict] = {}      # fichier reçu récemment → éléments de file
        self.pending: dict[str, tuple[float, int, dict]] = {}   # commande « Imprimer » arrivée avant le fichier
        self.ip_errors: dict[int, str] = {}
        self.peers: dict[str, float] | None = None   # postes des trancheurs → dernière connexion

    def _load_peers(self) -> dict:
        if self.peers is None:
            try:
                self.peers = {k: float(v) for k, v in (db.get_setting("vprinter_peers") or {}).items()}
            except Exception:  # noqa: BLE001
                self.peers = {}
        return self.peers

    def seen_peer(self, ip: str):
        try:
            a = ipaddress.ip_address(ip)
        except ValueError:
            return
        if a.is_loopback or a.version != 4:
            return
        peers = self._load_peers()
        old = peers.get(ip, 0)
        peers[ip] = time.time()
        if time.time() - old > 3600:
            try:
                db.set_setting("vprinter_peers", peers)
            except Exception:  # noqa: BLE001
                pass

    def remote_peers(self) -> list[str]:
        """Postes hors du réseau local (Tailscale…) vus depuis moins de 30 jours."""
        _, main_ip = default_iface_ip()
        try:
            lan = ipaddress.ip_network(f"{main_ip}/24", strict=False) if main_ip else None
        except ValueError:
            lan = None
        limit = time.time() - 30 * 86400
        return [ip for ip, t in self._load_peers().items()
                if t > limit and not (lan and ipaddress.ip_address(ip) in lan)]

    def incoming(self) -> Path:
        d = vp_dir() / "incoming"
        d.mkdir(exist_ok=True)
        return d

    def running(self) -> list[Instance]:
        return list(self.instances.values())

    async def start(self):
        await self.stop()
        cfgs = [c for c in configs() if c.get("enabled", True)]
        if not cfgs:
            return
        _, main_ip = default_iface_ip()
        for cfg in cfgs:
            ip = cfg.get("ip") or main_ip or "0.0.0.0"
            err = await asyncio.to_thread(ensure_ip, cfg.get("ip") or "")
            self.ip_errors[cfg["id"]] = err
            inst = Instance(self, cfg, ip)
            if err:
                inst.errors.append(f"adresse {ip} : {err}")
            self.instances[cfg["id"]] = inst
            try:
                await inst.start()
            except Exception as e:  # noqa: BLE001
                inst.errors.append(str(e))
                log.exception("Imprimante virtuelle %s", cfg["name"])
        loop = asyncio.get_running_loop()
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            sock.bind(("", PORTS["ssdp"]))
            _, self.ssdp = await loop.create_datagram_endpoint(lambda: _SSDP(self), sock=sock)
            self.ssdp_task = asyncio.create_task(self._announce())
        except OSError as e:
            log.warning("Annonce SSDP des imprimantes virtuelles impossible : %s", e)

    async def _announce(self):
        while True:
            if self.ssdp:
                self.ssdp.notify_all()
            await asyncio.sleep(10)

    async def stop(self):
        if self.ssdp_task:
            self.ssdp_task.cancel()
            self.ssdp_task = None
        if self.ssdp and self.ssdp.transport:
            self.ssdp.transport.close()
        self.ssdp = None
        for inst in list(self.instances.values()):
            await inst.stop()
        self.instances.clear()

    def status(self) -> dict:
        _, main_ip = default_iface_ip()
        return {"main_ip": main_ip, "ca_fingerprint": ca_fingerprint(), "remote_peers": self.remote_peers(),
                "printers": [{**c, **(self.instances[c["id"]].status() if c["id"] in self.instances else
                                      {"running": False, "errors": [], "slicers": 0, "ip": c.get("ip") or main_ip})}
                             for c in configs()]}

    # ----- fichiers et commandes reçus
    async def on_file(self, inst: Instance, tmp: Path, name: str):
        from . import ingest
        name = name or "envoi.gcode.3mf"
        try:
            res = await ingest.receive(tmp, name, f"Orca → {inst.cfg['name']}")
        except Exception as e:  # noqa: BLE001
            log.warning("Fichier reçu par %s inutilisable : %s", inst.cfg["name"], e)
            tmp.unlink(missing_ok=True)
            return
        qids = [q for q in res.get("queued", []) if q]
        key = name.lower()
        self.recent[key] = {"t": time.time(), "file_id": res["file"]["id"], "queue": qids, "vp": inst.cfg["id"]}
        inst.last_file = {"name": res["file"]["name"], "t": time.time(), "queued": len(qids)}
        log.info("Imprimante virtuelle %s : %s reçu (%d travail(s) en file)", inst.cfg["name"], name, len(qids))
        pend = self.pending.pop(key, None)
        if pend and time.time() - pend[0] < 600:
            self._apply_print(inst, self.recent[key], pend[2])
        else:
            inst.set_state("FINISH", name, "100")
            asyncio.get_event_loop().call_later(4, lambda: inst.set_state("IDLE", "", "0"))

    async def on_print_command(self, inst: Instance, pr: dict):
        name = Path(str(pr.get("file") or pr.get("url") or "")).name.lower()
        entry = self.recent.get(name)
        if entry and time.time() - entry["t"] < 600:
            self._apply_print(inst, entry, pr)
        else:
            self.pending[name] = (time.time(), inst.cfg["id"], pr)

    def _apply_print(self, inst: Instance, entry: dict, pr: dict):
        """« Imprimer » depuis le trancheur : on garde la plaque demandée et le choix des bobines."""
        from . import production
        from .hub import hub
        m = re.search(r"plate_(\d+)\.gcode", str(pr.get("param") or ""))
        plate = int(m.group(1)) if m else None
        target = inst.cfg.get("target_printer_id")
        mapping = pr.get("ams_mapping") if pr.get("use_ams", True) else None
        for qid in entry["queue"]:
            item = db.q1("SELECT * FROM queue WHERE id=?", (qid,))
            if not item:
                continue
            if plate and item["plate"] != plate:
                if not db.q1("SELECT 1 FROM runs WHERE queue_id=?", (qid,)):
                    db.ex("DELETE FROM queue WHERE id=?", (qid,))
                continue
            data = {}
            if target and target in hub.connectors:
                data["target_type"], data["target_value"] = "printer", str(target)
                if isinstance(mapping, list) and any(isinstance(v, int) and v >= 0 for v in mapping):
                    subs = {str(i): {"mode": "slot", "printer_id": target, "slot": v}
                            for i, v in enumerate(mapping) if isinstance(v, int) and v >= 0}
                    data["substitutions"] = json.dumps(production.sanitize_subs(subs))
            if data:
                db.ex(f"UPDATE queue SET {','.join(f'{k}=?' for k in data)} WHERE id=?", (*data.values(), qid))
        hub.broadcast({"type": "queue"})
        production.scheduler.kick()
        inst.set_state("FINISH", inst.cur_file, "100")
        asyncio.get_event_loop().call_later(4, lambda: inst.set_state("IDLE", "", "0"))


manager = Manager()

