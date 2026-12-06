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
  * paths in the manifest cannot escape the runtime root;
  * the build-time rollback list names every file and directory an unpack
    can create, and nothing else (the installer's rollback deletes only
    what it names, never recursively).
"""

import hashlib
import json
import os
import subprocess
import sys
import time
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
                                 rp.MANIFEST_MEMBER, "a/b.", "a /b", "a/b?", "a/<b>", "a\x01b", 'a/"b'])
def test_check_rel_path_rejects_escapes(bad):
    with pytest.raises(rp.PayloadError):
        rp.check_rel_path(bad)


# ----------------------------------------------------------------- pack ----


def test_pack_moves_only_the_payload(packed):
    root, files, stats = packed
    assert stats["files"] == len(files)
    left = _tree(root)
    assert set(left) == {"Scripts/python.exe", rp.ARCHIVE_NAME, rp.PACKED_MARKER, rp.ROLLBACK_LIST,
                         "Lib/site-packages/keep.zip",
                         *(f"Lib/site-packages/{n}" for n in rp.KEEP_LOOSE_NAMES)}
    marker = json.loads(left[rp.PACKED_MARKER])
    assert marker["installed_manifest"] == rp.INSTALLED_MANIFEST and marker["files"] == len(files)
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
                                                    "dirs": [], "total_bytes": 1}))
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
    """End to end through the CLI the NSIS script calls: a worker whose file
    does not match the manifest makes the unpack process itself exit 1, and
    the ownership marker stays for the installer's rollback."""
    root, files, _ = packed
    victim = "Lib/site-packages/pkg0/lib/big.dll"
    _rewrite_manifest(root, lambda m: next(e for e in m["files"] if e["path"] == victim).update(sha256="0" * 64))
    r = subprocess.run([sys.executable, "-I", "-B", str(SCRIPTS / "runtime_payload.py"), "unpack", str(root),
                        "--jobs", "2", "--owner-token", "RUN"], capture_output=True, text=True, timeout=300)
    assert r.returncode == rp.EXIT_FAILED, r.stdout + r.stderr
    assert "FAILED" in r.stderr and "removing the partially unpacked payload" in r.stdout
    assert not any((root / rel).exists() for rel in files)
    assert (root / rp.OWNED_MARKER).read_bytes() == "RUN".encode("utf-16-le")


def test_a_collision_reaches_the_installer_as_exit_4(packed):
    root, files, _ = packed
    blocker = root / "Lib/site-packages/pkg0/lib/big.dll"
    blocker.mkdir(parents=True)
    before = _tree(root)
    r = subprocess.run([sys.executable, "-I", "-B", str(SCRIPTS / "runtime_payload.py"), "unpack", str(root),
                        "--jobs", "2", "--owner-token", "RUN"], capture_output=True, text=True, timeout=300)
    assert r.returncode == rp.EXIT_COLLISION == 4, r.stdout + r.stderr
    assert "choose an empty folder or uninstall OMSAT-C first" in r.stdout
    assert _tree(root) == before and blocker.is_dir() and not (root / rp.OWNED_MARKER).exists()


# ------------------------------------------- review round 2 (PR #84) pins ----


def _rewrite_manifest(root: Path, edit, extra_members=None):
    """Re-write the archive with edit(manifest) applied (members unchanged
    unless extra_members adds some)."""
    archive = root / rp.ARCHIVE_NAME
    with zipfile.ZipFile(archive) as zf:
        manifest = json.loads(zf.read(rp.MANIFEST_MEMBER))
        members = {i.filename: zf.read(i.filename) for i in zf.infolist() if i.filename != rp.MANIFEST_MEMBER}
    edit(manifest)
    members.update(extra_members or {})
    archive.unlink()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(rp.MANIFEST_MEMBER, json.dumps(manifest))
        for name, data in members.items():
            zf.writestr(name, data)


