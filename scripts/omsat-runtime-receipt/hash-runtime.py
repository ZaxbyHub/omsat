"""Measure the freshly installed runtime tree without loading its executables."""
import hashlib
import json
from pathlib import Path
import stat
import sys

runtime = Path(sys.argv[1])
output = Path(sys.argv[2])
if not (runtime / "Scripts/python.exe").is_file():
    raise SystemExit("missing installed interpreter")
paths = []
total = 0
for path in runtime.rglob("*"):
    info = path.lstat()
    if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise SystemExit(f"unexpected runtime reparse point: {path.relative_to(runtime)}")
    if path.is_file():
        paths.append((path.relative_to(runtime).as_posix(), path, info.st_size))
        total += info.st_size
        if len(paths) > 20000 or total > 4 * 1024**3:
            raise SystemExit("runtime exceeds measurement limit")
if not paths:
    raise SystemExit("empty runtime")
digest = hashlib.sha256()
for relative, path, size in sorted(paths):
    with path.open("rb") as source:
        file_digest = hashlib.file_digest(source, "sha256").hexdigest()
    row = json.dumps([relative, size, file_digest], ensure_ascii=True, separators=(",", ":"))
    digest.update((row + "\n").encode("ascii"))
output.write_text(json.dumps({"algorithm": "sha256-sorted-file-jsonl-v1", "files": len(paths),
                              "bytes": total, "sha256": digest.hexdigest()}), encoding="ascii")
