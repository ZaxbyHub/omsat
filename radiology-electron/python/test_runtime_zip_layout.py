"""scripts/runtime_zip_layout.py: the bundled runtime's zipped stdlib and
pure-Python packages (install-speed design).

Unit tests pin the selection rules, the .pth line, which stdlib entries
stay loose and what verify() reports. The Windows-only
integration test builds a runtime from the interpreter running pytest (the
same python.exe/DLL/Lib layout bundle-python.js produces), zips it, and
proves - with PATH reduced to System32 and no PYTHON* variables - that the
standard library imports from the archive as precompiled .pyc, that nothing
that imported before the move stopped importing, that the interpreter starts
cleanly, and that the install-time unpacker runs on that interpreter.
"""

import importlib
import importlib.machinery
import json
import os
import shutil
import subprocess
import sys
import types
import zipfile
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parent.parent / "scripts"
sys.path.insert(0, str(SCRIPTS))
import runtime_payload as rp  # noqa: E402
import runtime_zip_layout as rzl  # noqa: E402


def _write(path: Path, text: str = "x = 1\n") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


# ------------------------------------------------------------- selection ----


def test_select_pure_applies_every_rule(tmp_path):
    sp = tmp_path / "site-packages"
    _write(sp / "purepkg" / "__init__.py")
    _write(sp / "purepkg" / "sub" / "__init__.py")
    _write(sp / "purepkg" / "sub" / "m.py")
    _write(sp / "purepkg" / "py.typed", "")
    _write(sp / "single.py")
    _write(sp / "native" / "__init__.py")
    _write(sp / "native" / "_ext.cp311-win_amd64.pyd", "MZ")
    _write(sp / "withdata" / "__init__.py")
    _write(sp / "withdata" / "table.json", "{}")
    _write(sp / "fileuser" / "__init__.py", "import os\nHERE = os.path.dirname(__file__)\n")
    _write(sp / "pathuser" / "__init__.py", "import pkgutil\n__path__ = pkgutil.extend_path(__path__, __name__)\n")
    _write(sp / "resuser" / "__init__.py", "import importlib.resources\n")
    _write(sp / "sneaky.py", "import os\nDLL = os.path.join(os.path.dirname(__file__), 'x.dll')\n")
    _write(sp / "hooked" / "__init__.py")
    _write(sp / "hook.pth", "import hooked; hooked.go()\n")
    _write(sp / "namespace" / "only.py")  # no __init__.py: a namespace package
    _write(sp / "purepkg-1.0.dist-info" / "METADATA", "Name: purepkg\n")
    selected, rejected = rzl.select_pure(str(sp))
    assert selected == ["purepkg", "single.py"]
    assert "non-Python file" in rejected["native"]
    assert "non-Python file" in rejected["withdata"]
    assert "__file__" in rejected["fileuser"]
    assert "__path__" in rejected["pathuser"]
    assert "importlib.resources" in rejected["resuser"]
    assert "__file__" in rejected["sneaky.py"]
    assert rejected["hooked"] == "imported by a .pth file"
    assert rejected["namespace"] == "not a regular package"
    assert not any(k.endswith(".dist-info") for k in rejected)


def test_layout_pth_files_are_ignored_when_reading_pth_imports(tmp_path):
    sp = tmp_path / "site-packages"
    _write(sp / rzl.STDLIB_PTH, rzl.stdlib_pth_line("python3x-stdlib.zip"))
    assert "lib" not in rzl.pth_imported_names(str(sp))


# --------------------------------------------------------------- pth line ----


def _exec_like_site(line):
    # site.addpackage exec()s an import line inside a function, so names it
    # binds are function locals that a generator expression could not see.
    def addpackage():
        exec(line)
    addpackage()


