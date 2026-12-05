"""Build-time: move the bundled runtime's standard library and its zip-safe
pure-Python site-packages into zip archives the interpreter imports from.

Fewer loose files means a faster install (every file the installer creates
is opened, written, closed and scanned by on-access anti-malware), and the
interpreter imports from these archives directly - nothing is unpacked at
run time.

  apply   python -I -S -B runtime_zip_layout.py apply <runtime-root>
          Must run under the runtime's OWN interpreter (Scripts/python.exe),
          so every precompiled .pyc carries that interpreter's magic number.
          1. stdlib  Lib/** (except site-packages)  ->  Lib/pythonXY-stdlib.zip
             Stays loose (see loose_stdlib_entries): Lib/os.py (the
             interpreter derives sys.prefix from that landmark); site.py,
             which processes the .pth files and so must be importable before
             any of them runs; Lib/encodings/ (codecs are looked up while
             the interpreter starts); lib2to3/ (loads its grammar by file
             path - the census below caught it); the source of every frozen
             module (3.11+: os, site, codecs, io, abc, stat, importlib, ...),
             whose __file__ the interpreter sets to Lib/<name>.py although
             the code comes from the executable - keeping the file there
             keeps that __file__ real for tracebacks, inspect and linecache;
             and the source of every other standard-library module a plain
             interpreter start loads before site has processed the .pth
             files (on 3.10, where os/codecs/io/... are not frozen, this is
             what keeps the interpreter startable).
             Everything else moves into the archive, which
             Lib/site-packages/00-omsat-stdlib.pth inserts into sys.path
             directly after Lib/ - the same precedence the loose files had.
             (The archive cannot be the default Scripts/pythonXY.zip: on
             Windows a pythonXY.zip next to pythonXY.dll makes Scripts/ the
             prefix, which loses DLLs/ and site-packages - getpath.py, "QUIRK:
             Windows does not search up for ZIP file". A ._pth file would set
             the path too, but it also turns on isolated mode, which drops the
             PYTHONUTF8/PYTHONUNBUFFERED settings the worker is started with.)
             Consequence: the runtime needs site; `python -S` sees only the
             loose files.
          2. pure packages (see select_pure) ->
             Lib/site-packages/omsat-pure-packages.zip, put on sys.path by
             omsat-pure-packages.pth (processed by site, like any .pth).
          Each .py is stored with an unchecked-hash .pyc next to it (as the
          CPython embeddable distribution does), so imports need no compile
          step and no writable cache; the source stays in the archive for
          tracebacks and inspect.getsource.

  census  python -I -B runtime_zip_layout.py census <out.json> [--packages a,b]
          Imports every standard-library module and submodule (minus a few
          that start GUIs or print) and every submodule of the named
          packages; writes {"ok": [...], "failed": {name: error}}. Run before
          and after `apply` to prove nothing that imported before stopped
          importing.

  verify  python -I -B runtime_zip_layout.py verify <runtime-root> [--packages a,b]
          Imports every module whose source is in either archive (minus the
          census exclusions) and checks that each one that imports is
          loaded from its archive as a precompiled .pyc (not from a loose
          copy elsewhere on sys.path, not compiled from source); that the
          named packages import from the pure archive; that every frozen
          module's __file__ exists; and that the stdlib archive sits on
          sys.path directly after Lib/. Modules that do not import at all
          are the census's business (it proves none was lost by the move).
"""

from __future__ import annotations

import argparse
import importlib
import importlib.machinery
import json
import os
import pkgutil
import py_compile
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
import zipimport

