"""OMSAT-C bundled-runtime payload: packed at build time, unpacked in parallel
at install time.

Why: the installer used to carry the ~1 GB Python runtime as ~25,000 loose
files inside electron-builder's LZMA app archive. NSIS extracts that archive
on one core into a temp folder and then copies every file again into the
install folder, so a field laptop with Defender scanning each new file spent
5+ minutes on it. The bulk of the runtime (Lib/site-packages) now travels as
ONE deflate zip that electron-builder embeds as-is (nsis.preCompressedFile-
Extensions), and the installer's customInstall step runs this script with
the just-installed interpreter to extract it with several worker processes.

  pack    (build time, electron-builder afterPack hook)
          python runtime_payload.py pack <runtime-root>
          Moves every file under <runtime-root>/Lib/site-packages (except
          *.zip, which the installer embeds directly, and the two .pth files
          that put the zipped stdlib/pure packages on sys.path) into
          <runtime-root>/omsat-runtime-payload.zip, with a manifest member
          recording size and SHA-256 of each file (and of the .zip/.pth
          files that reach the install outside the archive), test-reads the
          archive, then deletes the loose originals.

  unpack  (install time, build/installer.nsh customInstall)
          python -I -B runtime_payload.py unpack <runtime-root>
          Checks the .zip/.pth files that came outside the archive, then
          extracts it with N worker processes, N = min(--max-jobs (4),
          os.cpu_count()), at least 1 (if a process cannot be started, its
          shard is extracted in-process); each worker writes a disjoint,
          size-balanced shard, checks the size and SHA-256 of every file it
          writes, re-checks its whole shard on disk (exists, size) and
          writes a completion record that the parent checks against the
          shard (an exit code of 0 alone does not count).
          Success: writes omsat-payload-manifest.json, deletes the archive
          (kept with a warning if a scanner keeps it locked), exit 0. Any failure (a worker's non-zero exit, a hash/size
          mismatch, a missing file, a timeout): removes every payload file
          it may have written and exits non-zero, so the installer can fail
          loudly instead of shipping a partial tree.

Stdlib only: it runs from the installed runtime before any payload file
exists (with site enabled - the zipped stdlib is put on sys.path by a .pth).
Exit codes: 0 ok, 1 unpack/pack failed, 2 bad usage or bad archive/manifest,
3 worker failure (worker exit code).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor

FORMAT = 1
ARCHIVE_NAME = "omsat-runtime-payload.zip"
MANIFEST_MEMBER = ".omsat-payload-manifest.json"
INSTALLED_MANIFEST = "omsat-payload-manifest.json"
PAYLOAD_DIRS = ("Lib/site-packages",)
DEFAULT_EXCLUDE_SUFFIXES = (".zip",)
# The .pth files runtime_zip_layout.py adds (its LAYOUT_FILES): they put the
# zipped stdlib on sys.path, which this script itself needs when it runs at
# install time, so they ship as plain files rather than inside the archive.
KEEP_LOOSE_NAMES = ("00-omsat-stdlib.pth", "omsat-pure-packages.pth")
# Workers' completion markers live here (under the runtime root) during an
# unpack; removed when it ends.
STATUS_DIR = ".omsat-payload-status"
DEFAULT_MAX_JOBS = 4
DEFAULT_TIMEOUT_S = 1800
# Fixed per-file cost (bytes-equivalent) used when balancing shards: creating
# and closing a file (and the on-access scan that follows) costs about as much
# as writing this many bytes, so shards balance file counts as well as bytes.
PER_FILE_COST = 64 * 1024
CHUNK = 1 << 20

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2
EXIT_WORKER = 3


class PayloadError(Exception):
    """A packing/unpacking failure with a message meant for the install log."""


def log(msg: str) -> None:
    print(f"[runtime-payload] {msg}", flush=True)


# ---------------------------------------------------------------- paths ----


def check_rel_path(rel: str) -> str:
    """Return rel if it is a safe archive-relative POSIX path, else raise.

    Rejects absolute paths, drive letters, backslashes, empty/./.. segments,
    NUL and the manifest member's own name, so an entry can never escape the
    runtime root (zip-slip) whatever produced the archive.
    """
    if not isinstance(rel, str) or not rel:
        raise PayloadError(f"bad payload path {rel!r}")
    if "\\" in rel or ":" in rel or "\0" in rel or rel.startswith("/"):
        raise PayloadError(f"bad payload path {rel!r}")
    parts = rel.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise PayloadError(f"bad payload path {rel!r}")
    if rel == MANIFEST_MEMBER:
        raise PayloadError(f"bad payload path {rel!r}")
    return rel


def fs_path(root: str, rel: str) -> str:
    """Absolute native path of rel under root. On Windows it carries the
    extended-length prefix so paths past MAX_PATH (deep site-packages trees
    under a long install directory) work without the LongPathsEnabled policy."""
    p = os.path.abspath(os.path.join(root, *rel.split("/")))
    if os.name == "nt" and not p.startswith("\\\\"):
        p = "\\\\?\\" + p
    return p


# ------------------------------------------------------------- manifest ----


def assign_shards(files: list[dict], n: int) -> list[list[dict]]:
    """Split manifest entries into n disjoint shards of balanced cost.

    Greedy longest-processing-time: biggest entry first, each to the shard
    with the lowest cost so far (ties: lowest index). Cost = size +
    PER_FILE_COST. Deterministic, so every worker derives the same split
    from the manifest alone.
    """
    if n < 1:
        raise ValueError("n must be >= 1")
    shards: list[list[dict]] = [[] for _ in range(n)]
    load = [0] * n
    for entry in sorted(files, key=lambda e: (-e["size"], e["path"])):
        k = min(range(n), key=lambda i: (load[i], i))
        shards[k].append(entry)
        load[k] += entry["size"] + PER_FILE_COST
    return shards


def resolve_jobs(requested: int | None, max_jobs: int, n_files: int, cpu_count: int | None) -> int:
    """Worker count: the request if given, else min(max_jobs, cpu_count);
    never more than the number of files, never less than 1. An unknown CPU
    count (None) means 1, so a machine that reports nothing still installs."""
    if requested is not None:
        jobs = requested
    else:
        jobs = min(max_jobs, cpu_count or 1)
    return max(1, min(jobs, max(n_files, 1)))


def read_manifest(zf: zipfile.ZipFile) -> dict:
    """Load and validate the manifest member; the archive must hold exactly
    the manifest plus one member per manifest entry."""
    try:
        raw = zf.read(MANIFEST_MEMBER)
    except KeyError:
        raise PayloadError(f"archive has no {MANIFEST_MEMBER}") from None
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except ValueError as exc:
        raise PayloadError(f"manifest is not valid JSON: {exc}") from None
    if not isinstance(manifest, dict) or manifest.get("format") != FORMAT:
        raise PayloadError(f"unsupported manifest format {manifest.get('format') if isinstance(manifest, dict) else manifest!r}")
    files = manifest.get("files")
    if not isinstance(files, list) or not files:
        raise PayloadError("manifest lists no files")
    loose = manifest.get("loose")
    if not isinstance(loose, list):
        raise PayloadError("manifest has no list of loose files")
    seen = set()
    for e in files + loose:
        if not isinstance(e, dict):
            raise PayloadError(f"bad manifest entry {e!r}")
        rel = check_rel_path(e.get("path"))
        key = rel.lower()  # Windows paths are case-insensitive
        if key in seen:
            raise PayloadError(f"duplicate manifest entry {rel}")
        seen.add(key)
        if not isinstance(e.get("size"), int) or e["size"] < 0:
            raise PayloadError(f"bad size for {rel}")
        if not isinstance(e.get("sha256"), str) or len(e["sha256"]) != 64:
            raise PayloadError(f"bad sha256 for {rel}")
    members = {i.filename for i in zf.infolist()} - {MANIFEST_MEMBER}
    listed = {e["path"] for e in files}
    if members != listed:
        extra = sorted(members - listed)[:5]
        missing = sorted(listed - members)[:5]
        raise PayloadError(f"archive members do not match the manifest (extra {extra}, missing {missing})")
    sizes = {e["path"]: e["size"] for e in files}
    for info in zf.infolist():
        if info.filename in sizes and info.file_size != sizes[info.filename]:
            raise PayloadError(f"archive size of {info.filename} differs from the manifest")
    return manifest


# ------------------------------------------------------------------ pack ----


def _sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(CHUNK), b""):
            h.update(block)
    return h.hexdigest()


def collect_payload(root: str, payload_dirs=PAYLOAD_DIRS, exclude_suffixes=DEFAULT_EXCLUDE_SUFFIXES,
                    keep_loose=KEEP_LOOSE_NAMES) -> list[str]:
    """Sorted archive-relative paths of every payload file under root."""
    rels = []
    for pd in payload_dirs:
        base = os.path.join(root, *pd.split("/"))
        if not os.path.isdir(base):
            raise PayloadError(f"payload directory {base} not found")
        for dirpath, dirnames, filenames in os.walk(base):
            for d in dirnames:
                if os.path.islink(os.path.join(dirpath, d)):
                    raise PayloadError(f"symlink/junction in payload: {os.path.join(dirpath, d)}")
            dirnames.sort()
            for name in sorted(filenames):
                full = os.path.join(dirpath, name)
                if os.path.islink(full):
                    raise PayloadError(f"symlink in payload: {full}")
                if name.lower().endswith(tuple(s.lower() for s in exclude_suffixes)):
                    continue
                if dirpath == base and name in keep_loose:
                    continue
                rel = os.path.relpath(full, root).replace(os.sep, "/")
                rels.append(check_rel_path(rel))
    return rels


def collect_loose(root: str, payload_dirs=PAYLOAD_DIRS, keep_loose=KEEP_LOOSE_NAMES) -> list[str]:
    """Sorted archive-relative paths of the runtime files that reach the
    install outside the archive but must be verified with it: every .zip
    under root (electron-builder embeds them directly) except the payload
    archive itself, and the layout .pth files kept loose in the payload dirs."""
    rels = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            if dirpath == root and name in (ARCHIVE_NAME, ARCHIVE_NAME + ".tmp"):
                continue
            if name.lower().endswith(".zip"):
                if not name.endswith(".zip"):
                    # electron-builder matches preCompressedFileExtensions
                    # case-sensitively but drops *.zip from its 7z archive
                    # case-insensitively: this file would reach no installer.
                    raise PayloadError(f"{full}: rename to a lower-case .zip extension")
                rels.append(check_rel_path(os.path.relpath(full, root).replace(os.sep, "/")))
    for pd in payload_dirs:
        for name in keep_loose:
            full = os.path.join(root, *pd.split("/"), name)
            if os.path.isfile(full):
                rels.append(check_rel_path(os.path.relpath(full, root).replace(os.sep, "/")))
    return sorted(set(rels))


def pack(root: str, payload_dirs=PAYLOAD_DIRS,
         exclude_suffixes=DEFAULT_EXCLUDE_SUFFIXES, remove_loose: bool = True) -> dict:
    """Move the payload under root into root/ARCHIVE_NAME. Returns stats."""
    root = os.path.abspath(root)
    archive = os.path.join(root, ARCHIVE_NAME)
    if os.path.exists(archive):
        raise PayloadError(f"{archive} already exists (runtime already packed?)")
    rels = collect_payload(root, payload_dirs, exclude_suffixes)
    if not rels:
        raise PayloadError("payload is empty")
    t0 = time.perf_counter()
    fulls = [os.path.join(root, *rel.split("/")) for rel in rels]
    # The first read of each file is dominated by on-access scanning latency,
    # not bandwidth, so hash in parallel; the archive pass below re-reads the
    # (by then scanned and cached) files sequentially.
    with ThreadPoolExecutor(max_workers=min(16, os.cpu_count() or 1)) as pool:
        digests = list(pool.map(_sha256_file, fulls))
    entries = [{"path": rel, "size": os.path.getsize(full), "sha256": digest}
               for rel, full, digest in zip(rels, fulls, digests)]
    loose = [{"path": rel, "size": os.path.getsize(full), "sha256": _sha256_file(full)}
             for rel in collect_loose(root, payload_dirs)
             for full in [os.path.join(root, *rel.split("/"))]]
    manifest = {"format": FORMAT, "root": os.path.basename(root), "files": entries, "loose": loose,
                "total_bytes": sum(e["size"] for e in entries)}
    tmp = archive + ".tmp"
    stamp = (1980, 1, 1, 0, 0, 0)  # reproducible archive; extraction does not restore times
    try:
        # Deflate at zlib's default level: the installer embeds the archive
        # as-is, and every Windows-side reader (the bundled zipfile) needs
        # only zlib.
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
            zf.writestr(zipfile.ZipInfo(MANIFEST_MEMBER, stamp),
                        json.dumps(manifest, indent=0, sort_keys=True).encode("utf-8"),
                        compress_type=zipfile.ZIP_DEFLATED)
            for e in entries:
                info = zipfile.ZipInfo(e["path"], stamp)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                with open(os.path.join(root, *e["path"].split("/")), "rb") as src, \
                        zf.open(info, "w", force_zip64=e["size"] > 0x7FFFFFFF) as dst:
                    shutil.copyfileobj(src, dst, CHUNK)
        # Test-read every member (CRC) and re-check the manifest before any
        # loose file is deleted: a bad archive must fail the build, not the
        # install.
        with zipfile.ZipFile(tmp) as zf:
            read_manifest(zf)
            bad = zf.testzip()
            if bad is not None:
                raise PayloadError(f"archive member {bad} failed its CRC check")
        os.replace(tmp, archive)
    except BaseException:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise
    if remove_loose:
        for e in entries:
            os.remove(os.path.join(root, *e["path"].split("/")))
        for pd in payload_dirs:
            base = os.path.join(root, *pd.split("/"))
            for dirpath, dirnames, filenames in os.walk(base, topdown=False):
                if dirpath != base and not os.listdir(dirpath):
                    os.rmdir(dirpath)
    stats = {"files": len(entries), "bytes": manifest["total_bytes"],
             "archive_bytes": os.path.getsize(archive), "seconds": round(time.perf_counter() - t0, 1)}
    log(f"packed {stats['files']} files ({stats['bytes'] / 1e6:.1f} MB) into {ARCHIVE_NAME} "
        f"({stats['archive_bytes'] / 1e6:.1f} MB) in {stats['seconds']} s")
    return stats


# ---------------------------------------------------------------- unpack ----


def extract_shard(root: str, archive: str, shard: list[dict]) -> tuple[int, int]:
    """Extract the given manifest entries; verify size and SHA-256 of what is
    written. Returns (files, bytes). Raises PayloadError on any mismatch."""
    n_bytes = 0
    made = set()
    with zipfile.ZipFile(archive) as zf:
        for e in shard:
            dest = fs_path(root, e["path"])
            parent = os.path.dirname(dest)
            if parent not in made:
                os.makedirs(parent, exist_ok=True)
                made.add(parent)
            h = hashlib.sha256()
            size = 0
            with zf.open(e["path"]) as src, open(dest, "wb") as dst:
                while True:
                    block = src.read(CHUNK)
                    if not block:
                        break
                    h.update(block)
                    size += len(block)
                    dst.write(block)
            if size != e["size"] or h.hexdigest() != e["sha256"]:
                raise PayloadError(f"{e['path']}: written size/SHA-256 does not match the manifest")
            n_bytes += size
    return len(shard), n_bytes


def _wait_for_peers(trace_dir: str, n: int, timeout: float = 60.0) -> None:
    """Test hook (only with --trace-dir): block until all n workers have
    started, so a test can prove they run concurrently."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if sum(1 for f in os.listdir(trace_dir) if f.startswith("started-")) >= n:
            return
        time.sleep(0.01)
    raise PayloadError("peers did not start (trace barrier timeout)")