def _entry(rel: str, data: bytes) -> dict:
    return {"path": rel, "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


@pytest.mark.parametrize("rel", ["Scripts/python.exe", "Lib/os.py", rp.INSTALLED_MANIFEST, rp.PACKED_MARKER,
                                 "Lib/site-packages/keep.zip", "Lib/site-packages/sub/other.ZIP",
                                 "Lib/site-packages/00-omsat-stdlib.pth", "Lib/site-packages/OMSAT-PURE-PACKAGES.PTH",
                                 "Lib/site-packagesX/a.py", "Lib/site-packages"])
def test_manifest_entries_are_confined_to_the_payload(packed, rel):
    """A crafted manifest cannot make the unpacker overwrite the interpreter,
    the loose files it has just verified, or its own bookkeeping."""
    root, _, _ = packed
    data = b"evil"
    before = (root / rel).read_bytes() if (root / rel).is_file() else None

    def add(m):
        m["files"].append(_entry(rel, data))
        m["total_bytes"] += len(data)

    _rewrite_manifest(root, add, {rel: data})
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf, pytest.raises(rp.PayloadError):
        rp.read_manifest(zf)
    assert rp.main(["unpack", str(root), "--jobs", "1"]) == rp.EXIT_USAGE
    if before is not None:
        assert (root / rel).read_bytes() == before


@pytest.mark.parametrize("rel", ["Scripts/python.exe", "Lib/site-packages/pkg0/x.py", rp.ARCHIVE_NAME])
def test_manifest_loose_entries_are_confined(packed, rel):
    root, _, _ = packed
    _rewrite_manifest(root, lambda m: m["loose"].append(_entry(rel, b"x")))
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf, pytest.raises(rp.PayloadError, match="loose entry"):
        rp.read_manifest(zf)


@pytest.mark.parametrize("edit, match", [
    (lambda m: m.update(total_bytes=m["total_bytes"] + 1), "total_bytes"),
    (lambda m: m.update(total_bytes=str(m["total_bytes"])), "total_bytes"),
    (lambda m: m.update(total_bytes=True), "total_bytes"),
    (lambda m: m.pop("total_bytes"), "total_bytes"),
    (lambda m: m["files"][0].update(size=True), "bad size"),
    (lambda m: m["files"][0].update(size=-1), "bad size"),
    (lambda m: m["files"][0].update(size=1.0), "bad size"),
    (lambda m: m.pop("dirs"), "empty directories"),
    (lambda m: m.update(dirs=["Scripts/new"]), "outside"),
    (lambda m: m.update(dirs=["Lib/site-packages/pkg0/sub0/mod0.py"]), "duplicate"),
])
def test_manifest_numbers_and_dirs_are_validated(packed, edit, match):
    root, _, _ = packed
    _rewrite_manifest(root, edit)
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf, pytest.raises(rp.PayloadError, match=match):
        rp.read_manifest(zf)
    assert rp.main(["unpack", str(root), "--jobs", "1"]) == rp.EXIT_USAGE


def test_empty_directories_are_recorded_and_recreated(tmp_path):
    root = tmp_path / "python-runtime"
    files = _make_runtime(root)
    sp = root / "Lib" / "site-packages"
    (sp / "pkg1" / "empty").mkdir()
    (sp / "hollow" / "deep" / "er").mkdir(parents=True)
    stats = rp.pack(str(root))
    assert stats["empty_dirs"] == 2
    assert not (sp / "hollow").exists() and not (sp / "pkg1" / "empty").exists()
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf:
        assert rp.read_manifest(zf)["dirs"] == ["Lib/site-packages/hollow/deep/er", "Lib/site-packages/pkg1/empty"]
    assert rp.main(["unpack", str(root), "--jobs", "2"]) == 0
    assert (sp / "pkg1" / "empty").is_dir() and (sp / "hollow" / "deep" / "er").is_dir()
    assert all((root / rel).read_bytes() == data for rel, data in files.items())


def test_a_failed_unpack_also_removes_the_empty_directories(tmp_path):
    root = tmp_path / "python-runtime"
    files = _make_runtime(root)
    (root / "Lib" / "site-packages" / "hollow" / "deep").mkdir(parents=True)
    rp.pack(str(root))
    real_popen = subprocess.Popen
    calls = []

    def one_bad(cmd, *a, **kw):
        calls.append(cmd)
        return _FakeProc(5) if len(calls) == 1 else real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), jobs=2, spawn=one_bad) == rp.EXIT_FAILED
    _assert_rolled_back(root, files)
    assert not (root / "Lib" / "site-packages" / "hollow").exists()