PURE_ZIP = "omsat-pure-packages.zip"
PURE_PTH = "omsat-pure-packages.pth"
# Sorts before every other .pth (site processes them in sorted order), so the
# stdlib is importable before any other .pth import line runs.
STDLIB_PTH = "00-omsat-stdlib.pth"
STDLIB_LANDMARK = "os.py"
# Always-loose stdlib entries (relative to Lib/): the prefix landmark; site,
# which must be importable before any .pth file (the stdlib one included) has
# run - on 3.11+ it is frozen, on 3.10 it is not; the codec package the
# interpreter imports before site runs; lib2to3, which loads its grammar by
# file path (the census caught it). apply() adds the frozen modules' sources
# and the stdlib modules a plain start loads (loose_stdlib_entries).
STDLIB_LOOSE = ("os.py", "site.py", "encodings", "lib2to3")
# Files this layout adds to Lib/site-packages; the installer must ship them
# as plain files (runtime_payload.py keeps them out of its archive).
LAYOUT_FILES = (STDLIB_PTH, PURE_PTH)
# Files a pure package may contain. Anything else (.pyd/.dll, data files,
# C sources, ...) keeps the package loose.
PURE_SUFFIXES = (".py", ".pyi")
PURE_NAMES = ("py.typed",)
# Source tokens that mean "this code locates files relative to itself" -
# __file__-relative data or DLL loading, os.listdir of __path__ - which
# breaks inside an archive. Conservative: any hit keeps the package loose.
UNSAFE_TOKENS = ("__file__", "__path__", "pkg_resources", "importlib.resources", "get_data(")
STAMP = (1980, 1, 1, 0, 0, 0)

# census exclusions: modules that open windows/browsers or print on import,
# test suites, and script entry points.
CENSUS_SKIP_TOP = {"antigravity", "this", "idlelib", "turtledemo", "test", "__hello__", "__phello__"}
CENSUS_SKIP_PARTS = {"test", "tests", "__main__", "idle_test"}


def log(msg: str) -> None:
    print(f"[runtime-zip] {msg}", flush=True)


# ------------------------------------------------------------- selection ----


def _package_files(path: str) -> list[str]:
    if os.path.isfile(path):
        return [path]
    out = []
    for dirpath, dirnames, filenames in os.walk(path):
        dirnames[:] = sorted(d for d in dirnames if d != "__pycache__")
        out += [os.path.join(dirpath, f) for f in sorted(filenames) if not f.endswith((".pyc", ".pyo"))]
    return out