def test_stdlib_pth_line_inserts_the_archive_right_after_lib(tmp_path, monkeypatch):
    root = str(tmp_path)
    lib = os.path.join(root, "Lib")
    zp = os.path.join(lib, "python3x-stdlib.zip")
    line = rzl.stdlib_pth_line("python3x-stdlib.zip")
    assert line.startswith("import ") and line.count("\n") == 1 and line.endswith("\n")
    monkeypatch.setattr(sys, "prefix", root)
    monkeypatch.setattr(sys, "path", ["", os.path.join(root, "DLLs"), lib, os.path.join(lib, "site-packages")])
    _exec_like_site(line)
    assert sys.path[3] == zp and sys.path[2] == lib
    _exec_like_site(line)  # idempotent
    assert sys.path.count(zp) == 1
    monkeypatch.setattr(sys, "path", ["", "elsewhere"])
    _exec_like_site(line)
    assert sys.path[-1] == zp  # Lib/ absent: appended, never an exception


def test_stdlib_pth_line_matches_paths_the_way_the_platform_does(tmp_path, monkeypatch):
    # The line compares with os.path.normcase: case-insensitive on Windows
    # (sys.path may spell Lib/ in another case), exact on POSIX (a
    # differently-cased directory is a different directory there).
    root = str(tmp_path)
    lib = os.path.join(root, "Lib")
    zp = os.path.join(lib, "python3x-stdlib.zip")
    other_case = lib.upper()
    monkeypatch.setattr(sys, "prefix", root)
    monkeypatch.setattr(sys, "path", ["", other_case, os.path.join(lib, "site-packages")])
    _exec_like_site(rzl.stdlib_pth_line("python3x-stdlib.zip"))
    if os.name == "nt":
        assert sys.path == ["", other_case, zp, os.path.join(lib, "site-packages")]
    else:
        assert sys.path == ["", other_case, os.path.join(lib, "site-packages"), zp]
    monkeypatch.setattr(sys, "path", ["", lib, zp.upper()])
    _exec_like_site(rzl.stdlib_pth_line("python3x-stdlib.zip"))
    # Windows: the archive is already there (other case), nothing added;
    # POSIX: it is not, so it goes in right after Lib/.
    assert sys.path.count(zp) == (0 if os.name == "nt" else 1)


def test_census_comparison_reports_only_losses():
    before = {"ok": ["a", "b", "c"], "failed": {}}
    after = {"ok": ["a", "c", "d"], "failed": {"b": "ImportError"}}
    assert rzl.compare_census(before, after) == ["b"]


# ------------------------------------------------------- loose entries ----


def test_loose_stdlib_entries_keep_the_startup_and_frozen_sources(tmp_path):
    lib = tmp_path / "Lib"
    for f in ("os.py", "site.py", "codecs.py", "abc.py", "json/__init__.py", "importlib/__init__.py",
              "importlib/util.py", "encodings/__init__.py", "encodings/utf_8.py", "lib2to3/__init__.py",
              "email/__init__.py", "stat.py", "site-packages/thing.py", "site-packages/sneaky/__init__.py"):
        _write(lib / f)
    frozen = {"codecs": "codecs", "_frozen_importlib": "importlib._bootstrap", "importlib.util": "importlib.util",
              "__hello__": "__hello__", "os.path": "posixpath"}  # no Lib/__hello__.py, no posixpath.py here
    startup = [str(lib / "stat.py"), str(lib / "encodings" / "utf_8.py"), "",
               str(lib / "site-packages" / "thing.py"), str(tmp_path / "elsewhere" / "x.py")]
    loose = rzl.loose_stdlib_entries(str(lib), frozen, startup)
    assert loose == {"os.py", "site.py", "encodings", "lib2to3", "codecs.py", "importlib", "stat.py"}
    # json, email and abc.py are neither frozen here nor loaded at startup: they move.


def test_frozen_module_origins_map_aliases_to_their_source():
    origins = rzl.frozen_module_origins()
    if sys.version_info < (3, 11):
        assert origins == {}
        return
    assert origins["_frozen_importlib"] == "importlib._bootstrap"
    assert origins["codecs"] == "codecs" and origins["site"] == "site"
    assert all(not o.startswith("<") for o in origins.values())