def test_check_done_markers_rejects_a_record_that_does_not_match_its_shard(tmp_path):
    files = [{"path": f"Lib/site-packages/f{i}", "size": 10 * i, "sha256": "0" * 64} for i in range(6)]
    shards = rp.assign_shards(files, 2)
    good = [{"k": k, "n": 2, "files": len(sh), "bytes": sum(e["size"] for e in sh)} for k, sh in enumerate(shards)]

    def write(recs):
        for k, rec in enumerate(recs):
            with open(rp.done_marker(str(tmp_path), k), "w", encoding="utf-8") as f:
                f.write(rec if isinstance(rec, str) else json.dumps(rec))

    write(good)
    assert rp.check_done_markers(str(tmp_path), shards) == []
    for bad in (dict(good[1], files=good[1]["files"] - 1), dict(good[1], bytes=good[1]["bytes"] + 1),
                dict(good[1], k=0), dict(good[1], n=3), [good[1]], "not json", {}):
        write([good[0], bad])
        problems = rp.check_done_markers(str(tmp_path), shards)
        assert len(problems) == 1 and problems[0].startswith("worker 2/2"), (bad, problems)


def test_a_worker_whose_completion_record_lies_is_caught(packed):
    """End to end: a 'worker' exits 0 and leaves a well-formed record that
    claims the wrong shard size - the unpack fails and rolls back."""
    root, files, _ = packed
    real_popen = subprocess.Popen
    calls = []

    def liar(cmd, *a, **kw):
        calls.append(cmd)
        if len(calls) == 1:
            status = cmd[cmd.index("--status-dir") + 1]
            k, n = int(cmd[cmd.index("_worker") + 2]), int(cmd[cmd.index("_worker") + 3])
            with open(rp.done_marker(status, k), "w", encoding="utf-8") as f:
                json.dump({"k": k, "n": n, "files": 1, "bytes": 1}, f)
            return _FakeProc(0)
        return real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), jobs=2, spawn=liar) == rp.EXIT_FAILED
    _assert_rolled_back(root, files)


def test_the_parent_rechecks_the_whole_tree_after_the_workers(packed):
    """A file removed after its worker vouched for it (e.g. quarantined a
    moment later) is caught by the parent's final pass."""
    root, files, _ = packed
    real_popen = subprocess.Popen
    victim = root / "Lib/site-packages/pkg0/lib/big.dll"

    class Proc:
        def __init__(self, inner):
            self.inner = inner

        def wait(self, timeout=None):
            rc = self.inner.wait(timeout)
            if victim.exists():
                victim.unlink()
            return rc

        def poll(self):
            return self.inner.poll()

        def kill(self):
            self.inner.kill()

    assert rp.unpack(str(root), jobs=2, spawn=lambda cmd, *a, **kw: Proc(real_popen(cmd, *a, **kw))) == rp.EXIT_FAILED
    _assert_rolled_back(root, files)


def test_the_in_process_fallback_honours_the_deadline(packed):
    root, files, _ = packed

    def cannot_spawn(*a, **kw):
        raise OSError("process creation blocked")

    assert rp.unpack(str(root), jobs=2, timeout=0, spawn=cannot_spawn) == rp.EXIT_FAILED
    _assert_rolled_back(root, files)


def test_extract_shard_stops_at_the_deadline(packed, tmp_path):
    root, _, _ = packed
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf:
        shard = rp.read_manifest(zf)["files"]
    with pytest.raises(rp.PayloadError, match="deadline"):
        rp.extract_shard(str(root), str(root / rp.ARCHIVE_NAME), shard, deadline=time.monotonic() - 1)