def done_marker(status_dir: str, k: int) -> str:
    return os.path.join(status_dir, f"done-{k}.json")


def run_worker(root: str, k: int, n: int, trace_dir: str | None = None, status_dir: str | None = None) -> int:
    """One worker: extract shard k of n. On success it writes its completion
    marker into status_dir; the parent trusts the marker, not the exit code
    alone, so a worker that is terminated with exit code 0 (or a launcher
    that returns 0 without running it) cannot pass for a finished shard."""
    t0 = time.time()
    try:
        if trace_dir:
            with open(os.path.join(trace_dir, f"started-{k}"), "w") as f:
                f.write(str(os.getpid()))
            _wait_for_peers(trace_dir, n)
        archive = os.path.join(root, ARCHIVE_NAME)
        with zipfile.ZipFile(archive) as zf:
            manifest = read_manifest(zf)
        shard = assign_shards(manifest["files"], n)[k]
        files, n_bytes = extract_shard(root, archive, shard)
        # Re-check this shard on disk after writing all of it (in parallel,
        # one shard per worker): catches a file that something - e.g. an
        # anti-malware quarantine - removed or truncated after it was closed.
        bad = verify_on_disk(root, shard)
        if bad:
            raise PayloadError(f"{len(bad)} file(s) missing or wrong size after extraction, e.g. {bad[:3]}")
        if status_dir:
            with open(done_marker(status_dir, k), "w", encoding="utf-8") as f:
                json.dump({"k": k, "n": n, "files": files, "bytes": n_bytes}, f)
    except Exception as exc:  # report and exit non-zero; the parent cleans up
        print(f"[runtime-payload] worker {k + 1}/{n} FAILED: {exc}", file=sys.stderr, flush=True)
        return EXIT_WORKER
    t1 = time.time()
    if trace_dir:
        with open(os.path.join(trace_dir, f"worker-{k}.json"), "w") as f:
            json.dump({"k": k, "pid": os.getpid(), "start": t0, "end": t1, "files": files}, f)
    log(f"worker {k + 1}/{n}: {files} files, {n_bytes / 1e6:.1f} MB in {t1 - t0:.1f} s")
    return EXIT_OK


