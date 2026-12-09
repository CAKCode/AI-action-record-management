"""Platform-owned Session preparation; no Bridge service or source dependency.

The on-disk identifiers and layout remain compatible with existing Tasks and
the platform's history, inventory and cleanup readers.
"""
from __future__ import annotations

import errno
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote


MAX_STATE_BYTES = 1024 * 1024
COMPONENT = re.compile(r"[A-Za-z0-9._-]+\Z")
SESSION_ID = re.compile(r"session-[a-f0-9]{16}\Z")
CONFIG_FILES = {"auth.json", ".credentials.json", "config.toml", "version.json", "installation_id"}


def now_ms() -> int:
    return int(time.time() * 1000)


def safe_component(value: str) -> str:
    if not value or len(value) > 256 or value in {".", ".."} or not COMPONENT.fullmatch(value):
        raise ValueError("Invalid Task Session path component")
    return value


def private_directory(directory: Path) -> Path:
    directory = Path(os.path.abspath(directory))
    if directory == Path(directory.anchor):
        raise ValueError("Task runtime directory must not be a filesystem root")
    current = Path(directory.anchor)
    for part in directory.parts[1:]:
        current /= part
        try:
            current.mkdir(mode=0o700)
        except FileExistsError:
            pass
        if current.is_symlink() or not current.is_dir():
            raise ValueError(f"Task runtime directory is not a regular directory: {current}")
    directory.chmod(0o700)
    return directory


def read_state(file: Path) -> dict | None:
    try:
        descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError(f"Task state is not a regular file: {file}")
        raw = stream.read(MAX_STATE_BYTES + 1)
    if len(raw) > MAX_STATE_BYTES:
        raise ValueError(f"Task state exceeds its size limit: {file}")
    payload = json.loads(raw)
    if not isinstance(payload, dict):
        raise ValueError(f"Task state must be an object: {file}")
    return payload