def test_a_leftover_installed_manifest_is_a_collision_and_is_left_alone(packed):
    # A manifest left by an earlier install must not vouch for this run, and
    # it is not this run's file either: refuse, touch nothing.
    root, files, _ = packed
    before = _tree(root)
    (root / rp.INSTALLED_MANIFEST).write_text("{}")
    spawned = []
    assert rp.unpack(str(root), jobs=1, spawn=lambda *a, **kw: spawned.append(a)) == rp.EXIT_COLLISION
    assert not spawned
    assert _tree(root) == {**before, rp.INSTALLED_MANIFEST: b"{}"}


def test_an_unusable_archive_touches_nothing(packed):
    root, _, _ = packed
    (root / rp.INSTALLED_MANIFEST).write_text("{}")  # not ours: stays
    (root / rp.ARCHIVE_NAME).write_bytes(b"not a zip")
    before = _tree(root)
    assert rp.unpack(str(root), jobs=1) == rp.EXIT_USAGE
    assert _tree(root) == before


def test_a_failure_to_write_the_installed_manifest_rolls_the_unpack_back(packed, monkeypatch):
    # Everything extracted and verified, then the manifest cannot be written
    # (disk full): exit 1 with the payload removed and no partial manifest,
    # never a traceback that leaves the extracted files behind.
    root, files, _ = packed
    real_dump = rp.json.dump

    def dump(obj, f, *args, **kwargs):
        if isinstance(obj, dict) and "files" in obj and "total_bytes" in obj:
            f.write("{")
            raise OSError(28, "No space left on device")
        return real_dump(obj, f, *args, **kwargs)

    monkeypatch.setattr(rp.json, "dump", dump)
    assert rp.unpack(str(root), jobs=2) == rp.EXIT_FAILED
    tree = _tree(root)
    assert rp.INSTALLED_MANIFEST not in tree
    assert not any(rel in tree for rel in files if rel.startswith("Lib/site-packages/pkg"))
    assert rp.ARCHIVE_NAME in tree  # kept: the installer rolls back the whole runtime


def _read_rollback_list(root: Path) -> list[str]:
    data = (root / rp.ROLLBACK_LIST).read_bytes()
    assert not data.startswith(b"\xff\xfe")  # no BOM: NSIS FileReadUTF16LE reads it as text
    text = data.decode("utf-16-le")
    assert text.endswith("\r\n") and "\n" not in text.replace("\r\n", "")
    return text[:-2].split("\r\n")


def _owned(root: Path, token: str) -> bool:
    """build/installer.nsh omsatRemoveListed's ownership test: the marker is
    a readable file whose content is exactly this run's token."""
    try:
        return (root / rp.OWNED_MARKER).read_bytes().decode("utf-16-le") == token
    except (OSError, UnicodeDecodeError):
        return False


def _apply_rollback_list(root: Path, lines: list[str], token: str) -> None:
    """What build/installer.nsh omsatRemoveListed does: Delete each "I"
    entry; only when the marker holds this run's token, Delete each "F" and
    non-recursively RMDir each "D" entry; in order; failures ignored."""
    owned = _owned(root, token)
    for line in lines:
        kind, rel = line[:2], line[2:]
        path = root.joinpath(*rel.split("\\"))
        if kind == "I " or (owned and kind == "F "):
            if path.is_file():
                path.unlink()
        elif owned and kind == "D ":
            try:
                path.rmdir()
            except OSError:
                pass