def check_done_markers(status_dir: str, shards: list[list[dict]]) -> list[str]:
    """Problems with the workers' completion markers (empty list = every
    shard was extracted and verified by its worker)."""
    problems = []
    n = len(shards)
    for k, shard in enumerate(shards):
        try:
            with open(done_marker(status_dir, k), encoding="utf-8") as f:
                rec = json.load(f)
        except (OSError, ValueError):
            problems.append(f"worker {k + 1}/{n} left no completion record")
            continue
        want = {"k": k, "n": n, "files": len(shard), "bytes": sum(e["size"] for e in shard)}
        if not isinstance(rec, dict) or any(rec.get(key) != v for key, v in want.items()):
            problems.append(f"worker {k + 1}/{n} completion record {rec!r} does not match its shard")
    return problems


def verify_loose(root: str, loose: list[dict]) -> list[str]:
    """Problems with the runtime files that travel outside the archive (the
    .zip files the installer embeds directly and the layout .pth files):
    each must exist with the size and SHA-256 recorded at pack time."""
    problems = []
    for e in loose:
        p = fs_path(root, e["path"])
        try:
            size = os.stat(p).st_size
        except OSError:
            problems.append(f"{e['path']} is missing")
            continue
        if size != e["size"] or _sha256_file(p) != e["sha256"]:
            problems.append(f"{e['path']} does not match its recorded size/SHA-256")
    return problems


