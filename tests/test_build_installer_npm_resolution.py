"""Regression tests for the Windows-safe npm launch path (issue #20, F-111).

The documented release pipeline (build_and_verify_installer.py) crashed on
Windows because subprocess without a shell cannot resolve the bare ``npm``
token (npm is a .cmd shim). These tests pin the fix with mocked
which/subprocess - no real npm spawn happens here.
"""

import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / "scripts" / "build_and_verify_installer.py"


def load_module():
    spec = importlib.util.spec_from_file_location("bvi_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Recorder:
    def __init__(self, result):
        self.calls = []
        self._result = result

    def run(self, cmd, **kwargs):
        self.calls.append(list(cmd))
        return self._result


def test_npm_resolution_on_windows(monkeypatch):
    """run_command resolves a bare npm launcher token through resolve_npm()
    (the .cmd shim path on Windows) before spawning."""
    mod = load_module()
    fake_npm = str(Path("C:") / "Program Files" / "nodejs" / "npm.CMD")
    monkeypatch.setattr(mod, "resolve_npm", lambda: fake_npm)
    ok_result = type("R", (), {"returncode": 0, "stdout": "", "stderr": ""})()
    recorder = _Recorder(ok_result)
    monkeypatch.setattr(mod.subprocess, "run", recorder.run)

    success, out, err = mod.run_command(["npm", "run", "build:installer"])

    assert success is True
    assert recorder.calls == [[fake_npm, "run", "build:installer"]]


def test_run_command_converts_oserror_to_failure_tuple(monkeypatch):
    """An OSError at spawn (the Windows FileNotFoundError case) surfaces as
    (False, "", <error repr>) instead of crashing the pipeline."""
    mod = load_module()

    def boom(cmd, **kwargs):
        raise FileNotFoundError(2, "The system cannot find the file specified")

    monkeypatch.setattr(mod.subprocess, "run", boom)

    success, out, err = mod.run_command(["npm", "--version"])

    assert success is False
    assert out == ""
    assert err  # non-empty error text
    assert "FileNotFoundError" in err or "WinError 2" in err or "cannot find" in err


@pytest.mark.skipif(sys.platform != "win32", reason="npm.cmd shim resolution is Windows-specific")
def test_resolve_npm_finds_launcher_on_this_host():
    """On a real Windows dev box with Node installed, resolve_npm returns an
    absolute launcher path. Skip ONLY when npm is genuinely absent from PATH
    (review TINF-4: a regression returning the extensionless bare token -
    the original F-111 bug - must FAIL here, never skip)."""
    import shutil

    mod = load_module()
    if shutil.which("npm") is None and shutil.which("npm.cmd") is None:
        pytest.skip("npm not on PATH on this host")
    resolved = mod.resolve_npm()
    assert Path(resolved).name.lower() != "npm", (
        "extensionless bare token re-introduces the F-111 CreateProcess bug"
    )
    assert Path(resolved).is_absolute() or Path(resolved).name.lower() == "npm.cmd"


def test_non_npm_command_passes_through_unresolved(monkeypatch):
    """run_command must NOT rewrite argv when cmd[0] is not an npm launcher
    token (review TC-006 branch 1)."""
    mod = load_module()

    def unexpected(*a, **k):
        raise AssertionError("resolve_npm must not be called for non-npm commands")

    monkeypatch.setattr(mod, "resolve_npm", unexpected)
    ok_result = type("R", (), {"returncode": 0, "stdout": "", "stderr": ""})()
    recorder = _Recorder(ok_result)
    monkeypatch.setattr(mod.subprocess, "run", recorder.run)

    success, _, _ = mod.run_command(["python", "--version"])

    assert success is True
    assert recorder.calls == [["python", "--version"]]


def test_npm_cmd_token_still_resolves(monkeypatch):
    """An argv that already names npm.cmd still routes through resolve_npm
    (review TC-006 branch 2 - the guard matches the .cmd basename too)."""
    mod = load_module()
    fake_npm = str(Path("C:") / "Program Files" / "nodejs" / "npm.CMD")
    monkeypatch.setattr(mod, "resolve_npm", lambda: fake_npm)
    ok_result = type("R", (), {"returncode": 0, "stdout": "", "stderr": ""})()
    recorder = _Recorder(ok_result)
    monkeypatch.setattr(mod.subprocess, "run", recorder.run)

    success, _, _ = mod.run_command(["npm.cmd", "run", "build:installer"])

    assert success is True
    assert recorder.calls == [[fake_npm, "run", "build:installer"]]


def test_resolve_npm_fallback_literal_when_path_lookup_fails(monkeypatch):
    """When which() cannot find npm at all, resolve_npm returns the documented
    'npm.cmd' fallback (review TC-006 branch 3); run_command's OSError guard
    converts the resulting spawn failure into a failure tuple."""
    mod = load_module()
    monkeypatch.setattr(mod.shutil, "which", lambda name: None)
    assert mod.resolve_npm() == "npm.cmd"


def test_installer_wrapper_preserves_verified_receipts(monkeypatch, tmp_path, capsys):
    mod = load_module()
    prefix = "OMSAT_SIGNATURE_RECEIPT "
    first = {"file": "msvcp140.dll", "sha256": "a" * 64,
             "tool": "Get-AuthenticodeSignature", "reason": "verified"}
    second = dict(first, file="msvcp140_1.dll", sha256="b" * 64)
    first_line = prefix + json.dumps(first)
    second_line = prefix + json.dumps(second)
    stdout = "\r\n".join([
        "raw npm progress",
        first_line,
        prefix + "{",
        prefix + json.dumps(dict(first, file="C:/temp/msvcp140.dll")),
        prefix + json.dumps(dict(first, reason="no_result")),
        "unexpected " + first_line,
        second_line,
    ])
    recorder = _Recorder(type("R", (), {"returncode": 0, "stdout": stdout, "stderr": ""})())
    monkeypatch.setattr(mod.subprocess, "run", recorder.run)
    monkeypatch.setattr(mod, "resolve_npm", lambda: "fixture-npm")
    monkeypatch.setattr(mod, "OUTPUT_MANIFEST", tmp_path / "INSTALLER_MANIFEST.md")
    monkeypatch.setattr(mod, "verify_installer", lambda: (True, "c" * 64, 100, 1, "fixture"))
    monkeypatch.setattr(mod, "save_manifests", lambda *args: True)
    monkeypatch.setattr(sys, "argv", [str(SCRIPT)])

    assert mod.main() == 0
    assert recorder.calls == [["fixture-npm", "run", "build:installer"]]
    output = capsys.readouterr()
    assert [line for line in output.out.splitlines() if line.startswith(prefix)] == [first_line, second_line]
    assert "raw npm progress" not in output.out
    assert "unexpected" not in output.out
    assert output.err == ""
