"""Compatibility entry point for server processes started before MCP decoupling.

Those processes call this file after copying the global Codex configuration.
Keep that configuration intact until the processes are replaced.
"""


def configure_global_connection(*args, **kwargs):
    return False