def worker_command(root: str, k: int, n: int, trace_dir: str | None, status_dir: str | None = None) -> list[str]:
    # -I: ignore PYTHON* variables, user site and the script's directory.
    # Not -S: the runtime's stdlib archive is put on sys.path by a .pth file
    # (runtime_zip_layout.py), so site must run.
    cmd = [sys.executable, "-I", "-B", os.path.abspath(__file__), "_worker", root, str(k), str(n)]
    if trace_dir:
        cmd += ["--trace-dir", trace_dir]
    if status_dir:
        cmd += ["--status-dir", status_dir]
    return cmd


def remove_payload_files(root: str, files: list[dict]) -> None:
    """Best-effort removal of every payload file (and payload dirs that end
    up empty) after a failed unpack."""
    dirs = set()
    for e in files:
        p = fs_path(root, e["path"])
        try:
            os.remove(p)
        except FileNotFoundError:
            pass
        except OSError as exc:
            print(f"[runtime-payload] could not remove {e['path']}: {exc}", file=sys.stderr)
        d = os.path.dirname(e["path"])
        while d:
            dirs.add(d)
            d = os.path.dirname(d)
    for d in sorted(dirs, key=lambda x: -x.count("/")):
        try:
            os.rmdir(fs_path(root, d))
        except OSError:
            pass


