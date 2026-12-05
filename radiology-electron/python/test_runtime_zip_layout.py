"""scripts/runtime_zip_layout.py: the bundled runtime's zipped stdlib and
pure-Python packages (install-speed design).

Unit tests pin the selection rules and the .pth line. The Windows-only
integration test builds a runtime from the interpreter running pytest (the
same python.exe/DLL/Lib layout bundle-python.js produces), zips it, and
proves - with PATH reduced to System32 and no PYTHON* variables - that the
standard library imports from the archive as precompiled .pyc, that nothing
that imported before the move stopped importing, that the interpreter starts
cleanly, and that the install-time unpacker runs on that interpreter.
"""

import json
import os
import shutil
import subprocess
import sys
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
    monkeypatch.setattr(sys, "path", ["", os.path.join(root, "DLLs"), lib.upper(), os.path.join(lib, "site-packages")])
    _exec_like_site(line)
    assert sys.path[3] == zp and sys.path[2] == lib.upper()
    _exec_like_site(line)  # idempotent
    assert sys.path.count(zp) == 1
    monkeypatch.setattr(sys, "path", ["", "elsewhere"])
    _exec_like_site(line)
    assert sys.path[-1] == zp  # Lib/ absent: appended, never an exception


def test_census_comparison_reports_only_losses():
    before = {"ok": ["a", "b", "c"], "failed": {}}
    after = {"ok": ["a", "c", "d"], "failed": {"b": "ImportError"}}
    assert rzl.compare_census(before, after) == ["b"]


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

    # Layout on disk: only the landmark, encodings/ and lib2to3/ stay loose.
    lib = root / "Lib"
    assert sorted(p.name for p in lib.iterdir()) == sorted(
        ["encodings", "lib2to3", "os.py", rzl.stdlib_zip_name(), "site-packages"])
    assert (lib / "site-packages" / rzl.STDLIB_PTH).is_file()
    assert not (lib / "site-packages" / "omsatpure").exists()

    _py(exe, "-I", "-B", tool, "census", after, "--packages", "omsatpure")
    lost = rzl.compare_census(json.loads(before.read_text()), json.loads(after.read_text()))
    assert lost == [], f"modules that stopped importing: {lost}"
    assert "omsatpure" in json.loads(after.read_text())["ok"]

    _py(exe, "-I", "-B", tool, "verify", root, "--packages", "omsatpure")

    # The worker's way of starting (no -I; scrubbed env as the main process
    # builds it, PYTHONUTF8 honoured): stdlib from the archive, as .pyc.
    probe = ("import sys, json, sqlite3, ctypes, asyncio, email.mime.text, omsatpure;"
             "print(json.dumps({'json': json.__file__, 'utf8': sys.flags.utf8_mode, "
             "'prefix': sys.prefix, 'pure': omsatpure.__file__, 'path': sys.path}))")
    env = dict(_scrubbed_env(), PYTHONUTF8="1")
    r = subprocess.run([str(exe), "-u", "-c", probe], env=env, capture_output=True, text=True, timeout=120)
    assert r.returncode == 0 and r.stderr == "", r.stderr
    out = json.loads(r.stdout)
    assert out["json"].lower().startswith(str(lib / rzl.stdlib_zip_name()).lower() + os.sep)
    assert out["json"].endswith(".pyc")
    assert out["pure"].lower().startswith(str(lib / "site-packages" / rzl.PURE_ZIP).lower() + os.sep)
    assert out["utf8"] == 1  # environment still honoured: no ._pth isolation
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
