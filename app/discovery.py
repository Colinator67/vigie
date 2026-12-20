"""Découverte automatique des imprimantes sur le réseau local."""
import asyncio
import ipaddress
import logging
import socket

import httpx

from .connectors.bambu import MODELS

log = logging.getLogger("vigie")


def local_networks() -> list[ipaddress.IPv4Network]:
    """Réseaux /24 du serveur (déduits de son adresse sortante)."""
    nets = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ip = s.getsockname()[0]
        s.close()
        nets.append(ipaddress.ip_network(f"{ip}/24", strict=False))
    except OSError:
        pass
    return nets


class _SSDP(asyncio.DatagramProtocol):
    def __init__(self, found: dict):
        self.found = found

    def datagram_received(self, data, addr):
        text = data.decode(errors="ignore")
        if "bambu" not in text.lower():
            return
        headers = {}
        for line in text.split("\r\n"):
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        serial = headers.get("usn", "")
        code = headers.get("devmodel.bambu.com", "")
        self.found[addr[0]] = {
            "kind": "bambu", "host": headers.get("location", addr[0]) or addr[0],
            "serial": serial, "model": MODELS.get(code, code),
            "name": headers.get("devname.bambu.com") or MODELS.get(code, "Bambu Lab"),
        }


async def discover_bambu(wait: float = 6) -> list[dict]:
    """Les Bambu s'annoncent en SSDP sur le port UDP 2021 ; on écoute et on les sollicite."""
    found: dict = {}
    loop = asyncio.get_running_loop()
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if hasattr(socket, "SO_REUSEPORT"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.bind(("", 2021))
        transport, _ = await loop.create_datagram_endpoint(lambda: _SSDP(found), sock=sock)
    except OSError as e:
        log.info("Écoute SSDP impossible : %s", e)
        return []
    try:
        msg = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1990\r\nMAN: \"ssdp:discover\"\r\n"
               "MX: 3\r\nST: urn:bambulab-com:device:3dprinter:1\r\n\r\n").encode()
        for target in ("255.255.255.255", "239.255.255.250"):
            for port in (1990, 2021):
                try:
                    transport.sendto(msg, (target, port))
                except OSError:
                    pass
        await asyncio.sleep(wait)
    finally:
        transport.close()
    return list(found.values())


async def _probe_moonraker(client: httpx.AsyncClient, ip: str, port: int) -> dict | None:
    try:
        r = await client.get(f"http://{ip}:{port}/printer/info")
        if r.status_code == 401 or (r.status_code == 200 and '"result"' in r.text):
            name = ip
            if r.status_code == 200:
                name = (r.json().get("result") or {}).get("hostname") or ip
            return {"kind": "moonraker", "host": ip, "port": port, "name": name, "model": "",
                    "needs_api_key": r.status_code == 401}
    except (httpx.HTTPError, ValueError):
        return None
    return None


async def discover_moonraker() -> list[dict]:
    found = []
    sem = asyncio.Semaphore(64)
    async with httpx.AsyncClient(timeout=1.5) as client:
        async def probe(ip):
            async with sem:
                res = await _probe_moonraker(client, ip, 7125)
                if res:
                    found.append(res)
        tasks = [probe(str(ip)) for net in local_networks() for ip in net.hosts()]
        await asyncio.gather(*tasks)
    return found


async def discover() -> list[dict]:
    bambu, moon = await asyncio.gather(discover_bambu(), discover_moonraker())
    return sorted(bambu + moon, key=lambda d: tuple(int(x) for x in d["host"].split(".")))
