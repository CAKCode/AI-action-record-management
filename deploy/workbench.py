"""Build the local workbench and publish immutable chunks for open browser tabs."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


ENTRY_FILES = ("index.html", ".vite/manifest.json")


def checksum(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def publish(file, target):
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as pending:
        try:
            with file.open("rb") as source:
                shutil.copyfileobj(source, pending)
            pending.flush()
            os.replace(pending.name, target)
        finally:
            Path(pending.name).unlink(missing_ok=True)


def verified_build(release, assets):
    try:
        record = json.loads((release/"build.json").read_text())
        return (all(checksum(release/name) == record["entry"][name] for name in ENTRY_FILES)
                and bool(record["assets"])
                and all(checksum(assets/name) == digest for name, digest in record["assets"].items()))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False


def prepare_workbench(repo, state):
    frontend = repo/"frontend"
    source = [frontend/name for name in ("index.html", "vite.config.ts", "package.json", "package-lock.json", "tsconfig.json")]
    source.extend(p for p in (frontend/"src").rglob("*") if p.is_file())
    source.extend([repo/"public/report-cards.js", repo/"bin/frontend.js", repo/"bin/publish-frontend.cjs"])
    digest = hashlib.sha256()
    for entry in sorted(source):
        digest.update(os.fsencode(entry.relative_to(repo)) + b"\0" + hashlib.sha256(entry.read_bytes()).digest())
    builds = state/"workbench"
    assets = builds/"assets"
    release = builds/digest.hexdigest()[:20]
    if verified_build(release, assets):
        return release

    lock_digest = checksum(frontend/"package-lock.json")
    lock_stamp = frontend/"node_modules/.connect2cli-lock"
    runner = ["node", str(repo/"bin/frontend.js")]
    if not lock_stamp.is_file() or lock_stamp.read_text() != lock_digest:
        subprocess.run([*runner, "ci"], cwd=repo, check=True)
        lock_stamp.write_text(lock_digest)
    print("构建工作台…", flush=True)
    subprocess.run([*runner, "build"], cwd=repo, check=True)
    dist = frontend/"dist"
    inventory = {}
    for item in sorted((dist/"assets").rglob("*")):
        if item.is_dir():
            continue
        relative = item.relative_to(dist/"assets")
        target = assets/relative
        sha = checksum(item)
        if not target.is_file() or checksum(target) != sha:
            publish(item, target)
        inventory[str(relative)] = sha
    manifest = json.loads((dist/".vite/manifest.json").read_text())
    for entry in manifest.values():
        for asset in [entry["file"], *entry.get("css", []), *entry.get("assets", [])]:
            if Path(asset).relative_to("assets").as_posix() not in inventory:
                raise ValueError(f"Missing built workbench asset: {asset}")
    for name in ENTRY_FILES:
        publish(dist/name, release/name)
    record = {"entry": {name: checksum(dist/name) for name in ENTRY_FILES}, "assets": inventory}
    # Deployment holds the host lock. Publish the receipt after the verified files.
    with tempfile.NamedTemporaryFile(dir=release, mode="w", delete=False) as tmp:
        json.dump(record, tmp, sort_keys=True)
    os.replace(tmp.name, release/"build.json")
    return release