def test_pack_writes_a_rollback_list_of_everything_an_unpack_can_create(packed):
    root, files, _ = packed
    lines = _read_rollback_list(root)
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf:
        manifest = rp.read_manifest(zf)
    assert lines == rp.rollback_entries(manifest)
    kinds = [line[:2] for line in lines]
    order = {"I ": 0, "F ": 1, "D ": 2}
    assert set(kinds) == set(order) and kinds == sorted(kinds, key=order.get)
    by_kind = {k: [line[2:].replace("\\", "/") for line in lines if line[:2] == k] for k in order}
    for rel in sum(by_kind.values(), []):
        rp.check_rel_path(rel)
    # I: what the installer itself writes outside the app archive
    assert set(by_kind["I "]) == {e["path"] for e in manifest["loose"]} | {rp.ARCHIVE_NAME}
    # F: everything the unpack can write, and nothing else
    expected = {e["path"] for e in manifest["files"]} | {rp.INSTALLED_MANIFEST, rp.OWNED_MARKER}
    expected |= {f"{rp.STATUS_DIR}/{os.path.basename(rp.done_marker('x', k))}" for k in range(rp.DEFAULT_MAX_JOBS)}
    assert set(by_kind["F "]) == expected and len(by_kind["F "]) == len(expected)
    # D: deepest first; every directory the unpack creates; none that ships
    dirs = by_kind["D "]
    assert [d.count("/") for d in dirs] == sorted((d.count("/") for d in dirs), reverse=True)
    for rel in (e["path"] for e in manifest["files"]):
        d = rel.rsplit("/", 1)[0]
        while d != "Lib/site-packages":
            assert d in dirs, d
            d = d.rsplit("/", 1)[0]
    assert "Lib" not in dirs and "Lib/site-packages" not in dirs and rp.STATUS_DIR in dirs
    # The core runtime and the list itself come from the app archive.
    assert not {"Scripts/python.exe", rp.PACKED_MARKER, rp.ROLLBACK_LIST} & set(sum(by_kind.values(), []))


def test_created_dirs_leave_out_directories_that_ship_with_a_loose_file():
    manifest = {"files": [{"path": "Lib/site-packages/a/b/c.py"}, {"path": "Lib/site-packages/z/data/y.py"},
                          {"path": "Lib/site-packages/top.py"}],
                "dirs": ["Lib/site-packages/e/empty"],
                "loose": [{"path": "Lib/site-packages/z/data/x.zip"}, {"path": "Lib/python311-stdlib.zip"}]}
    assert rp.created_dirs(manifest) == ["Lib/site-packages/a/b", "Lib/site-packages/e/empty",
                                         "Lib/site-packages/a", "Lib/site-packages/e"]


def test_a_freshly_packed_runtime_has_no_collisions(packed):
    root, _, _ = packed
    with zipfile.ZipFile(root / rp.ARCHIVE_NAME) as zf:
        assert rp.collisions(str(root), rp.read_manifest(zf)) == []


@pytest.mark.parametrize("plant", ["file", "dir", "created_dir", "status_dir", "marker", "installed_manifest"])
def test_any_existing_output_path_stops_the_unpack_before_it_writes_anything(packed, plant, capsys):
    root, files, _ = packed
    target = {
        "file": "Lib/site-packages/pkg0/sub0/mod0.py",
        "dir": "Lib/site-packages/pkg1/sub1/mod1.py",
        "created_dir": "Lib/site-packages/pkg2",
        "status_dir": rp.STATUS_DIR,
        "marker": rp.OWNED_MARKER,
        "installed_manifest": rp.INSTALLED_MANIFEST,
    }[plant]
    path = root / target
    if plant in ("dir", "created_dir", "status_dir"):
        path.mkdir(parents=True)
        (path / "user.txt").write_text("user")
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("user")
    before = _tree(root)
    spawned = []
    rc = rp.unpack(str(root), jobs=2, spawn=lambda *a, **kw: spawned.append(a), owner_token="T")
    assert rc == rp.EXIT_COLLISION == 4 and not spawned
    assert _tree(root) == before  # nothing written, nothing removed
    out = capsys.readouterr().out
    assert "already contains OMSAT-C runtime files" in out and target in out
    assert "choose an empty folder or uninstall OMSAT-C first" in out
    # ...and the installer's rollback, finding no marker of this run, keeps it
    _apply_rollback_list(root, _read_rollback_list(root), "T")
    assert path.exists() and _tree(root).get(target if plant not in ("dir", "created_dir", "status_dir")
                                             else f"{target}/user.txt") == b"user"


def test_the_marker_holds_the_token_before_any_worker_starts_and_goes_on_success(packed):
    root, _, _ = packed
    seen = []
    real_popen = subprocess.Popen

    def spy(cmd, *a, **kw):
        seen.append((root / rp.OWNED_MARKER).read_bytes())
        return real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), jobs=2, spawn=spy, owner_token="C:\\T\\nsü1.tmp") == 0
    assert seen and set(seen) == {"C:\\T\\nsü1.tmp".encode("utf-16-le")}
    assert not (root / rp.OWNED_MARKER).exists()


