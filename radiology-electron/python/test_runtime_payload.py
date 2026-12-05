"""scripts/runtime_payload.py: the install-time parallel unpack of the bundled
Python runtime (install-speed design).

Pins the behaviour the installer relies on:
  * the shard split is disjoint, complete, deterministic and balanced;
  * the worker count is min(max_jobs, CPUs), clamped to [1, files], and an
    unknown CPU count means 1 (never a failed install for lack of cores);
  * unpack really runs N worker PROCESSES concurrently and the result is
    byte-identical to the packed tree;
  * any failure - a worker's non-zero exit, a corrupted member, a timeout,
    a tampered manifest - makes unpack exit non-zero AND removes every
    payload file it wrote (no partial tree), leaving the archive in place;
  * paths in the manifest cannot escape the runtime root.
"""

import hashlib
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
import runtime_payload as rp  # noqa: E402
import runtime_zip_layout as rzl  # noqa: E402


def _make_runtime(root: Path, n_files: int = 40) -> dict:
    """A fake runtime: core files outside the payload, a site-packages tree
    with nested packages, a file the payload must skip (.zip) and the two
    layout .pth files that must stay loose."""
    (root / "Scripts").mkdir(parents=True)
    (root / "Scripts" / "python.exe").write_bytes(b"core")
    sp = root / "Lib" / "site-packages"
    files = {}
    for i in range(n_files):
        rel = f"Lib/site-packages/pkg{i % 5}/sub{i % 3}/mod{i}.py"
        data = (f"# module {i}\n" + "x = 1\n" * (i * 37 % 500)).encode()
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        files[rel] = data
    big = "Lib/site-packages/pkg0/lib/big.dll"
    (root / big).parent.mkdir(parents=True, exist_ok=True)
    (root / big).write_bytes(os.urandom(300_000))
    files[big] = (root / big).read_bytes()
    (sp / "keep.zip").write_bytes(b"PK-not-in-payload")
    for name in rp.KEEP_LOOSE_NAMES:
        (sp / name).write_text("x\n")
    (sp / "distutils-precedence.pth").write_bytes(b"import os\n")
    files["Lib/site-packages/distutils-precedence.pth"] = b"import os\n"
    return files


def _tree(root: Path) -> dict:
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}


@pytest.fixture
def packed(tmp_path):
    root = tmp_path / "python-runtime"
    files = _make_runtime(root)
    stats = rp.pack(str(root))
    return root, files, stats


# ------------------------------------------------------------ pure logic ----


def test_keep_loose_names_match_the_zip_layout():
    # The .pth files the layout adds put the zipped stdlib on sys.path, which
    # the unpacker needs while it runs; they must never be packed away.
    assert set(rp.KEEP_LOOSE_NAMES) == set(rzl.LAYOUT_FILES)


@pytest.mark.parametrize("n", [1, 2, 3, 4, 7])
def test_shards_are_disjoint_complete_deterministic(n):
    files = [{"path": f"a/f{i}", "size": (i * 7919) % 100_000, "sha256": "0" * 64} for i in range(203)]
    shards = rp.assign_shards(files, n)
    assert len(shards) == n
    flat = [e["path"] for s in shards for e in s]
    assert sorted(flat) == sorted(e["path"] for e in files)
    assert len(flat) == len(set(flat))
    assert rp.assign_shards(list(reversed(files)), n) == shards  # order-independent


def test_shards_are_balanced():
    files = [{"path": f"f{i}", "size": 10_000 + (i % 13) * 50_000, "sha256": "0" * 64} for i in range(1000)]
    shards = rp.assign_shards(files, 4)
    costs = [sum(e["size"] + rp.PER_FILE_COST for e in s) for s in shards]
    assert max(costs) - min(costs) <= max(e["size"] for e in files) + rp.PER_FILE_COST


@pytest.mark.parametrize(
    "requested, cpus, n_files, expected",
    [
        (None, None, 100, 1),  # CPU count unknown -> 1, never a failure
        (None, 1, 100, 1),
        (None, 2, 100, 2),
        (None, 3, 100, 3),
        (None, 4, 100, 4),
        (None, 8, 100, 4),  # capped at max_jobs
        (None, 32, 100, 4),
        (None, 32, 2, 2),  # never more workers than files
        (6, 2, 100, 6),  # an explicit request wins (tests, measurements)
        (0, 8, 100, 1),
    ],
)
def test_resolve_jobs(requested, cpus, n_files, expected):
    assert rp.resolve_jobs(requested, 4, n_files, cpus) == expected


