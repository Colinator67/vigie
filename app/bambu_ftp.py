"""FTPS « implicite » (port 990) des imprimantes Bambu : envoi, liste et récupération de fichiers.

Les Bambu exigent la réutilisation de la session TLS sur le canal de données.
Fonctions bloquantes : à appeler via asyncio.to_thread.
"""
import ftplib
import ssl
from pathlib import Path


class ImplicitFTPTLS(ftplib.FTP_TLS):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._sock = None

    @property
    def sock(self):
        return self._sock

    @sock.setter
    def sock(self, value):
        if value is not None and not isinstance(value, ssl.SSLSocket):
            value = self.context.wrap_socket(value)
        self._sock = value

    def ntransfercmd(self, cmd, rest=None):
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        if self._prot_p:
            conn = self.context.wrap_socket(conn, server_hostname=self.host, session=self.sock.session)
        return conn, size

    # Fermeture TLS du canal de données : les X1 (vsftpd) EXIGENT notre « close_notify », sinon ils
    # répondent « 426 Failure reading network stream ». Les A1/P1, eux, ne renvoient jamais le leur :
    # ftplib attendait alors indéfiniment. On envoie donc le nôtre sans attendre la réponse plus de 3 s.
    @staticmethod
    def _close_data(conn):
        try:
            conn.settimeout(3)
            conn.unwrap()
        except (OSError, ValueError):
            pass

    def storbinary(self, cmd, fp, blocksize=32768, callback=None, rest=None):
        self.voidcmd("TYPE I")
        with self.transfercmd(cmd, rest) as conn:
            while True:
                buf = fp.read(blocksize)
                if not buf:
                    break
                conn.sendall(buf)
                if callback:
                    callback(buf)
            self._close_data(conn)
        return self.voidresp()

    def retrbinary(self, cmd, callback, blocksize=32768, rest=None):
        self.voidcmd("TYPE I")
        with self.transfercmd(cmd, rest) as conn:
            while True:
                data = conn.recv(blocksize)
                if not data:
                    break
                callback(data)
        return self.voidresp()


def _connect(host: str, code: str, port: int = 990) -> ImplicitFTPTLS:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    ftp = ImplicitFTPTLS(context=ctx, timeout=60)
    ftp.connect(host, port)
    ftp.login("bblp", code)
    ftp.prot_p()
    return ftp


def _same_size(ftp: ImplicitFTPTLS, remote_name: str, local: Path) -> bool:
    try:
        ftp.voidcmd("TYPE I")
        return ftp.size(f"/{remote_name}") == local.stat().st_size
    except (ftplib.Error, OSError, ValueError, TypeError):
        return False


def upload(host: str, code: str, local: Path, remote_name: str, port: int = 990) -> None:
    ftp = _connect(host, code, port)
    try:
        with open(local, "rb") as f:
            try:
                ftp.storbinary(f"STOR /{remote_name}", f, blocksize=32768)
            except ftplib.error_temp as e:
                # 426 alors que le fichier est arrivé en entier : on vérifie sa taille avant d'abandonner.
                if not str(e).startswith("426") or not _same_size(ftp, remote_name, local):
                    raise
    finally:
        try:
            ftp.quit()
        except Exception:  # noqa: BLE001
            ftp.close()


def list_files(host: str, code: str, port: int = 990) -> list[dict]:
    ftp = _connect(host, code, port)
    out = []
    try:
        for folder in ("/", "/cache"):
            try:
                for name, facts in ftp.mlsd(folder):
                    if facts.get("type") == "file" and name.lower().endswith((".3mf", ".gcode")):
                        out.append({"path": f"{folder.rstrip('/')}/{name}", "name": name,
                                    "size": int(facts.get("size", 0) or 0)})
            except ftplib.error_perm:
                # Certains firmwares ne gèrent pas MLSD : on se rabat sur NLST.
                try:
                    for path in ftp.nlst(folder):
                        name = path.rsplit("/", 1)[-1]
                        if name.lower().endswith((".3mf", ".gcode")):
                            out.append({"path": f"{folder.rstrip('/')}/{name}", "name": name, "size": None})
                except ftplib.error_perm:
                    pass
    finally:
        try:
            ftp.quit()
        except Exception:  # noqa: BLE001
            ftp.close()
    return out


def download(host: str, code: str, remote_path: str, local: Path, port: int = 990) -> None:
    ftp = _connect(host, code, port)
    try:
        with open(local, "wb") as f:
            ftp.retrbinary(f"RETR {remote_path}", f.write, blocksize=32768)
    finally:
        try:
            ftp.quit()
        except Exception:  # noqa: BLE001
            ftp.close()
