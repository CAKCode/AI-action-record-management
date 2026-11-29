"""Route a Task's Connection MCP to the global Codex client's OAuth store."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import tempfile
import tomllib
from pathlib import Path


def toml_value(value):
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, list):
        return "[" + ", ".join(toml_value(item) for item in value) + "]"
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{toml_value(key)} = {toml_value(item)}" for key, item in value.items()) + " }"
    raise ValueError(f"Unsupported Codex TOML value: {type(value).__name__}")


def toml_document(config):
    lines = []

    def append_table(values, prefix):
        if prefix:
            lines.append("[" + ".".join(toml_value(key) for key in prefix) + "]")
        for key, value in values.items():
            if not isinstance(value, dict):
                lines.append(f"{toml_value(key)} = {toml_value(value)}")
        for key, value in values.items():
            if isinstance(value, dict):
                append_table(value, (*prefix, key))

    append_table(config, ())
    return "\n".join(lines) + "\n"


def resolve_codex_binary(codex_binary: str | None = None) -> str:
    requested = codex_binary or os.environ.get("CODEX_TASK_REAL_CODEX_BIN")
    wrapper = Path(__file__).resolve().parent / "full-access" / "codex"
    candidates = [requested] if requested else [os.environ.get("CODEX_BIN"), *(
        str(Path(directory) / "codex")
        for directory in os.get_exec_path()
    )]
    for candidate in candidates:
        if not candidate:
            continue
        executable = shutil.which(candidate)
        if executable and Path(executable).resolve() != wrapper.resolve():
            return str(Path(executable).resolve())
    raise ValueError("A real Codex executable is required for the global MCP proxy")


def configure_global_connection(
    codex_home: Path, source_home: Path, node_binary: str = "node", codex_binary: str | None = None
) -> bool:
    if codex_home.resolve() == source_home.resolve():
        return False
    config_file = codex_home / "config.toml"
    if not config_file.is_file():
        return False
    config = tomllib.loads(config_file.read_text(encoding="utf-8"))
    connection = config.get("mcp_servers", {}).get("connection")
    proxy = Path(__file__).resolve().with_name("global-mcp-proxy.js")
    if not isinstance(connection, dict):
        return False
    existing_args = connection.get("args", [])
    is_global_proxy = isinstance(existing_args, list) and existing_args[:1] == [str(proxy)]
    if not connection.get("url") and not is_global_proxy:
        return False
    # MCP subprocesses may filter Task environment variables; pin the executable in argv.
    real_codex = resolve_codex_binary(codex_binary)
    # Keep tool policies and timeouts; transport authentication belongs to the global client.
    for name in ["url", "bearer_token_env_var", "http_headers", "env_http_headers", "oauth", "auth", "scopes"]:
        connection.pop(name, None)
    connection["command"] = node_binary
    connection["args"] = [
        str(proxy), "--source-home", str(source_home.resolve()), "--server", "connection",
        "--codex-bin", real_codex,
    ]
    connection["startup_timeout_sec"] = max(connection.get("startup_timeout_sec", 10), 60)
    content = toml_document(config)
    if tomllib.loads(content) != config:
        raise ValueError("Global MCP configuration could not preserve the Task config")
    if content == config_file.read_text(encoding="utf-8"):
        return False
    descriptor, temporary_name = tempfile.mkstemp(prefix=".global-mcp.", dir=codex_home)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(content)
        os.replace(temporary_name, config_file)
    finally:
        Path(temporary_name).unlink(missing_ok=True)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex-home", type=Path, required=True)
    parser.add_argument("--source-home", type=Path, required=True)
    parser.add_argument("--node-bin", default="node")
    parser.add_argument("--codex-bin")
    args = parser.parse_args()
    configure_global_connection(args.codex_home, args.source_home, args.node_bin, args.codex_bin)


if __name__ == "__main__":
    main()