def test_startup_module_files_lists_what_a_plain_start_loads():
    files = rzl.startup_module_files()
    assert any(os.path.basename(f) == "__init__.py" and os.path.basename(os.path.dirname(f)) == "encodings"
               for f in files)
    assert not any(os.path.basename(f) == "json" or f.endswith(os.sep + "json" + os.sep + "__init__.py")
                   for f in files)  # the probe's own import of json is not counted


# --------------------------------------------------------------- verify ----


def _verify_fixture(tmp_path, monkeypatch, tag, *, std_pyc=True):
    """A runtime root whose archives hold unique test modules, with sys.prefix
    and sys.path set the way the .pth files set them."""
    root = tmp_path / "rt"
    lib = root / "Lib"
    sp = lib / "site-packages"
    _write(lib / "os.py", "")
    src = tmp_path / "src"
    _write(src / f"omsat_std_{tag}.py", "V = 1\n")
    _write(src / f"omsat_stdpkg_{tag}" / "__init__.py", "")
    _write(src / f"omsat_stdpkg_{tag}" / "sub.py", "W = 2\n")
    _write(src / f"omsat_pure_{tag}" / "__init__.py", "P = 3\n")
    std_zip = lib / rzl.stdlib_zip_name()
    members = [(str(src / f"omsat_std_{tag}.py"), f"omsat_std_{tag}.py"),
               (str(src / f"omsat_stdpkg_{tag}" / "__init__.py"), f"omsat_stdpkg_{tag}/__init__.py"),
               (str(src / f"omsat_stdpkg_{tag}" / "sub.py"), f"omsat_stdpkg_{tag}/sub.py")]
    if std_pyc:
        rzl.write_zip(str(std_zip), members)
    else:  # sources only: imports have to compile them
        with zipfile.ZipFile(std_zip, "w") as zf:
            for f, arc in members:
                zf.write(f, arc)
    sp.mkdir(parents=True, exist_ok=True)
    rzl.write_zip(str(sp / rzl.PURE_ZIP), [(str(src / f"omsat_pure_{tag}" / "__init__.py"),
                                            f"omsat_pure_{tag}/__init__.py")])
    monkeypatch.setattr(sys, "prefix", str(root))
    monkeypatch.setattr(sys, "path", [str(lib), str(std_zip), str(sp), str(sp / rzl.PURE_ZIP)])
    for name in [n for n in sys.modules if n.endswith("_" + tag) or ("_" + tag + ".") in n]:
        monkeypatch.delitem(sys.modules, name)
    importlib.invalidate_caches()
    return root, f"omsat_pure_{tag}"


def test_verify_accepts_modules_loaded_from_their_archives(tmp_path, monkeypatch):
    root, pure = _verify_fixture(tmp_path, monkeypatch, "ok")
    stats = {}
    assert rzl.verify(str(root), [pure], frozen={}, stats=stats) == []
    assert stats[rzl.stdlib_zip_name()] == 3 and stats[rzl.PURE_ZIP] == 1


def test_verify_reports_a_loose_copy_that_shadows_the_archive(tmp_path, monkeypatch):
    root, pure = _verify_fixture(tmp_path, monkeypatch, "shadow")
    _write(root / "Lib" / "omsat_stdpkg_shadow" / "__init__.py", "")  # Lib/ precedes the archive
    _write(root / "Lib" / "omsat_stdpkg_shadow" / "sub.py", "W = 2\n")
    monkeypatch.setattr(sys, "dont_write_bytecode", True)
    problems = rzl.verify(str(root), [pure], frozen={})
    assert any(p.startswith("omsat_stdpkg_shadow loaded from") and "not from" in p for p in problems), problems
    assert any(p.startswith("omsat_stdpkg_shadow.sub loaded from") for p in problems), problems
    assert not any(p.startswith("omsat_std_shadow ") for p in problems)  # the untouched module is fine