@pytest.mark.parametrize("bad", ["", "/abs", "C:/x", "a\\b", "a/../b", "./a", "a//b", "a/./b", "..", "a\0b",
                                 rp.MANIFEST_MEMBER])
def test_check_rel_path_rejects_escapes(bad):
    with pytest.raises(rp.PayloadError):
        rp.check_rel_path(bad)


# ----------------------------------------------------------------- pack ----


def test_pack_moves_only_the_payload(packed):
    root, files, stats = packed
    assert stats["files"] == len(files)
    left = _tree(root)
    assert set(left) == {"Scripts/python.exe", rp.ARCHIVE_NAME, "Lib/site-packages/keep.zip",
                         *(f"Lib/site-packages/{n}" for n in rp.KEEP_LOOSE_NAMES)}
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf:
        manifest = rp.read_manifest(zf)
        assert {e["path"] for e in manifest["files"]} == set(files)
        for e in manifest["files"]:
            assert e["sha256"] == hashlib.sha256(files[e["path"]]).hexdigest()
            assert zf.read(e["path"]) == files[e["path"]]


def test_pack_refuses_a_second_pack(packed):
    root, _, _ = packed
    with pytest.raises(rp.PayloadError):
        rp.pack(str(root))


# --------------------------------------------------------------- unpack ----


@pytest.mark.parametrize("jobs", [1, 2, 4])
def test_unpack_restores_the_tree_and_removes_the_archive(packed, jobs):
    root, files, _ = packed
    rc = rp.main(["unpack", str(root), "--jobs", str(jobs)])
    assert rc == 0
    tree = _tree(root)
    for rel, data in files.items():
        assert tree[rel] == data
    assert rp.ARCHIVE_NAME not in tree
    installed = json.loads(tree[rp.INSTALLED_MANIFEST])
    assert len(installed["files"]) == len(files)


def test_a_locked_archive_is_retried_then_kept_without_failing(tmp_path):
    arc = tmp_path / "a.zip"
    arc.write_bytes(b"x")
    calls = []

    def locked_twice(p):
        calls.append(p)
        if len(calls) < 3:
            raise PermissionError(32, "in use by another process")
        os.remove(p)

    assert rp.remove_archive(str(arc), attempts=5, delay=0, remove=locked_twice) is True
    assert len(calls) == 3 and not arc.exists()

    arc.write_bytes(b"x")

    def always_locked(p):
        raise PermissionError(32, "in use by another process")

    # A verified payload is not rolled back because a scanner holds the
    # archive: unpack still exits 0 and only warns.
    assert rp.remove_archive(str(arc), attempts=3, delay=0, remove=always_locked) is False
    assert arc.exists()


def test_unpack_runs_workers_concurrently_as_separate_processes(packed, tmp_path):
    root, files, _ = packed
    trace = tmp_path / "trace"
    trace.mkdir()
    # The trace barrier makes each worker wait until all have started, so a
    # pass proves the N processes were alive at the same time.
    rc = rp.main(["unpack", str(root), "--jobs", "4", "--trace-dir", str(trace)])
    assert rc == 0
    records = [json.loads(p.read_text()) for p in trace.glob("worker-*.json")]
    assert sorted(r["k"] for r in records) == [0, 1, 2, 3]
    assert len({r["pid"] for r in records}) == 4
    assert os.getpid() not in {r["pid"] for r in records}
    assert max(r["start"] for r in records) < min(r["end"] for r in records)
    assert sum(r["files"] for r in records) == len(files)


def test_default_worker_count_follows_the_cpu_count(packed, monkeypatch):
    root, _, _ = packed
    spawned = []
    real_popen = subprocess.Popen

    def spy(cmd, *a, **kw):
        spawned.append(cmd)
        return real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), cpu_count=lambda: 2, spawn=spy) == 0
    assert len(spawned) == 2 and all(c[c.index("_worker") + 3] == "2" for c in spawned)