def pth_imported_names(site_packages: str) -> set[str]:
    """Identifiers mentioned on `import` lines of .pth files: site runs those
    lines while it is still processing .pth files, possibly before the pure
    archive is on sys.path, so whatever they import must stay loose."""
    names = set()
    for f in os.listdir(site_packages):
        if f.lower().endswith(".pth") and f not in LAYOUT_FILES:
            with open(os.path.join(site_packages, f), encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith(("import ", "import\t")):
                        names.update(re.findall(r"[A-Za-z_][A-Za-z0-9_]*", line))
    return names


def select_pure(site_packages: str) -> tuple[list[str], dict[str, str]]:
    """Top-level site-packages entries that can move into the pure archive.

    An entry qualifies only if ALL hold: it is a package directory with an
    __init__.py or a single .py module; it contains nothing but .py/.pyi/
    py.typed files; none of its sources mentions an UNSAFE_TOKEN; no .pth
    import line names it. Returns (selected, {rejected: reason}).
    """
    pth_names = pth_imported_names(site_packages)
    selected, rejected = [], {}
    for name in sorted(os.listdir(site_packages)):
        full = os.path.join(site_packages, name)
        if name == "__pycache__" or name.endswith((".dist-info", ".egg-info", ".data")):
            continue
        if os.path.isdir(full):
            if not os.path.isfile(os.path.join(full, "__init__.py")):
                rejected[name] = "not a regular package"
                continue
            top = name
        elif name.endswith(".py"):
            top = name[:-3]
        else:
            continue  # .pth, .pyd at top level, wheels, ... stay where they are
        if top in pth_names:
            rejected[name] = "imported by a .pth file"
            continue
        files = _package_files(full)
        other = [f for f in files if not (f.endswith(PURE_SUFFIXES) or os.path.basename(f) in PURE_NAMES)]
        if other:
            rejected[name] = f"non-Python file {os.path.relpath(other[0], site_packages)}"
            continue
        hit = None
        for f in files:
            if f.endswith(".py"):
                with open(f, encoding="utf-8", errors="replace") as fh:
                    src = fh.read()
                hit = next((t for t in UNSAFE_TOKENS if t in src), None)
                if hit:
                    hit = f"{os.path.relpath(f, site_packages)} uses {hit}"
                    break
        if hit:
            rejected[name] = hit
            continue
        selected.append(name)
    return selected, rejected


# ---------------------------------------------------------------- zipping ----


def _compile(src: str, arcname: str, tmpdir: str) -> bytes | None:
    """Unchecked-hash .pyc bytes for src (co_filename = arcname), or None if
    the file does not compile (deliberately broken test inputs exist)."""
    cfile = os.path.join(tmpdir, "c.pyc")
    try:
        py_compile.compile(src, cfile=cfile, dfile=arcname, doraise=True,
                           invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
    except py_compile.PyCompileError:
        return None
    with open(cfile, "rb") as f:
        return f.read()


def write_zip(zip_path: str, members: list[tuple[str, str]]) -> dict:
    """members: (absolute source file, archive name). Adds a .pyc beside every
    .py that compiles. Written to a temp name and renamed when complete."""
    tmp = zip_path + ".tmp"
    n_py = n_pyc = n_other = 0
    with tempfile.TemporaryDirectory() as tmpdir, \
            zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for src, arc in members:
            with open(src, "rb") as f:
                data = f.read()
            zf.writestr(zipfile.ZipInfo(arc, STAMP), data, compress_type=zipfile.ZIP_DEFLATED)
            if arc.endswith(".py"):
                n_py += 1
                pyc = _compile(src, arc, tmpdir)
                if pyc is not None:
                    zf.writestr(zipfile.ZipInfo(arc[:-3] + ".pyc", STAMP), pyc,
                                compress_type=zipfile.ZIP_DEFLATED)
                    n_pyc += 1
            else:
                n_other += 1
    with zipfile.ZipFile(tmp) as zf:
        bad = zf.testzip()
        if bad is not None:
            raise RuntimeError(f"{tmp}: member {bad} failed its CRC check")
    os.replace(tmp, zip_path)
    return {"py": n_py, "pyc": n_pyc, "other": n_other, "bytes": os.path.getsize(zip_path)}


def _remove_files_and_empty_dirs(files: list[str], stop: str) -> None:
    dirs = set()
    for f in files:
        os.remove(f)
        d = os.path.dirname(f)
        while os.path.normcase(d) != os.path.normcase(stop) and d.startswith(stop):
            dirs.add(d)
            d = os.path.dirname(d)
    for d in sorted(dirs, key=len, reverse=True):
        if os.path.isdir(d) and not os.listdir(d):
            os.rmdir(d)


def module_name(entry: str) -> str:
    """Importable name of a top-level site-packages entry ('x.py' -> 'x')."""
    return entry[:-3] if entry.endswith(".py") else entry


def stdlib_zip_name() -> str:
    return f"python{sys.version_info.major}{sys.version_info.minor}-stdlib.zip"


def stdlib_pth_line(zip_name: str) -> str:
    """One .pth import line: insert Lib/<zip_name> into sys.path right after
    the Lib/ entry (appended if Lib/ is not on sys.path). site exec()s it in
    a function's locals, which comprehensions/generators cannot see - hence
    map() and plain names only."""
    return ("import os, sys; lib = os.path.normcase(os.path.join(sys.prefix, 'Lib')); "
            f"zp = os.path.join(sys.prefix, 'Lib', {zip_name!r}); "
            "paths = list(map(os.path.normcase, sys.path)); "
            "os.path.normcase(zp) in paths or sys.path.insert("
            "paths.index(lib) + 1 if lib in paths else len(sys.path), zp)\n")


def frozen_module_origins() -> dict[str, str]:
    """{frozen module: module its code was frozen from} for this interpreter
    (e.g. '_frozen_importlib' -> 'importlib._bootstrap'). Empty where _imp
    cannot list frozen modules (before 3.11); frozen-only modules with no
    source (origin None) are left out."""
    import _imp
    names = getattr(_imp, "_frozen_module_names", None)
    find = getattr(_imp, "find_frozen", None)
    if names is None or find is None:
        return {}
    out = {}
    for name in names():
        info = find(name)
        origin = info[2] if info is not None else None
        if origin:
            out[name] = origin.lstrip("<")  # '<pkg' marks a package's __init__
    return out


# Run in a child interpreter: the __file__ of every module loaded by a plain
# start (site and .pth files included), captured before the probe imports
# anything itself.
STARTUP_PROBE = ("import sys; _f = [getattr(m, '__file__', None) or '' for m in list(sys.modules.values())]; "
                 "import json; print(json.dumps(sorted(set(_f))))")


def startup_module_files(python: str | None = None) -> list[str]:
    """__file__ of every module a plain `python -I` start loads."""
    r = subprocess.run([python or sys.executable, "-I", "-B", "-c", STARTUP_PROBE],
                       capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise SystemExit(f"could not list the modules the interpreter loads at startup: {r.stderr.strip()}")
    return json.loads(r.stdout)


def loose_stdlib_entries(lib: str, frozen: dict[str, str], startup_files: list[str]) -> set[str]:
    """Top-level Lib/ entries (as listed on disk) that must stay loose:
    STDLIB_LOOSE, the entry holding each frozen module's source, and every
    entry holding a module a plain start loads from Lib/ itself."""
    entries = {os.path.normcase(e): e for e in os.listdir(lib)}
    out = {e for e in STDLIB_LOOSE if os.path.normcase(e) in entries}

    def add_module(module: str) -> None:
        top = module.split(".")[0]
        for cand in (top, top + ".py"):  # a package directory wins, as on import
            e = entries.get(os.path.normcase(cand))
            if e is not None and (cand == top) == os.path.isdir(os.path.join(lib, e)):
                out.add(e)
                return

    for origin in frozen.values():
        add_module(origin)
    lib_n = os.path.normcase(os.path.abspath(lib)) + os.sep
    for f in startup_files:
        n = os.path.normcase(os.path.abspath(f)) if f else ""
        if n.startswith(lib_n):
            first = n[len(lib_n):].split(os.sep)[0]
            if first not in ("site-packages", "__pycache__") and first in entries:
                out.add(entries[first])
    return out


def apply(root: str) -> dict:
    root = os.path.abspath(root)
    scripts = os.path.join(root, "Scripts")
    lib = os.path.join(root, "Lib")
    site_packages = os.path.join(lib, "site-packages")
    dll = os.path.join(scripts, f"python{sys.version_info.major}{sys.version_info.minor}.dll")
    if os.path.normcase(os.path.abspath(sys.prefix)) != os.path.normcase(root) or not os.path.isfile(dll):
        raise SystemExit(f"apply must run under the runtime's own interpreter "
                         f"(sys.prefix={sys.prefix}, expected {root} with {dll})")
    zip_path = os.path.join(lib, stdlib_zip_name())
    for p in (zip_path, os.path.join(site_packages, PURE_ZIP), os.path.join(site_packages, STDLIB_PTH)):
        if os.path.exists(p):
            raise SystemExit(f"{p} already exists (layout already applied?)")

    # 1. standard library
    if not os.path.isfile(os.path.join(lib, STDLIB_LANDMARK)):
        raise SystemExit(f"{lib} has no {STDLIB_LANDMARK}: not a standard library")
    loose = loose_stdlib_entries(lib, frozen_module_origins(), startup_module_files())
    std_members = []
    for entry in sorted(os.listdir(lib)):
        if entry in ("site-packages", "__pycache__") or entry in loose:
            continue
        for f in _package_files(os.path.join(lib, entry)):
            std_members.append((f, os.path.relpath(f, lib).replace(os.sep, "/")))
    std_stats = write_zip(zip_path, std_members)
    with open(os.path.join(site_packages, STDLIB_PTH), "w", encoding="utf-8") as f:
        f.write(stdlib_pth_line(os.path.basename(zip_path)))
    log(f"stdlib: {len(std_members)} files -> {os.path.relpath(zip_path, root)} "
        f"({std_stats['pyc']} .pyc, {std_stats['bytes'] / 1e6:.1f} MB)")

    # 2. pure-Python site-packages
    selected, rejected = select_pure(site_packages)
    pure_members = []
    for name in selected:
        for f in _package_files(os.path.join(site_packages, name)):
            pure_members.append((f, os.path.relpath(f, site_packages).replace(os.sep, "/")))
    pure_stats = None
    if pure_members:
        pure_stats = write_zip(os.path.join(site_packages, PURE_ZIP), pure_members)
        with open(os.path.join(site_packages, PURE_PTH), "w", encoding="utf-8") as f:
            f.write(PURE_ZIP + "\n")
        log(f"pure packages: {', '.join(selected)} ({len(pure_members)} files) -> {PURE_ZIP}")

    # 3. remove the loose originals (the loose entries were never archived)
    _remove_files_and_empty_dirs([f for f, _ in std_members], lib)
    for name in selected:
        full = os.path.join(site_packages, name)
        if os.path.isdir(full):
            shutil.rmtree(full)
        else:
            os.remove(full)
    for dirpath, dirnames, _ in os.walk(lib, topdown=False):
        for d in dirnames:
            if d == "__pycache__":
                shutil.rmtree(os.path.join(dirpath, d), ignore_errors=True)
    summary = {"stdlib_zip": os.path.relpath(zip_path, root), "stdlib_files": len(std_members),
               "stdlib": std_stats, "stdlib_loose": sorted(loose), "pure_zip": PURE_ZIP if pure_members else None,
               "pure_packages": selected, "pure_modules": [module_name(n) for n in selected],
               "pure_files": len(pure_members), "pure": pure_stats,
               "rejected": rejected}
    return summary


# ----------------------------------------------------------------- census ----


def _skip(name: str) -> bool:
    parts = name.split(".")
    return parts[0] in CENSUS_SKIP_TOP or any(p in CENSUS_SKIP_PARTS for p in parts)


def census(packages: list[str]) -> dict:
    names = set()
    for top in sorted(sys.stdlib_module_names) + list(packages):
        if _skip(top):
            continue
        names.add(top)
    ok, failed = [], {}

    def try_import(name):
        try:
            return importlib.import_module(name)
        except BaseException as exc:  # SystemExit included: some modules exit
            failed[name] = f"{type(exc).__name__}: {exc}"[:300]
            return None

    for top in sorted(names):
        mod = try_import(top)
        if mod is None:
            continue
        ok.append(top)
        if hasattr(mod, "__path__"):
            def onerror(name):
                failed.setdefault(name, "walk error")
            for info in pkgutil.walk_packages(mod.__path__, top + ".", onerror=onerror):
                if _skip(info.name) or info.name in failed:
                    continue
                if try_import(info.name) is not None:
                    ok.append(info.name)
    return {"ok": sorted(set(ok)), "failed": failed}


def compare_census(before: dict, after: dict) -> list[str]:
    """Modules that imported before but not after."""
    return sorted(set(before["ok"]) - set(after["ok"]))


# ----------------------------------------------------------------- verify ----


def archived_modules(zip_path: str) -> list[str]:
    """Importable names of the .py sources in an archive ('a/b/__init__.py'
    -> 'a.b', 'a/c.py' -> 'a.c')."""
    names = set()
    with zipfile.ZipFile(zip_path) as zf:
        for member in zf.namelist():
            if not member.endswith(".py"):
                continue
            mod = member[:-3]
            if mod.endswith("/__init__"):
                mod = mod[: -len("/__init__")]
            if mod and mod != "__init__":
                names.add(mod.replace("/", "."))
    return sorted(names)


def frozen_file_problems(frozen: dict[str, str] | None = None, importer=importlib.import_module) -> list[str]:
    """Frozen modules whose __file__ names a file that does not exist (the
    interpreter sets it to Lib/<name>.py whether or not that file is there).
    The test-only frozen modules (__hello__, __phello__, ...) are skipped."""
    problems = []
    for name in sorted(frozen_module_origins() if frozen is None else frozen):
        if name.startswith("__") or _skip(name):
            continue
        try:
            mod = importer(name)
        except BaseException as exc:
            problems.append(f"frozen module {name} does not import: {exc!r}")
            continue
        f = getattr(mod, "__file__", None)
        if f and not os.path.isfile(f):
            problems.append(f"frozen module {name} has __file__ {f}, which does not exist")
    return problems


PATH_LOADERS = (zipimport.zipimporter, importlib.machinery.SourceFileLoader,
                importlib.machinery.SourcelessFileLoader, importlib.machinery.ExtensionFileLoader)


def _path_loaded(mod) -> bool:
    """True if a sys.path-based loader (zip or file) loaded mod."""
    spec = getattr(mod, "__spec__", None)
    return spec is not None and isinstance(spec.loader, PATH_LOADERS)


def verify(root: str, packages: list[str], *, importer=importlib.import_module,
           frozen: dict[str, str] | None = None, stats: dict | None = None) -> list[str]:
    """Problems with where modules load from (empty list = fine). Every
    module whose source is in an archive and that imports must come from
    that archive as a .pyc; `packages` must import (from the pure archive).
    stats, if given, receives {archive name: modules checked}."""
    root = os.path.abspath(root)
    problems = []
    std_zip = os.path.join(root, "Lib", stdlib_zip_name())
    pure_zip = os.path.join(root, "Lib", "site-packages", PURE_ZIP)
    landmark = os.path.join(root, "Lib", STDLIB_LANDMARK)
    if not os.path.isfile(landmark):
        problems.append(f"missing stdlib landmark {landmark}")
    if os.path.normcase(os.path.abspath(sys.prefix)) != os.path.normcase(root):
        problems.append(f"sys.prefix is {sys.prefix}, expected {root}")
    if sys.flags.no_site:
        problems.append("verify must run with site enabled (no -S)")
    lib = os.path.normcase(os.path.join(root, "Lib"))
    entries = [os.path.normcase(e) for e in sys.path]
    std_n = os.path.normcase(std_zip)
    if std_n not in entries or lib not in entries or entries.index(std_n) != entries.index(lib) + 1:
        problems.append(f"stdlib archive is not on sys.path directly after Lib/: {sys.path}")
    for archive, required in ((std_zip, ()), (pure_zip, tuple(packages))):
        if not os.path.isfile(archive):
            if archive == std_zip or required:
                problems.append(f"missing archive {archive}")
            continue
        names = [n for n in archived_modules(archive) if not _skip(n)]
        inside = os.path.normcase(archive) + os.sep
        checked = 0
        redirected = []
        for name in sorted(set(names) | set(required)):  # a package sorts before its submodules
            if any(name.startswith(r + ".") for r in redirected):
                continue
            try:
                mod = importer(name)
            except BaseException as exc:  # SystemExit included
                if name in required:
                    problems.append(f"import {name} failed: {exc!r}")
                continue  # does not import here at all: the census proves the move lost nothing
            spec = getattr(mod, "__spec__", None)
            if spec is not None and spec.loader is importlib.machinery.FrozenImporter:
                problems.append(f"{name} is frozen, but its source was moved into {archive} "
                                "(keep frozen modules' sources loose)")
                continue
            if name not in required and not _path_loaded(mod):
                # Served by a meta-path finder ahead of sys.path, before the
                # move as after it (setuptools' distutils-precedence.pth
                # hands out setuptools._distutils as `distutils`): not a
                # layout question, and neither are its submodules.
                redirected.append(name)
                continue
            f = getattr(mod, "__file__", None) or ""
            if not os.path.normcase(f).startswith(inside):
                problems.append(f"{name} loaded from {f or '(no file)'}, not from {archive}")
            elif not os.path.normcase(f).endswith(".pyc"):
                problems.append(f"{name} was compiled from source ({f}); its .pyc was not used")
            else:
                checked += 1
        if names and checked == 0:
            problems.append(f"no module of {archive} was loaded from it")
        if stats is not None:
            stats[os.path.basename(archive)] = checked
            stats[os.path.basename(archive) + " (redirected by a meta-path finder)"] = redirected
    problems += frozen_file_problems(frozen, importer)
    return problems


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    a1 = sub.add_parser("apply")
    a1.add_argument("root")
    a1.add_argument("--summary", default=None, help="write the summary JSON here")
    c = sub.add_parser("census")
    c.add_argument("out")
    c.add_argument("--packages", default="")
    v = sub.add_parser("verify")
    v.add_argument("root")
    v.add_argument("--packages", default="")
    sel = sub.add_parser("select")
    sel.add_argument("site_packages")
    a = ap.parse_args(argv)
    pk = [p for p in getattr(a, "packages", "").split(",") if p]
    if a.cmd == "apply":
        summary = apply(a.root)
        if a.summary:
            with open(a.summary, "w", encoding="utf-8") as f:
                json.dump(summary, f, indent=1)
        print(json.dumps({k: v for k, v in summary.items() if k != "rejected"}))
        return 0
    if a.cmd == "census":
        res = census(pk)
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(res, f, indent=0)
        log(f"census: {len(res['ok'])} modules import, {len(res['failed'])} do not")
        return 0
    if a.cmd == "select":
        selected, rejected = select_pure(a.site_packages)
        print(json.dumps({"selected": selected, "rejected": rejected}, indent=1))
        return 0
    stats = {}
    problems = verify(a.root, pk, stats=stats)
    for p in problems:
        log(f"PROBLEM: {p}")
    if not problems:
        log("every module that imports from the archives loads from them as precompiled .pyc "
            f"({', '.join(f'{k}: {v}' for k, v in stats.items())}); frozen modules' files exist")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