def atomic_write(file: Path, content: bytes) -> None:
    private_directory(file.parent)
    descriptor, temporary = tempfile.mkstemp(prefix=f".{file.name}.", dir=file.parent)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, file)
        parent = os.open(file.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


def write_state(file: Path, payload: dict) -> None:
    atomic_write(file, json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"))


def remove_private_tree(file: Path | str, *, parent: int | None = None) -> None:
    """Remove our staged trees, including read-only copies, without following links."""
    try:
        descriptor = os.open(file, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    except FileNotFoundError:
        return
    except OSError as error:
        if error.errno not in {errno.ENOTDIR, errno.ELOOP}:
            raise
        os.unlink(file, dir_fd=parent)
        return
    try:
        os.fchmod(descriptor, 0o700)
        for name in os.listdir(descriptor):
            remove_private_tree(name, parent=descriptor)
    finally:
        os.close(descriptor)
    os.rmdir(file, dir_fd=parent)


def mount_skills(home: Path, roots: list[Path]) -> list[str]:
    skills = home / "skills"
    previous = home / ".skills-previous"
    if previous.is_symlink():
        raise ValueError("Previous Task Skill mount is not a regular directory")
    if previous.exists():
        if not skills.exists() and not skills.is_symlink():
            os.replace(previous, skills)
        else:
            remove_private_tree(previous)
    private_directory(skills)
    for orphan in home.glob(".skills-staging-*"):
        remove_private_tree(orphan)
    staged = Path(tempfile.mkdtemp(prefix=".skills-staging-", dir=home))
    try:
        for root in roots:
            if not root.is_dir():
                continue
            for child in root.iterdir():
                # Snapshot metadata is not a Skill. Keep the native .system bundle.
                if not child.is_dir():
                    continue
                target = staged / child.name
                remove_private_tree(target)
                shutil.copytree(child, target, symlinks=True)
        os.replace(skills, previous)
        try:
            os.replace(staged, skills)
        except Exception:
            os.replace(previous, skills)
            raise
        parent = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
        remove_private_tree(previous)
    finally:
        remove_private_tree(staged)
    return sorted(child.name for child in skills.iterdir() if (child / "SKILL.md").is_file())


@contextmanager
def workspace_lock(file: Path):
    private_directory(file.parent)
    descriptor = os.open(file, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ValueError("Task workspace lock is not a regular file")
        os.fchmod(descriptor, 0o600)
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def copy_workspace(source: Path, cwd: Path) -> None:
    if any(child.name != ".codex" for child in cwd.iterdir()):
        return
    for child in source.iterdir():
        target = cwd / child.name
        if child.is_symlink():
            if not target.exists() and not target.is_symlink():
                target.symlink_to(os.readlink(child))
        elif child.is_dir():
            shutil.copytree(child, target, dirs_exist_ok=True, symlinks=True)
        else:
            shutil.copy2(child, target, follow_symlinks=False)


def prepare_codex_home(home: Path, workspace_skills: Path) -> list[str]:
    snapshot = os.environ.get("CODEX_TASK_SKILL_SNAPSHOT")
    if snapshot and (not Path(snapshot).is_dir() or Path(snapshot).is_symlink()):
        raise ValueError("Task Skill snapshot is not available")
    private_directory(home)
    private_directory(home / "tmp")
    source_home = Path(
        os.environ.get("CODEX_SOURCE_HOME") or os.environ.get("SOURCE_CODEX_HOME")
        or os.environ.get("CODEX_HOME") or Path.home() / ".codex"
    ).expanduser().resolve()
    if source_home != home:
        for name in CONFIG_FILES:
            source = source_home / name
            if source.is_file():
                atomic_write(home / name, source.read_bytes())
        package = source_home / "packages" / "app-server-daemon"
        if package.exists():
            # Fresh Sessions use the same version, link and atomic-copy checks
            # as existing Sessions. Never bootstrap with an unchecked tree copy.
            prepared = subprocess.run(
                [os.environ.get("CODEX_TASK_NODE_BINARY") or "node",
                 str(Path(__file__).with_name("prepare-codex-package.js"))],
                input=json.dumps({"sourceHome": str(source_home), "codexHome": str(home),
                                  "sessionId": home.name,
                                  "codexBinary": os.environ.get("CODEX_TASK_REAL_CODEX_BIN") or ""}),
                capture_output=True, text=True, timeout=60, check=False,
            )
            if prepared.returncode:
                raise ValueError(f"Task daemon package preparation failed: {prepared.stderr.strip()}")

    roots = [Path(snapshot)] if snapshot else [source_home / "skills", workspace_skills]
    return mount_skills(home, roots)


def session_record(runtime: Path, session_id: str) -> Path:
    if not SESSION_ID.fullmatch(session_id):
        raise ValueError("Invalid Task runtime Session id")
    return private_directory(runtime / "sessions") / f"{session_id}.json"


def validate_record(record: dict, session_id: str, bot_id: str, chat_key: str, cwd: Path) -> None:
    if (record.get("sessionId") != session_id or record.get("botId") != bot_id
            or record.get("chatKey") != chat_key or record.get("cwdDir") != str(cwd)):
        raise ValueError("Task Session record does not match its workspace")


def prepare_session(*, bot_id: str, bot_name: str, source_dir: Path, runtime_root: Path,
                    chatfile_root: Path, chat_key: str) -> SimpleNamespace:
    bot_id = safe_component(bot_id)
    if not chat_key.startswith("single:"):
        raise ValueError("Task runtimes require a single-user Session key")
    user_id = safe_component(chat_key[len("single:"):])
    source = source_dir.expanduser().resolve()
    runtime = private_directory(runtime_root.expanduser())
    chatfiles = private_directory(chatfile_root.expanduser())
    workspace = runtime / "workspaces" / bot_id / "users" / user_id
    lock = runtime / "locks" / f"user__{bot_id}__{user_id}.lock"
    digest = hashlib.sha1(f"{bot_id}\n{chat_key}\n{source}\n{bot_id}\nteam".encode()).hexdigest()[:16]
    session_id = f"session-{digest}"
    workspace_id = f"user:{bot_id}:{user_id}"
    with workspace_lock(lock):
        private_directory(workspace)
        cwd = private_directory(workspace / "workfile")
        private_directory(workspace / "state")
        skills = private_directory(cwd / ".codex" / "skills")
        metadata = read_state(workspace / "workspace.json") or {}
        if metadata.get("sourceDir") and metadata["sourceDir"] != str(source):
            raise ValueError("Task workspace source conflict")
        binding = runtime / "session-bindings" / bot_id / f"{quote(chat_key, safe='._-')}.json"
        # Older runtimes can have an explicit binding to a non-default id.
        private_directory(binding.parent)
        bound = read_state(binding)
        if bound and bound.get("sessionId"):
            session_id = str(bound["sessionId"])
        record_file = session_record(runtime, session_id)
        current = read_state(record_file)
        if current is not None:
            validate_record(current, session_id, bot_id, chat_key, cwd)
        elif bound:
            raise ValueError("Task Session binding has no matching record")
        copy_workspace(source, cwd)
        chatfile = private_directory(chatfiles / session_id)
        # Legacy path retained so existing histories and cleanup jobs stay valid.
        home = private_directory(runtime / ".bridge-codex-home" / "sessions" / session_id)
        skill_names = prepare_codex_home(home, skills)
        stamp = now_ms()
        record = {
            **(current or {}), "sessionId": session_id, "botId": bot_id, "botName": bot_name,
            "chatKey": chat_key, "workspaceId": workspace_id, "workspaceScope": "user",
            "workspaceMode": "team", "cwdDir": str(cwd), "skillDir": str(skills),
            "chatfileDir": str(chatfile), "workfileDir": str(cwd), "roomfileDir": None,
            "createdAt": current["createdAt"] if current else stamp, "updatedAt": stamp,
            "threadId": (current or {}).get("threadId"),
            "lastRunAt": (current or {}).get("lastRunAt"), "recentChat": (current or {}).get("recentChat", []),
        }
        write_state(record_file, record)
        write_state(workspace / "workspace.json", {
            **metadata, "workspaceId": workspace_id, "scope": "user", "namespace": bot_id,
            "ownerUserId": user_id, "ownerRoomId": None, "chatKey": chat_key,
            "sourceDir": str(source), "rootDir": str(workspace), "projectDir": str(cwd),
            "cwdDir": str(cwd), "skillDir": str(skills), "stateDir": str(workspace / "state"),
            "projectReady": True, "initializedAt": metadata.get("initializedAt", stamp), "updatedAt": stamp,
        })
    environment = dict(os.environ)
    # These legacy identity variables are read only by platform process cleanup;
    # they do not connect to a Bridge or supply any Bridge messaging commands.
    for name in list(environment):
        if name.startswith("WECOM_BRIDGE_"):
            del environment[name]
    environment.update({
        "CODEX_HOME": str(home), "TMPDIR": str(chatfile), "TMP": str(chatfile), "TEMP": str(chatfile),
        "WECOM_BRIDGE_SESSION_ID": session_id, "WECOM_BRIDGE_BOT_ID": bot_id,
        "WECOM_BRIDGE_CHAT_KEY": chat_key, "WECOM_BRIDGE_SOURCE_DIR": str(source),
    })
    return SimpleNamespace(
        cwd=cwd, source_dir=source, runtime_root=runtime, codex_home=home,
        chatfile_dir=chatfile, session_id=session_id, workspace_id=workspace_id,
        thread_id=record.get("threadId") or None, effective_skills=skill_names,
        lock_file=lock, env=environment,
    )


def update_thread_id(launch: SimpleNamespace, thread_id: str | None) -> None:
    with workspace_lock(launch.lock_file):
        file = session_record(launch.runtime_root, launch.session_id)
        record = read_state(file)
        if record is None:
            raise ValueError("Task Session record disappeared before its thread was saved")
        record.update(threadId=thread_id, updatedAt=now_ms(), lastRunAt=now_ms())
        write_state(file, record)


def build_prompt(launch: SimpleNamespace, message: str) -> str:
    return "\n".join([
        "[TaskContext]", f"sessionId: {launch.session_id}", "executionMode: host",
        f"SOURCE_DIR: {launch.source_dir}", f"CWD_DIR: {launch.cwd}",
        f"CHATFILE_DIR: {launch.chatfile_dir}", "Run in CWD_DIR.", "[/TaskContext]",
        "", "User request:", message.strip(),
    ])