def test_verify_reports_modules_compiled_from_source(tmp_path, monkeypatch):
    root, pure = _verify_fixture(tmp_path, monkeypatch, "nopyc", std_pyc=False)
    problems = rzl.verify(str(root), [pure], frozen={})
    assert sum("was compiled from source" in p for p in problems) == 3, problems
    assert any("no module of" in p for p in problems)


def test_verify_never_passes_an_archive_none_of_whose_modules_imports(tmp_path, monkeypatch):
    # Modules that fail to import are left to the census, so without this
    # guard an archive whose every module fails here would pass vacuously.
    root, pure = _verify_fixture(tmp_path, monkeypatch, "vacuous")

    def importer(name):
        if name.startswith("omsat_std"):
            raise ImportError(name)
        return importlib.import_module(name)

    stats = {}
    problems = rzl.verify(str(root), [pure], frozen={}, importer=importer, stats=stats)
    assert problems == [f"no module of {root / 'Lib' / rzl.stdlib_zip_name()} was loaded from it"], problems
    assert stats[rzl.stdlib_zip_name()] == 0 and stats[rzl.PURE_ZIP] == 1


def test_verify_reports_layout_and_path_problems(tmp_path, monkeypatch):
    root, pure = _verify_fixture(tmp_path, monkeypatch, "layout")
    (root / "Lib" / "os.py").unlink()
    lib, std_zip, sp, pure_zip = sys.path
    monkeypatch.setattr(sys, "path", [std_zip, lib, sp, pure_zip])  # archive BEFORE Lib/
    problems = rzl.verify(str(root), [pure, "omsat_missing_pkg_layout"], frozen={})
    assert any("missing stdlib landmark" in p for p in problems)
    assert any("not on sys.path directly after Lib/" in p for p in problems)
    assert any("import omsat_missing_pkg_layout failed" in p for p in problems)
    monkeypatch.setattr(sys, "prefix", str(tmp_path / "elsewhere"))
    assert any("sys.prefix is" in p for p in rzl.verify(str(root), [pure], frozen={}))


def test_verify_reports_missing_archives(tmp_path, monkeypatch):
    root, pure = _verify_fixture(tmp_path, monkeypatch, "noarc")
    (root / "Lib" / rzl.stdlib_zip_name()).unlink()
    (root / "Lib" / "site-packages" / rzl.PURE_ZIP).unlink()
    problems = rzl.verify(str(root), [pure], frozen={})
    assert sum("missing archive" in p for p in problems) == 2, problems


def test_verify_reports_a_frozen_module_whose_file_is_gone(tmp_path, monkeypatch):
    root, pure = _verify_fixture(tmp_path, monkeypatch, "frozen")
    gone = types.ModuleType("omsat_frozen_like")
    gone.__file__ = str(root / "Lib" / "omsat_frozen_like.py")
    present = types.ModuleType("omsat_frozen_ok")
    present.__file__ = str(root / "Lib" / "os.py")

    def importer(name):
        return {"omsat_frozen_like": gone, "omsat_frozen_ok": present}.get(name) or importlib.import_module(name)

    problems = rzl.verify(str(root), [pure], frozen={"omsat_frozen_like": "x", "omsat_frozen_ok": "y",
                                                       "__hello__": "__hello__"}, importer=importer)
    assert problems == [f"frozen module omsat_frozen_like has __file__ {gone.__file__}, which does not exist"]


def test_verify_reports_a_frozen_module_whose_source_was_archived(tmp_path, monkeypatch):
    root, pure = _verify_fixture(tmp_path, monkeypatch, "frzarc")
    frozen_like = types.ModuleType("omsat_std_frzarc")
    frozen_like.__spec__ = importlib.machinery.ModuleSpec("omsat_std_frzarc", importlib.machinery.FrozenImporter)

    def importer(name):
        return frozen_like if name == "omsat_std_frzarc" else importlib.import_module(name)

    problems = rzl.verify(str(root), [pure], frozen={}, importer=importer)
    assert len(problems) == 1 and problems[0].startswith("omsat_std_frzarc is frozen, but its source was moved")


