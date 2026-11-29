"""Publish immutable CLI releases. Readers keep using their chosen release path."""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import urllib.request

REGISTRY = "https://registry.npmjs.org"


def latest(root):
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    with open(root / ".update.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with urllib.request.urlopen(REGISTRY + "/@openai%2fcodex/latest", timeout=12) as response:
            version = json.load(response)["version"]
        if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
            raise RuntimeError("Invalid Codex latest version")
        release = root / version
        if not release.is_dir():
            with tempfile.TemporaryDirectory(dir=root, prefix=".install-") as staging:
                subprocess.run(["npm", "install", "--prefix", staging, "--registry", REGISTRY,
                                "--ignore-scripts", "--no-fund", "--no-audit", "--include=optional",
                                "@openai/codex@" + version], check=True, cwd=staging, stdout=subprocess.DEVNULL, timeout=300)
                manifests = list(Path(staging).glob("node_modules/@openai/codex-linux-*/vendor/*/codex-package.json"))
                if len(manifests) != 1:
                    raise RuntimeError("The npm release did not install one native Linux package")
                package = manifests[0].parent
                if not (package / "codex").exists():
                    (package / "codex").symlink_to("bin/codex")
                if json.loads((package / "codex-package.json").read_text())["version"] != version:
                    raise RuntimeError("Daemon and CLI versions differ")
                if subprocess.check_output([package / "codex", "--version"], text=True).strip() != "codex-cli " + version:
                    raise RuntimeError("Unexpected Codex executable version")
                os.rename(package, release)
        temporary = root / ".current"
        temporary.unlink(missing_ok=True)
        temporary.symlink_to(version)
        temporary.replace(root / "current")
        return str(release / "codex")


if __name__ == "__main__":
    import sys
    print(latest(sys.argv[1]))