def test_the_marker_stays_when_the_unpack_fails(packed):
    root, _, _ = packed
    assert rp.unpack(str(root), jobs=1, spawn=lambda *a, **kw: _FakeProc(9), owner_token="T") == rp.EXIT_FAILED
    assert _owned(root, "T")


def test_the_cli_passes_the_owner_token(packed, monkeypatch):
    root, _, _ = packed
    got = {}
    monkeypatch.setattr(rp, "unpack", lambda *a, **kw: got.update(kw) or 0)
    assert rp.main(["unpack", str(root), "--owner-token", "X"]) == 0
    assert got["owner_token"] == "X"


def test_the_rollback_list_removes_every_unpacked_file_and_no_user_file(packed):
    """The R1 rollback, in miniature, after an unpack that wrote everything
    and then failed late (plus the leftovers a killed unpacker can leave):
    the marker holds this run's token, so applying the list removes
    everything the unpack wrote, keeps every file it did not write - inside
    the payload directory too - and removes a directory only when empty."""
    root, files, _ = packed
    assert rp.unpack(str(root), jobs=2, keep_archive=True) == 0
    rp.write_owned_marker(str(root), "RUN")  # as a failed or killed run leaves it
    status = root / rp.STATUS_DIR
    status.mkdir()
    (status / "done-1.json").write_text("{}")
    user = {
        "notes.txt": b"user file in python-runtime",
        "Lib/site-packages/keep.txt": b"user file in site-packages",
        "Lib/site-packages/pkg0/sub0/user-notes.txt": b"user file inside a payload package",
    }
    for rel, data in user.items():
        (root / rel).write_bytes(data)
    _apply_rollback_list(root, _read_rollback_list(root), "RUN")
    left = _tree(root)
    core = {"Scripts/python.exe", rp.PACKED_MARKER, rp.ROLLBACK_LIST}  # removed via $PLUGINSDIR\7z-out
    assert set(left) == set(user) | core, sorted(set(left) - set(user) - core)
    for rel, data in user.items():
        assert left[rel] == data
    assert (root / "Lib/site-packages/pkg0/sub0").is_dir()  # still holds a user file
    assert not (root / "Lib/site-packages/pkg1").exists()  # emptied, so removed
    assert not status.exists()


@pytest.mark.parametrize("marker", [None, "other-run", "directory"])
def test_without_this_runs_marker_the_rollback_removes_only_installer_written_files(packed, marker):
    # The unpacker never ran, refused, or failed before its marker: a file at
    # a payload path is not ours, whatever its name. Only the "I" files go.
    # Same with a marker holding another run's token, or a directory there.
    root, files, _ = packed
    user_payload = root / "Lib/site-packages/pkg0/sub0/mod0.py"
    user_payload.parent.mkdir(parents=True, exist_ok=True)
    user_payload.write_bytes(b"user copy")
    (root / rp.INSTALLED_MANIFEST).write_bytes(b"user manifest")
    if marker == "other-run":
        rp.write_owned_marker(str(root), "OTHER")
    elif marker == "directory":
        (root / rp.OWNED_MARKER).mkdir()
    _apply_rollback_list(root, _read_rollback_list(root), "RUN")
    left = _tree(root)
    assert left["Lib/site-packages/pkg0/sub0/mod0.py"] == b"user copy"
    assert left[rp.INSTALLED_MANIFEST] == b"user manifest"
    assert (root / rp.OWNED_MARKER).exists() == (marker is not None)
    gone = {rp.ARCHIVE_NAME, "Lib/site-packages/keep.zip"} | {f"Lib/site-packages/{n}" for n in rp.KEEP_LOOSE_NAMES}
    assert not gone & set(left)


