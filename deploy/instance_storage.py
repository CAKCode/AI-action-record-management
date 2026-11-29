"""Seed private local Pod inputs once. Atomic publication also handles a failed first copy."""
from pathlib import Path
import os
import re
import subprocess
import tempfile


def seed_directory(target, populate):
    if os.path.lexists(target):
        if target.resolve(strict=True) != target or not target.is_dir():
            raise ValueError(f"Invalid instance directory: {target}")
        return
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        stage = Path(tmp)/"copy"
        stage.mkdir(mode=0o700)
        populate(stage)
        stage.rename(target)


def copy_tree(source, dest, *options):
    subprocess.run(["rsync","-a","--no-owner","--no-group",*options,
                    str(source)+"/",str(dest)+"/"],check=True)


def copy_project(source, dest):
    if not (source/".git").exists():
        copy_tree(source, dest)
        return
    # A linked worktree's .git file would point straight back to 8091.
    subprocess.run(["git","clone","--quiet","--no-hardlinks","--no-checkout",
                    "--",str(source),str(dest)],check=True)
    subprocess.run(["git","-C",str(dest),"read-tree","HEAD"],check=True)
    remote = subprocess.run(["git","-C",str(source),"remote","get-url","origin"],
                            capture_output=True, text=True)
    url = remote.stdout.strip()
    if remote.returncode == 0 and ("://" in url and not url.startswith("file:") or re.match(r"^[\w.-]+@[\w.-]+:", url)):
        subprocess.run(["git","-C",str(dest),"remote","set-url","origin",url],check=True)
    else:
        subprocess.run(["git","-C",str(dest),"remote","remove","origin"],check=True)
    copy_tree(source, dest, "--exclude=/.git")


def seed_skill_ssh(container, target):
    key = "cloud-recording-20211224"
    def populate(dest):
        def fetch(name):
            # File contents go directly to a private file, never to logs or argv.
            with (dest/name).open("xb") as stream:
                os.fchmod(stream.fileno(), 0o600)
                subprocess.run(["podman","exec",container,"cat","/root/.ssh/"+name],stdout=stream,check=True)
        for name in (key, key+".pub", "known_hosts", "config"):
            fetch(name)
        # Retain the settings for hosts using the Skill's identity, including
        # additional Host blocks for the same alias. Do not distribute other identities.
        config = dest/"config"
        blocks = re.split(r"(?im)(?=^\s*Host[ \t]+)", config.read_text())
        hosts = {b.splitlines()[0].strip() for b in (block.strip() for block in blocks) if b
                 and re.search(r"(?im)^\s*IdentityFile\s+(?:/root/|~/)\.ssh/"+re.escape(key)+r"\s*$", b)}
        config.write_text("".join(block for block in blocks if block.strip()
                          and block.strip().splitlines()[0] in hosts))
        (dest/key).chmod(0o400)
        subprocess.run(["ssh-keygen","-lf",str(dest/key)],stdout=subprocess.DEVNULL,check=True)
    seed_directory(target, populate)


def operator_links(state):
    """Publish stable host entry points without taking over existing directories."""
    home = Path.home()
    sessions = home/"sessionstorage"
    if not os.path.lexists(sessions):
        sessions.mkdir(mode=0o700)
    links = {home/"aiplatform": state/"projects"}
    if sessions.is_dir() and not sessions.is_symlink():
        for name, directory in (("tasks","data/sessions"), ("runtime","runtime"), ("workspaces","sessions")):
            links[sessions/name] = state/directory
    for link, target in links.items():
        if not os.path.lexists(link):
            link.symlink_to(target, target_is_directory=True)
        elif link.resolve() != target.resolve():
            print(f"宿主机入口 {link} 已有内容，8092 的实际位置为 {target}", flush=True)