@pytest.mark.parametrize("cpus", [1, None])
def test_one_cpu_or_unknown_cpu_count_uses_one_worker_process(packed, cpus):
    # One worker, still a child process: the timeout applies to it too.
    root, files, _ = packed
    spawned = []
    real_popen = subprocess.Popen

    def spy(cmd, *a, **kw):
        spawned.append(cmd)
        return real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), cpu_count=lambda: cpus, spawn=spy) == 0
    assert len(spawned) == 1 and spawned[0][spawned[0].index("_worker") + 2:][:2] == ["0", "1"]
    assert all((root / rel).read_bytes() == data for rel, data in files.items())
    assert not (root / rp.STATUS_DIR).exists()


class _FakeProc:
    def __init__(self, rc, hang=False):
        self.rc, self.hang, self.killed = rc, hang, False

    def wait(self, timeout=None):
        if self.hang and not self.killed:
            raise subprocess.TimeoutExpired("fake", timeout)
        return self.rc

    def poll(self):
        return None if self.hang and not self.killed else self.rc

    def kill(self):
        self.killed = True


def _assert_rolled_back(root: Path, files: dict):
    for rel in files:
        assert not (root / rel).exists(), f"{rel} left behind after a failed unpack"
    assert (root / rp.ARCHIVE_NAME).exists()
    assert not (root / rp.INSTALLED_MANIFEST).exists()
    assert (root / "Scripts" / "python.exe").exists()  # core untouched


def test_a_failing_worker_fails_unpack_and_rolls_back(packed):
    root, files, _ = packed
    real_popen = subprocess.Popen
    calls = []

    def one_bad(cmd, *a, **kw):
        calls.append(cmd)
        if len(calls) == 2:
            return _FakeProc(7)  # worker 2 "crashes"; the others really extract
        return real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), jobs=3, spawn=one_bad) == rp.EXIT_FAILED
    _assert_rolled_back(root, files)


def test_a_corrupted_member_is_caught_by_the_worker(packed):
    root, files, _ = packed
    victim = "Lib/site-packages/pkg0/lib/big.dll"
    archive = root / rp.ARCHIVE_NAME
    with zipfile.ZipFile(archive) as zf:
        manifest = rp.read_manifest(zf)
        members = {i.filename: zf.read(i.filename) for i in zf.infolist()}
    # Same size, different bytes: the manifest SHA-256 no longer matches.
    members[victim] = bytes(b ^ 0xFF for b in members[victim])
    archive.unlink()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in members.items():
            zf.writestr(name, data)
    assert rp.read_manifest(zipfile.ZipFile(archive))["files"] == manifest["files"]
    assert rp.main(["unpack", str(root), "--jobs", "2"]) == rp.EXIT_FAILED
    _assert_rolled_back(root, files)


def test_a_hung_worker_times_out_and_rolls_back(packed):
    root, files, _ = packed
    hung = _FakeProc(0, hang=True)
    real_popen = subprocess.Popen
    calls = []

    def spawn(cmd, *a, **kw):
        calls.append(cmd)
        return hung if len(calls) == 1 else real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), jobs=2, timeout=2, spawn=spawn) == rp.EXIT_FAILED
    assert hung.killed
    _assert_rolled_back(root, files)


def test_a_worker_that_exits_0_without_finishing_is_caught(packed):
    """A worker terminated with exit code 0 (or a launcher returning 0
    without running it) leaves no completion record: the unpack fails."""
    root, files, _ = packed
    real_popen = subprocess.Popen
    calls = []

    def one_silent(cmd, *a, **kw):
        calls.append(cmd)
        if len(calls) == 2:
            return _FakeProc(0)
        return real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), jobs=3, spawn=one_silent) == rp.EXIT_FAILED
    _assert_rolled_back(root, files)
    assert not (root / rp.STATUS_DIR).exists()


def test_the_manifest_records_the_files_outside_the_archive(packed):
    root, _, _ = packed
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf:
        loose = {e["path"]: e for e in rp.read_manifest(zf)["loose"]}
    expected = {"Lib/site-packages/keep.zip"} | {f"Lib/site-packages/{n}" for n in rp.KEEP_LOOSE_NAMES}
    assert set(loose) == expected
    for rel, e in loose.items():
        data = (root / rel).read_bytes()
        assert e["size"] == len(data) and e["sha256"] == hashlib.sha256(data).hexdigest()