def test_unpack_gives_each_worker_a_pipe_whose_end_tells_it_the_parent_is_gone(packed):
    root, _, _ = packed
    seen = []
    real_popen = subprocess.Popen

    def spy(cmd, *a, **kw):
        seen.append((cmd, kw))
        return real_popen(cmd, *a, **kw)

    assert rp.unpack(str(root), jobs=2, spawn=spy) == 0
    assert len(seen) == 2
    for cmd, kw in seen:
        assert "--parent-pipe" in cmd and kw.get("stdin") is subprocess.PIPE


def test_a_worker_exits_when_its_parent_pipe_closes(packed, tmp_path):
    # The installer's nsExec /TIMEOUT terminates only the unpacker; its
    # workers must not keep writing into a tree that is being rolled back.
    # Here the worker blocks in the trace barrier (it waits up to 60 s for a
    # peer that never starts) until its parent's end of the pipe closes.
    root, _, _ = packed
    trace = tmp_path / "trace"
    trace.mkdir()
    cmd = rp.worker_command(str(root), 0, 2, str(trace), None, parent_pipe=True)
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 30
        while not (trace / "started-0").exists():
            assert time.monotonic() < deadline and proc.poll() is None, "worker did not start"
            time.sleep(0.05)
        t0 = time.monotonic()
        proc.stdin.close()
        rc = proc.wait(timeout=15)
        assert rc == rp.EXIT_WORKER and time.monotonic() - t0 < 15
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_a_worker_without_parent_pipe_ignores_its_stdin(packed, tmp_path):
    # Only workers started by unpack watch their stdin: a worker run by hand
    # with stdin at end-of-file still does its job.
    root, files, _ = packed
    status = tmp_path / "status"
    status.mkdir()
    cmd = rp.worker_command(str(root), 0, 1, None, str(status))
    assert "--parent-pipe" not in cmd
    assert subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=120).returncode == 0
    assert (status / "done-0.json").exists()


def test_unpack_clears_only_its_own_markers_from_the_status_directory(packed):
    # The status directory is the unpack's own (the preflight proved it did
    # not exist); it is cleared marker by marker, never recursively.
    root, _, _ = packed
    assert rp.unpack(str(root), jobs=2) == 0
    assert not (root / rp.STATUS_DIR).exists()
    status = root / "elsewhere"
    status.mkdir()
    (status / "done-0.json").write_text("{}")
    (status / "not-ours.txt").write_text("keep")
    rp.clear_status_dir(str(status), 1)
    assert sorted(x.name for x in status.iterdir()) == ["not-ours.txt"]


def test_a_worker_failure_is_reported_as_exit_1_not_3(packed):
    """The docstring's exit-code contract: a _worker exits 3; unpack exits 1."""
    root, _, _ = packed
    assert rp.unpack(str(root), jobs=1, spawn=lambda *a, **kw: _FakeProc(rp.EXIT_WORKER)) == rp.EXIT_FAILED
    assert rp.EXIT_FAILED == 1 and rp.EXIT_WORKER == 3


def test_a_symlinked_payload_entry_fails_the_pack(tmp_path):
    root = tmp_path / "python-runtime"
    _make_runtime(root)
    target = tmp_path / "outside.txt"
    target.write_text("x")
    try:
        os.symlink(target, root / "Lib" / "site-packages" / "link.txt")
    except (OSError, NotImplementedError):
        pytest.skip("cannot create symlinks here")
    with pytest.raises(rp.PayloadError, match="symlink"):
        rp.pack(str(root))


@pytest.mark.skipif(os.name != "nt", reason="junctions are a Windows feature")
def test_a_junction_in_the_payload_fails_the_pack(tmp_path):
    import _winapi
    root = tmp_path / "python-runtime"
    _make_runtime(root)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("x")
    junction = root / "Lib" / "site-packages" / "pkg1" / "jn"
    _winapi.CreateJunction(str(outside), str(junction))
    assert not os.path.islink(junction)  # what the old check relied on
    assert rp.is_link_or_junction(str(junction))
    with pytest.raises(rp.PayloadError, match="junction"):
        rp.pack(str(root))
    assert not (root / rp.ARCHIVE_NAME).exists()