def verify_on_disk(root: str, files: list[dict]) -> list[str]:
    """Paths whose on-disk file is missing or has the wrong size."""
    bad = []
    for e in files:
        try:
            if os.stat(fs_path(root, e["path"])).st_size != e["size"]:
                bad.append(e["path"])
        except OSError:
            bad.append(e["path"])
    return bad


def unpack(root: str, jobs: int | None = None, max_jobs: int = DEFAULT_MAX_JOBS,
           timeout: float = DEFAULT_TIMEOUT_S, trace_dir: str | None = None,
           keep_archive: bool = False, cpu_count=os.cpu_count, spawn=subprocess.Popen) -> int:
    root = os.path.abspath(root)
    archive = os.path.join(root, ARCHIVE_NAME)
    t0 = time.perf_counter()
    if not os.path.isfile(archive):
        log(f"ERROR: {archive} not found")
        return EXIT_USAGE
    try:
        with zipfile.ZipFile(archive) as zf:
            manifest = read_manifest(zf)
    except (PayloadError, zipfile.BadZipFile, OSError) as exc:
        log(f"ERROR: unusable payload archive: {exc}")
        return EXIT_USAGE
    files = manifest["files"]
    # The files that reach the install outside this archive (the embedded
    # .zip files, the layout .pth files) are checked first: a quarantined or
    # truncated pure-package zip would otherwise only show up when the app
    # fails to import it.
    problems = verify_loose(root, manifest["loose"])
    if problems:
        log("ERROR: " + "; ".join(problems[:5]))
        return EXIT_FAILED
    n = resolve_jobs(jobs, max_jobs, len(files), cpu_count())
    log(f"unpacking {len(files)} files ({manifest['total_bytes'] / 1e6:.1f} MB) with {n} worker process(es) "
        f"(cpu_count={cpu_count()}, max_jobs={max_jobs})")
    status_dir = os.path.join(root, STATUS_DIR)
    shutil.rmtree(status_dir, ignore_errors=True)
    os.makedirs(status_dir)
    failures = []
    try:
        # Even a single worker runs as a child process, so the timeout below
        # always applies.
        deadline = time.monotonic() + timeout
        procs = []
        try:
            for k in range(n):
                procs.append(spawn(worker_command(root, k, n, trace_dir, status_dir)))
        except OSError as exc:
            # Cannot start more processes: finish in this process instead of
            # failing the install (correctness does not depend on parallelism).
            log(f"could not start worker {len(procs) + 1}/{n} ({exc}); extracting its shards in-process")
            for k in range(len(procs), n):
                rc = run_worker(root, k, n, None, status_dir)
                if rc != EXIT_OK:
                    failures.append(f"in-process shard {k + 1}/{n} failed")
        for k, p in enumerate(procs):
            try:
                rc = p.wait(timeout=max(0.0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                for q in procs:
                    if q.poll() is None:
                        q.kill()
                for q in procs:
                    try:
                        q.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        pass
                failures.append(f"timed out after {timeout:.0f} s")
                break
            if rc != EXIT_OK:
                failures.append(f"worker {k + 1}/{n} exited {rc}")
        if not failures:
            failures = check_done_markers(status_dir, assign_shards(files, n))
    finally:
        shutil.rmtree(status_dir, ignore_errors=True)
    if failures:
        log("ERROR: " + "; ".join(failures))
        log("removing the partially unpacked payload")
        remove_payload_files(root, files)
        return EXIT_FAILED
    with open(os.path.join(root, INSTALLED_MANIFEST), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=0, sort_keys=True)
    if not keep_archive:
        remove_archive(archive)
    log(f"OK: {len(files)} files verified (size + SHA-256) in {time.perf_counter() - t0:.1f} s")
    return EXIT_OK


def remove_archive(archive: str, attempts: int = 10, delay: float = 0.5, remove=os.remove) -> bool:
    """Delete the archive once the payload is verified. An on-access scanner
    can still hold it open for a moment, so retry; if it stays locked, keep
    it and warn - the runtime is complete and verified, and the uninstaller
    removes the whole install directory - rather than roll back a good
    install. Returns True when the archive is gone."""
    for attempt in range(attempts):
        try:
            remove(archive)
            return True
        except FileNotFoundError:
            return True
        except OSError as exc:
            if attempt == attempts - 1:
                log(f"WARNING: could not delete {archive} ({exc}); the unpacked runtime is complete "
                    "and verified, the archive only takes disk space until uninstall")
                return False
            time.sleep(delay)
    return False


# ------------------------------------------------------------------ main ----


def main(argv: list[str] | None = None) -> int:
    # Install paths can hold characters the console code page cannot encode
    # (stdout is a pipe to the installer log): never let a log line turn a
    # good unpack into a failed install.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="backslashreplace")
        except (AttributeError, ValueError):
            pass
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pack", help="build time: move the payload into the archive")
    p.add_argument("root")
    p.add_argument("--keep-loose", action="store_true", help="do not delete the loose originals")
    u = sub.add_parser("unpack", help="install time: extract the archive in parallel")
    u.add_argument("root")
    u.add_argument("--jobs", type=int, default=None, help="worker count (default: min(--max-jobs, CPUs))")
    u.add_argument("--max-jobs", type=int, default=DEFAULT_MAX_JOBS)
    u.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S)
    u.add_argument("--keep-archive", action="store_true")
    u.add_argument("--trace-dir", default=None, help=argparse.SUPPRESS)
    w = sub.add_parser("_worker", help=argparse.SUPPRESS)
    w.add_argument("root")
    w.add_argument("k", type=int)
    w.add_argument("n", type=int)
    w.add_argument("--trace-dir", default=None)
    w.add_argument("--status-dir", default=None)
    a = ap.parse_args(argv)
    if a.cmd == "pack":
        try:
            pack(a.root, remove_loose=not a.keep_loose)
        except PayloadError as exc:
            log(f"ERROR: {exc}")
            return EXIT_FAILED
        return EXIT_OK
    if a.cmd == "unpack":
        if (a.jobs is not None and a.jobs < 1) or a.max_jobs < 1:
            log("ERROR: --jobs/--max-jobs must be >= 1")
            return EXIT_USAGE
        return unpack(a.root, jobs=a.jobs, max_jobs=a.max_jobs, timeout=a.timeout,
                      trace_dir=a.trace_dir, keep_archive=a.keep_archive)
    if not 0 <= a.k < a.n:
        return EXIT_USAGE
    return run_worker(os.path.abspath(a.root), a.k, a.n, a.trace_dir, a.status_dir)


if __name__ == "__main__":
    sys.exit(main())
