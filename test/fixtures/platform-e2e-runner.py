"""A local execution boundary for browser E2E; never calls a cloud service."""
import json
import os
import signal
import sys
import time
import uuid

args = sys.argv[1:]


def argument(name):
    return args[args.index(name) + 1]


message = argument("--message")
output = argument("--output-file")
stdout = argument("--stdout-file")
stderr = argument("--stderr-file")
os.makedirs(os.path.dirname(output), exist_ok=True)
signal.signal(signal.SIGINT, lambda *_: sys.exit(130))
if "E2E_HOLD" in message:
    time.sleep(60)
failed = "E2E_FAIL" in message or "E2E_MCP_ERROR" in message
summary = "E2E execution failed" if failed else "E2E execution completed"
if "E2E_MCP_ERROR" in message:
    summary = "Error: http_headers_helper is not supported for stdio in mcp_servers.connection"
events = [
    {"type": "thread.started", "thread_id": "e2e-" + uuid.uuid4().hex},
    {"type": "turn.started"},
    {"type": "item.completed", "item": {"id": "e2e-command", "type": "command_execution", "command": "printf 'E2E local command'", "aggregated_output": "E2E local command", "exit_code": 0, "status": "completed"}},
    {"type": "item.completed", "item": {"type": "agent_message", "text": summary}},
    {"type": "turn.failed" if failed else "turn.completed", **({"error": {"message": summary}} if failed else {"usage": {"input_tokens": 1, "output_tokens": 1}})},
]
text = "\n".join(json.dumps(event) for event in events) + "\n"
for filename, content in [(output, summary), (stdout, text), (stderr, "")]:
    with open(filename, "w", encoding="utf-8") as handle:
        handle.write(content)
print(json.dumps({"returncode": 1 if failed else 0, "stdout": text, "stderr": ""}), flush=True)
sys.exit(1 if failed else 0)
