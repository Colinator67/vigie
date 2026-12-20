"""Caméras : flux JPEG propriétaire Bambu (A1/P1), go2rtc (X1, RTSP) et relais HTTP (Klipper)."""
import asyncio
import logging
import os
import ssl
import struct
import time
from typing import AsyncIterator
from urllib.parse import quote

import httpx

log = logging.getLogger("vigie")

GO2RTC = os.environ.get("VIGIE_GO2RTC", "http://127.0.0.1:1984")
BOUNDARY = "vigieframe"


def _insecure_ctx() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def mjpeg_part(jpeg: bytes) -> bytes:
    return (f"--{BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: {len(jpeg)}\r\n\r\n").encode() \
        + jpeg + b"\r\n"


class BambuJpegCamera:
    """Caméra des A1 / A1 mini / P1 : flux TLS sur le port 6000, une image JPEG par trame.

    Le flux n'est ouvert que lorsque quelqu'un regarde, puis refermé après 20 s sans spectateur.
    """
    IDLE_CLOSE = 20

    def __init__(self, host: str, access_code: str):
        self.host = host
        self.code = access_code
        self.frame: bytes | None = None
        self.frame_ts = 0.0
        self.viewers = 0
        self.last_use = 0.0
        self.task: asyncio.Task | None = None
        self.new_frame = asyncio.Event()

    def _auth(self) -> bytes:
        user = b"bblp"
        return struct.pack("<IIII", 0x40, 0x3000, 0, 0) + user.ljust(32, b"\0") + \
            self.code.encode("ascii", "ignore")[:32].ljust(32, b"\0")

    def _touch(self):
        self.last_use = time.time()
        if not self.task or self.task.done():
            self.task = asyncio.create_task(self._reader())

    def _idle(self) -> bool:
        return self.viewers == 0 and time.time() - self.last_use > self.IDLE_CLOSE

    async def _reader(self):
        while not self._idle():
            writer = None
            try:
                reader, writer = await asyncio.wait_for(
                    asyncio.open_connection(self.host, 6000, ssl=_insecure_ctx()), 10)
                writer.write(self._auth())
                await writer.drain()
                while not self._idle():
                    header = await asyncio.wait_for(reader.readexactly(16), 15)
                    size = int.from_bytes(header[0:3], "little")
                    if size <= 0 or size > 5_000_000:
                        raise ValueError("trame caméra invalide")
                    data = await asyncio.wait_for(reader.readexactly(size), 15)
                    if data[:2] == b"\xff\xd8":
                        self.frame, self.frame_ts = data, time.time()
                        self.new_frame.set()
                        self.new_frame = asyncio.Event()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                log.info("Caméra Bambu %s : %s", self.host, e)
                await asyncio.sleep(3)
            finally:
                if writer:
                    writer.close()

    async def snapshot(self) -> bytes | None:
        self._touch()
        if self.frame and time.time() - self.frame_ts < 3:
            return self.frame
        try:
            await asyncio.wait_for(self.new_frame.wait(), 12)
        except asyncio.TimeoutError:
            pass
        return self.frame

    async def stream(self) -> AsyncIterator[bytes]:
        self.viewers += 1
        try:
            self._touch()
            if self.frame:
                yield mjpeg_part(self.frame)
            while True:
                self._touch()
                try:
                    await asyncio.wait_for(self.new_frame.wait(), 15)
                except asyncio.TimeoutError:
                    continue
                if self.frame:
                    yield mjpeg_part(self.frame)
        finally:
            self.viewers -= 1
            self.last_use = time.time()

    async def close(self):
        if self.task:
            self.task.cancel()


# ---------- go2rtc ----------

async def go2rtc_register(name: str, src: str) -> bool:
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            r = await client.put(f"{GO2RTC}/api/streams", params={"name": name, "src": src})
            return r.status_code < 400
    except httpx.HTTPError as e:
        log.info("go2rtc indisponible (%s)", e)
        return False


async def go2rtc_remove(name: str):
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            await client.delete(f"{GO2RTC}/api/streams", params={"src": name})
    except httpx.HTTPError:
        pass


async def go2rtc_frame(name: str) -> bytes | None:
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            r = await client.get(f"{GO2RTC}/api/frame.jpeg", params={"src": name})
            if r.status_code == 200 and r.content[:2] == b"\xff\xd8":
                return r.content
    except httpx.HTTPError:
        pass
    return None


def go2rtc_page(name: str) -> str:
    """Chemin de la page de lecture go2rtc (servie sur son propre port)."""
    return f"/stream.html?src={quote(name)}&mode=webrtc,mse,mjpeg"


# ---------- relais HTTP (webcams Klipper, caméras IP en MJPEG) ----------

async def http_snapshot(url: str) -> bytes | None:
    try:
        async with httpx.AsyncClient(timeout=8, verify=False) as client:
            r = await client.get(url)
            if r.status_code == 200 and r.content[:2] == b"\xff\xd8":
                return r.content
    except httpx.HTTPError:
        pass
    return None


async def http_mjpeg_frames(url: str) -> AsyncIterator[bytes]:
    """Relit un flux MJPEG distant et renvoie chaque image dans notre propre format multipart."""
    async with httpx.AsyncClient(timeout=httpx.Timeout(10, read=30), verify=False) as client:
        async with client.stream("GET", url) as r:
            buf = b""
            async for chunk in r.aiter_bytes():
                buf += chunk
                while True:
                    start = buf.find(b"\xff\xd8")
                    end = buf.find(b"\xff\xd9", start + 2) if start >= 0 else -1
                    if start < 0 or end < 0:
                        if len(buf) > 8_000_000:
                            buf = b""
                        break
                    yield mjpeg_part(buf[start:end + 2])
                    buf = buf[end + 2:]