@pytest.mark.parametrize("damage", ["truncate", "flip", "delete"])
def test_a_damaged_embedded_zip_fails_unpack_before_extracting(packed, damage):
    root, files, _ = packed
    victim = root / "Lib/site-packages/keep.zip"
    data = victim.read_bytes()
    if damage == "truncate":
        victim.write_bytes(data[:-1])
    elif damage == "flip":
        victim.write_bytes(bytes([data[0] ^ 1]) + data[1:])
    else:
        victim.unlink()
    assert rp.main(["unpack", str(root), "--jobs", "2"]) == rp.EXIT_FAILED
    _assert_rolled_back(root, files)


def test_an_upper_case_zip_extension_fails_the_pack(tmp_path):
    root = tmp_path / "python-runtime"
    _make_runtime(root)
    (root / "Lib" / "site-packages" / "DATA.ZIP").write_bytes(b"x")
    with pytest.raises(rp.PayloadError, match="lower-case"):
        rp.pack(str(root))
    assert not (root / rp.ARCHIVE_NAME).exists()


def test_log_lines_with_unencodable_paths_do_not_fail_the_unpack(tmp_path):
    # stdout is a pipe in a cp1252 console session; a path the code page
    # cannot encode must not turn into a UnicodeEncodeError (exit 1).
    root = tmp_path / "Programs 中文 OMSAT-C"
    root.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON")}
    r = subprocess.run([sys.executable, "-I", "-B", str(SCRIPTS / "runtime_payload.py"), "unpack", str(root)],
                       capture_output=True, env=env, timeout=120)
    assert r.returncode == rp.EXIT_USAGE, r.stdout + r.stderr
    assert b"not found" in r.stdout


def test_spawn_failure_falls_back_to_in_process(packed):
    root, files, _ = packed

    def cannot_spawn(*a, **kw):
        raise OSError("process creation blocked")

    assert rp.unpack(str(root), jobs=4, spawn=cannot_spawn) == 0
    assert all((root / rel).read_bytes() == data for rel, data in files.items())


def test_missing_archive_is_an_error(tmp_path):
    (tmp_path / "rt").mkdir()
    assert rp.main(["unpack", str(tmp_path / "rt")]) == rp.EXIT_USAGE


def test_manifest_path_escape_is_refused(tmp_path):
    root = tmp_path / "rt"
    root.mkdir()
    entry = {"path": "../evil.txt", "size": 1, "sha256": hashlib.sha256(b"x").hexdigest()}
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME, "w") as zf:
        zf.writestr(rp.MANIFEST_MEMBER, json.dumps({"format": rp.FORMAT, "files": [entry], "loose": [],
                                                    "total_bytes": 1}))
        zf.writestr("../evil.txt", b"x")
    assert rp.main(["unpack", str(root), "--jobs", "1"]) == rp.EXIT_USAGE
    assert not (tmp_path / "evil.txt").exists()


def test_archive_member_not_in_manifest_is_refused(packed):
    root, files, _ = packed
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME, "a") as zf:
        zf.writestr("Lib/site-packages/smuggled.py", b"print('hi')")
    assert rp.main(["unpack", str(root), "--jobs", "2"]) == rp.EXIT_USAGE
    assert not (root / "Lib/site-packages/smuggled.py").exists()


def test_worker_exit_code_reaches_the_installer(packed):
    """End to end through the CLI the NSIS script calls: a worker that
    cannot write its file (a directory sits at the target path) makes the
    unpack process itself exit non-zero."""
    root, files, _ = packed
    blocker = root / "Lib/site-packages/pkg0/lib/big.dll"
    blocker.mkdir(parents=True)
    r = subprocess.run([sys.executable, "-I", "-B", str(SCRIPTS / "runtime_payload.py"), "unpack", str(root),
                        "--jobs", "2"], capture_output=True, text=True, timeout=300)
    assert r.returncode == rp.EXIT_FAILED, r.stdout + r.stderr
    assert "FAILED" in r.stderr and "removing the partially unpacked payload" in r.stdout
    assert blocker.is_dir()  # a directory is not a payload file: left alone
    assert not any((root / rel).is_file() for rel in files)
