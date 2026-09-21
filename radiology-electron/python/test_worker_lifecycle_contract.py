"""Worker lifecycle contract tests (issue #13).

The Python side does not manage its own process group (group setup belongs to
the Electron spawner, which spawns the worker detached on POSIX). These tests
document that contract from the worker side and cross-check the worker.pid
JSON schema the Electron main process now writes.

Run: python -m pytest python/test_worker_lifecycle_contract.py -q
(from the radiology-electron directory)
"""

from __future__ import annotations

import json
import re
from pathlib import Path

ELECTRON_DIR = Path(__file__).resolve().parent.parent
LIFECYCLE_SOURCE = ELECTRON_DIR / "src" / "main" / "worker-lifecycle.ts"
INDEX_SOURCE = ELECTRON_DIR / "src" / "main" / "index.ts"
WORKER_SOURCE = ELECTRON_DIR / "python" / "inference_worker.py"


def test_pid_file_schema() -> None:
    """worker.pid is JSON with pid + identity fields (issue #13 AC3)."""
    source = LIFECYCLE_SOURCE.read_text(encoding="utf-8")

    # The PidRecord schema declares pid, start_time, exe.
    interface = re.search(r"export interface PidRecord \{(.*?)\}", source, re.S)
    assert interface is not None, "PidRecord interface missing from worker-lifecycle.ts"
    body = interface.group(1)
    for field in ("pid", "start_time", "exe"):
        assert re.search(rf"\b{field}\s*:", body), f"schema field missing: {field}"

    # The parser enforces the schema: integer pid > 0, non-empty strings.
    parser = re.search(r"export function parsePidRecord.*?^\}", source, re.S | re.M)
    assert parser is not None, "parsePidRecord missing"
    for guard in ("Number.isInteger", 'cand.pid <= 0', "start_time", "exe"):
        assert guard in parser.group(0), f"schema guard missing from parser: {guard}"

    # The record written at spawn is the serialized schema (atomic tmp+rename).
    index = INDEX_SOURCE.read_text(encoding="utf-8")
    assert "serializePidRecord(" in index, "spawn path must write the JSON record"
    assert ".tmp" in index and "renameSync" in index, "pid write must be atomic"
    # The record carries the live process start time, not a constant.
    assert "captureProcessIdentity(" in index, "spawn must capture identity"


def test_worker_does_not_manage_its_own_process_group() -> None:
    """Group setup belongs to the spawner (detached on POSIX), not the worker."""
    source = WORKER_SOURCE.read_text(encoding="utf-8")
    assert "setsid" not in source, "worker must not call setsid (spawner owns groups)"
    assert "setpgid" not in source, "worker must not call setpgid (spawner owns groups)"


def test_spawn_record_schema_example_round_trips() -> None:
    """A record produced by the documented schema parses as strict JSON with
    exactly the three documented keys (documents the wire format for
    cross-language consumers)."""
    example = {"pid": 4242, "start_time": "2026-09-21T10:00:00.000Z", "exe": "C:\\app\\python.exe"}
    raw = json.dumps(example)
    parsed = json.loads(raw)
    assert set(parsed) == {"pid", "start_time", "exe"}
    assert isinstance(parsed["pid"], int) and parsed["pid"] > 0
    assert isinstance(parsed["start_time"], str) and parsed["start_time"]
    assert isinstance(parsed["exe"], str) and parsed["exe"]
