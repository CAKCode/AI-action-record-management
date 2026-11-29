"""Session-specific mutual TLS for Kubernetes Pod networking."""
import os
from pathlib import Path
import ssl
import subprocess
import tempfile

PORT = 18443
MOUNT = "/run/connect2cli-tls"


def provision(root):
    target = root / "tls"
    if not target.is_dir():
        with tempfile.TemporaryDirectory(dir=root.parent) as staging:
            bundle = Path(staging) / "tls"
            bundle.mkdir(mode=0o700)
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                            "-keyout", str(bundle / "key.pem"), "-out", str(bundle / "cert.pem"),
                            "-days", "3650", "-subj", "/CN=connect2cli-session",
                            "-addext", "basicConstraints=critical,CA:TRUE"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=True, timeout=10)
            os.chmod(bundle / "key.pem", 0o600)
            os.rename(bundle, target)
    return target


def context(directory, server=False):
    directory = Path(directory)
    protocol = ssl.PROTOCOL_TLS_SERVER if server else ssl.PROTOCOL_TLS_CLIENT
    ctx = ssl.SSLContext(protocol)
    ctx.check_hostname = False  # Only this Session's certificate is trusted.
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_verify_locations(cafile=str(directory / "cert.pem"))
    ctx.load_cert_chain(str(directory / "cert.pem"), str(directory / "key.pem"))
    return ctx
