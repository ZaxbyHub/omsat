"""Regression tests for the Windows-safe npm launch path (issue #20, F-111).

The documented release pipeline (build_and_verify_installer.py) crashed on
Windows because subprocess without a shell cannot resolve the bare ``npm``
token (npm is a .cmd shim). These tests pin the fix with mocked
which/subprocess - no real npm spawn happens here.
"""

import importlib.util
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
    absolute launcher path, never the bare token."""
    mod = load_module()
    resolved = mod.resolve_npm()
    if resolved in ("npm", "npm.cmd"):
        pytest.skip("npm not on PATH on this host")
    assert Path(resolved).is_absolute()
    assert Path(resolved).name.lower() in ("npm", "npm.cmd", "npm.exe")