def test_verify_skips_modules_a_meta_path_finder_serves(tmp_path, monkeypatch):
    # setuptools' distutils-precedence.pth serves setuptools._distutils as
    # `distutils` from a meta-path finder, before and after the move alike.
    root, pure = _verify_fixture(tmp_path, monkeypatch, "meta")
    stand_in = types.ModuleType("omsat_stdpkg_meta")
    stand_in.__spec__ = importlib.machinery.ModuleSpec("omsat_stdpkg_meta", loader=object())
    stand_in.__file__ = str(tmp_path / "elsewhere.py")

    def importer(name):
        if name.startswith("omsat_stdpkg_meta"):
            return stand_in
        return importlib.import_module(name)

    stats = {}
    assert rzl.verify(str(root), [pure], frozen={}, importer=importer, stats=stats) == []
    assert stats[rzl.stdlib_zip_name() + " (redirected by a meta-path finder)"] == ["omsat_stdpkg_meta"]
    assert stats[rzl.stdlib_zip_name()] == 1  # omsat_std_meta only; the package's submodule is skipped


# ------------------------------------------------------------ integration ----


def _host_home() -> Path:
    return Path(sys.base_prefix)


def _scrubbed_env() -> dict:
    sysroot = os.environ.get("SystemRoot", r"C:\Windows")
    return {"SystemRoot": sysroot, "WINDIR": sysroot, "PATH": os.path.join(sysroot, "System32"),
            "TEMP": os.environ.get("TEMP", ""), "TMP": os.environ.get("TMP", ""),
            "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1"}


def _build_runtime(root: Path) -> Path:
    """The bundle-python.js layout, from the interpreter running the tests:
    Scripts/ (python.exe + DLLs), DLLs/, Lib/ (+ empty site-packages)."""
    home = _host_home()
    tag = f"python{sys.version_info.major}{sys.version_info.minor}"
    (root / "Scripts").mkdir(parents=True)
    for name in ("python.exe", f"{tag}.dll", "python3.dll", "vcruntime140.dll", "vcruntime140_1.dll"):
        if (home / name).exists():
            shutil.copy2(home / name, root / "Scripts" / name)
    shutil.copytree(home / "DLLs", root / "DLLs")
    shutil.copytree(home / "Lib", root / "Lib",
                    ignore=shutil.ignore_patterns("site-packages", "__pycache__", "*.pyc"))
    (root / "Lib" / "site-packages").mkdir()
    # one pure package that must move into the pure archive
    _write(root / "Lib" / "site-packages" / "omsatpure" / "__init__.py", "VALUE = 42\n")
    return root / "Scripts" / "python.exe"


def _py(exe: Path, *args, check=True):
    r = subprocess.run([str(exe), *map(str, args)], env=_scrubbed_env(), capture_output=True, text=True,
                       timeout=900)
    if check:
        assert r.returncode == 0, f"{args}: rc={r.returncode}\n{r.stdout[-3000:]}\n{r.stderr[-3000:]}"
    return r


@pytest.mark.skipif(os.name != "nt", reason="the bundled runtime layout is Windows-only")
@pytest.mark.skipif(not (_host_home() / "DLLs").is_dir() or not (_host_home() / "Lib" / "os.py").is_file(),
                    reason="needs a standard CPython Windows install layout (DLLs/, Lib/os.py)")
