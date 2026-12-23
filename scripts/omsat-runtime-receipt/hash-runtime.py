"""Measure the installed payload manifest and interpreter without loading them."""
import hashlib
import json
from pathlib import Path
import sys

runtime = Path(sys.argv[1])
output = Path(sys.argv[2])
manifest = runtime / "omsat-payload-manifest.json"
interpreter = runtime / "Scripts/python.exe"
with manifest.open("rb") as handle:
    raw = handle.read(16 * 1024**2 + 1)
if not raw or len(raw) > 16 * 1024**2:
    raise SystemExit("invalid installed payload manifest size")
parsed = json.loads(raw)
if not parsed.get("files") or not parsed.get("loose"):
    raise SystemExit("installed payload manifest does not describe the expected runtime")
with interpreter.open("rb") as source:
    interpreter_hash = hashlib.file_digest(source, "sha256").hexdigest()
output.write_text(json.dumps({
    "algorithm": "sha256-installed-payload-manifest-v1",
    "manifestBytes": len(raw),
    "payloadFiles": len(parsed["files"]) + len(parsed["loose"]),
    "sha256": hashlib.sha256(raw).hexdigest(),
    "interpreterSha256": interpreter_hash,
}), encoding="ascii")