def test_zipped_stdlib_imports_with_system32_only_path(tmp_path):
    root = tmp_path / "python-runtime"
    exe = _build_runtime(root)
    tool = SCRIPTS / "runtime_zip_layout.py"
    before = tmp_path / "before.json"
    after = tmp_path / "after.json"

    _py(exe, "-I", "-B", tool, "census", before, "--packages", "omsatpure")
    summary = tmp_path / "summary.json"
    _py(exe, "-I", "-S", "-B", tool, "apply", root, "--summary", summary)
    s = json.loads(summary.read_text())
    assert s["pure_modules"] == ["omsatpure"]
    assert s["stdlib"]["pyc"] > 1000

    # Layout on disk: the landmark, site, encodings/, lib2to3/ (if this
    # Python still has it) and the sources of the frozen and startup
    # modules stay loose; everything else is in the archive.
    lib = root / "Lib"
    loose = set(s["stdlib_loose"])
    on_disk = {p.name for p in lib.iterdir()} - {rzl.stdlib_zip_name(), "site-packages"}
    assert on_disk == loose
    assert {"os.py", "site.py", "encodings"} <= loose
    if sys.version_info >= (3, 11):
        assert {"codecs.py", "io.py", "abc.py", "stat.py", "importlib", "runpy.py", "zipimport.py"} <= loose
    assert len(loose) < 40 and "json" not in loose and "email" not in loose
    assert (lib / "site-packages" / rzl.STDLIB_PTH).is_file()
    assert not (lib / "site-packages" / "omsatpure").exists()

    _py(exe, "-I", "-B", tool, "census", after, "--packages", "omsatpure")
    lost = rzl.compare_census(json.loads(before.read_text()), json.loads(after.read_text()))
    assert lost == [], f"modules that stopped importing: {lost}"
    assert "omsatpure" in json.loads(after.read_text())["ok"]

    _py(exe, "-I", "-B", tool, "verify", root, "--packages", "omsatpure")

    # The worker's way of starting (no -I; scrubbed env as the main process
    # builds it, PYTHONUTF8 honoured): stdlib from the archive, as .pyc.
    probe = ("import sys, json, sqlite3, ctypes, asyncio, email.mime.text, omsatpure, codecs, os, inspect;"
             "print(json.dumps({'json': json.__file__, 'utf8': sys.flags.utf8_mode, "
             "'prefix': sys.prefix, 'pure': omsatpure.__file__, 'path': sys.path, "
             "'frozen_files': [m.__file__ for m in (codecs, os) if not os.path.isfile(m.__file__)], "
             "'src': len(inspect.getsource(codecs))}))")
    env = dict(_scrubbed_env(), PYTHONUTF8="1")
    r = subprocess.run([str(exe), "-u", "-c", probe], env=env, capture_output=True, text=True, timeout=120)
    assert r.returncode == 0 and r.stderr == "", r.stderr
    out = json.loads(r.stdout)
    assert out["json"].lower().startswith(str(lib / rzl.stdlib_zip_name()).lower() + os.sep)
    assert out["json"].endswith(".pyc")
    assert out["pure"].lower().startswith(str(lib / "site-packages" / rzl.PURE_ZIP).lower() + os.sep)
    assert out["utf8"] == 1  # environment still honoured: no ._pth isolation
    assert out["frozen_files"] == [] and out["src"] > 0  # frozen modules' __file__ is real
    assert os.path.normcase(out["prefix"]) == os.path.normcase(str(root))
    for p in out["path"]:
        assert p == "" or os.path.normcase(p).startswith(os.path.normcase(str(root))), p

    # A clean start: no "Error processing line ..." from site.
    bare = _py(exe, "-c", "pass")
    assert bare.stderr == ""

    # The installer runs runtime_payload.py on exactly this interpreter.
    payload_root = tmp_path / "payload-runtime"
    _write(payload_root / "Lib" / "site-packages" / "pkg" / "__init__.py", "A = 1\n")
    _write(payload_root / "Lib" / "site-packages" / "pkg" / "data.bin", "0" * 5000)
    _py(exe, "-I", "-B", SCRIPTS / "runtime_payload.py", "pack", payload_root)
    r = _py(exe, "-I", "-B", SCRIPTS / "runtime_payload.py", "unpack", payload_root, "--jobs", "2")
    assert "OK: 2 files verified" in r.stdout
    assert (payload_root / "Lib" / "site-packages" / "pkg" / "data.bin").read_text() == "0" * 5000
    assert not (payload_root / rp.ARCHIVE_NAME).exists()
