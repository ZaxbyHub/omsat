"""Thread-derivation contracts (issue #25 / F-090).

Covers the three config sites the Electron spawn no longer freezes:
  1. derive_thread_count() formula + OMSAT_NUM_THREADS override semantics,
  2. the worker's import-time os.environ.setdefault pool pins (subprocess:
     each pytest process imports inference_worker once, so the pins can only
     be observed from a fresh interpreter),
  3. the SHERPA loader derivation (user override wins; F-087 guard intact),
  4. the OpenVINO config tables across MULTIPLE mocked host shapes — a
     single-host assertion cannot distinguish a derived value from a
     hardcoded 8 (16L/10P and 4C/4T must both track their own derivation).

INTER_OP_NUM_THREADS stays the literal "1" by design (inter-op parallelism
degrades single-stream latency for this workload); test 5 pins that constant
so the Phase 4.2 disposition has a live guard.
"""

import os
import subprocess
import sys
import textwrap
import types
from pathlib import Path

import pytest

import inference_worker as iw

PYTHON_DIR = Path(__file__).resolve().parent

# (knob, physical, logical, expected) — physical/logical are mocked cpu sources
DERIVATION_CASES = [
    (None, 10, 16, 8),
    (None, 4, 4, 4),
    (None, 2, 4, 2),
    (None, 1, 2, 2),
    (None, None, None, 2),
    ("3", 10, 16, 3),
    ("16", 10, 16, 16),
    ("", 10, 16, 8),
    ("abc", 10, 16, 8),
    ("0", 10, 16, 8),
    ("-1", 10, 16, 8),
]


def _mock_cpu(monkeypatch, physical, logical):
    import psutil

    def fake_psutil_cpu_count(logical=True):
        return physical if not logical else logical

    monkeypatch.setattr(psutil, "cpu_count", fake_psutil_cpu_count)
    monkeypatch.setattr(os, "cpu_count", lambda: logical)


def _set_knob(monkeypatch, raw):
    if raw is None:
        monkeypatch.delenv("OMSAT_NUM_THREADS", raising=False)
    else:
        monkeypatch.setenv("OMSAT_NUM_THREADS", raw)


@pytest.mark.parametrize(("knob", "physical", "logical", "expected"), DERIVATION_CASES)
def test_derivation_formula_and_knob(monkeypatch, knob, physical, logical, expected):
    _mock_cpu(monkeypatch, physical, logical)
    _set_knob(monkeypatch, knob)
    assert iw.derive_thread_count() == expected


# Bootstrap executed in a fresh interpreter: mock the cpu sources BEFORE the
# worker import (DERIVED_THREADS and the OV tables are import-time values),
# then report the resulting env pins / tables as JSON on stdout.
_SUBPROBE = textwrap.dedent(
    """
    import json, os, sys
    physical = None if sys.argv[1] == "None" else int(sys.argv[1])
    logical = None if sys.argv[2] == "None" else int(sys.argv[2])
    knob = sys.argv[3]
    if knob == "-":
        os.environ.pop("OMSAT_NUM_THREADS", None)
    else:
        os.environ["OMSAT_NUM_THREADS"] = knob
    import psutil
    psutil.cpu_count = (lambda logical=True: physical if not logical else logical)
    os.cpu_count = lambda: logical
    sys.path.insert(0, sys.argv[4])
    os.environ.setdefault("ELECTRON_USER_DATA_PATH", sys.argv[5])
    import inference_worker as iw
    print(json.dumps({
        "derived": iw.DERIVED_THREADS,
        "omp": os.environ.get("OMP_NUM_THREADS"),
        "mkl": os.environ.get("MKL_NUM_THREADS"),
        "tbb": os.environ.get("TBB_NUM_THREADS"),
        "openblas": os.environ.get("OPENBLAS_NUM_THREADS"),
        "intra_op": os.environ.get("INTRA_OP_NUM_THREADS"),
        "inter_op": os.environ.get("INTER_OP_NUM_THREADS"),
        "ov_tuned": iw.OV_CONFIG_TUNED,
        "ov_baseline": iw.OV_CONFIG_BASELINE,
    }))
    """
)


def _run_subprobe(monkeypatch, tmp_path, physical, logical, knob):
    probe_path = tmp_path / "_ttd_probe.py"
    probe_path.write_text(_SUBPROBE, encoding="utf-8")
    env = {
        k: v
        for k, v in os.environ.items()
        if k
        not in (
            "OMP_NUM_THREADS",
            "MKL_NUM_THREADS",
            "TBB_NUM_THREADS",
            "OPENBLAS_NUM_THREADS",
            "INTRA_OP_NUM_THREADS",
            "INTER_OP_NUM_THREADS",
            "SHERPA_NUM_THREADS",
            "OMSAT_NUM_THREADS",
        )
    }
    env["ELECTRON_USER_DATA_PATH"] = str(tmp_path / "_ttd_userdata")
    completed = subprocess.run(
        [
            sys.executable,
            str(probe_path),
            str(physical),
            str(logical),
            knob,
            str(PYTHON_DIR),
            env["ELECTRON_USER_DATA_PATH"],
        ],
        capture_output=True,
        text=True,
        timeout=120,
        env=env,
    )
    assert completed.returncode == 0, completed.stderr[-800:]
    import json

    return json.loads(completed.stdout.strip().splitlines()[-1])


def test_worker_pool_pins_follow_derivation(monkeypatch, tmp_path):
    """MANDATORY coverage (plan D4-ii): the import-time setdefault pins in
    inference_worker.py's thread-sizing block must carry the derived value.
    No frozen check reaches them; this subprocess test is the only automated
    enforcement (C3 exercises the SHERPA region only)."""
    out = _run_subprobe(monkeypatch, tmp_path, 10, 16, "-")
    assert out["derived"] == 8
    for key in ("omp", "mkl", "tbb", "openblas", "intra_op"):
        assert out[key] == "8", f"{key} pin did not follow the derivation"
    assert out["inter_op"] == "1", "INTER_OP is a deliberate constant"


def test_worker_pool_pins_follow_knob(monkeypatch, tmp_path):
    out = _run_subprobe(monkeypatch, tmp_path, 10, 16, "3")
    assert out["derived"] == 3
    assert out["omp"] == "3" and out["intra_op"] == "3"


def test_ov_tables_track_derivation_on_two_host_shapes(monkeypatch, tmp_path):
    """16L/10P (derives 8) and 4C/4T (derives 4): a single-host assertion
    cannot distinguish derived-8 from hardcoded-8."""
    big = _run_subprobe(monkeypatch, tmp_path, 10, 16, "-")
    assert big["ov_tuned"]["INFERENCE_NUM_THREADS"] == "8"
    assert big["ov_tuned"]["CPU_THREADS_NUM"] == "8"  # legacy synonym in sync
    assert big["ov_tuned"]["COMPILATION_NUM_THREADS"] == "2"
    assert big["ov_baseline"]["INFERENCE_NUM_THREADS"] == "4"
    assert int(big["ov_baseline"]["INFERENCE_NUM_THREADS"]) <= int(
        big["ov_tuned"]["INFERENCE_NUM_THREADS"]
    )

    small = _run_subprobe(monkeypatch, tmp_path, 4, 4, "-")
    # M11 (PR #60 review): the small-host probe already returns all five pool
    # pins — assert them, or a hardcoded-8 MKL/TBB/OPENBLAS pin passes the suite.
    for key in ("mkl", "tbb", "openblas", "omp", "intra_op"):
        assert small[key] == "4", f"{key} pin did not follow small-host derivation"
    assert small["ov_tuned"]["INFERENCE_NUM_THREADS"] == "4"
    assert small["ov_tuned"]["CPU_THREADS_NUM"] == "4"
    assert small["ov_baseline"]["INFERENCE_NUM_THREADS"] == "2"
    assert small["ov_baseline"]["COMPILATION_NUM_THREADS"] == "1"


# ── SHERPA loader (F-087 pattern from test_ctc_decode_contracts) ─────────────


class _FakeOfflineRecognizer:
    calls: list = []

    @staticmethod
    def from_medasr_ctc(**kwargs):
        _FakeOfflineRecognizer.calls.append(kwargs)
        return types.SimpleNamespace(mock="recognizer")


def _load_with_mocks(monkeypatch, tmp_path, sherpa_env, physical=10, logical=16):
    _FakeOfflineRecognizer.calls = []
    fake_module = types.SimpleNamespace(OfflineRecognizer=_FakeOfflineRecognizer)
    monkeypatch.setitem(sys.modules, "sherpa_onnx", fake_module)
    monkeypatch.setattr(iw, "validate_sherpa_model_files", lambda d: None)
    monkeypatch.setattr(iw, "SHERPA_MODEL_DIR", tmp_path)
    monkeypatch.setattr(iw, "_recognizer", None)
    monkeypatch.setattr(iw, "INFERENCE_BACKEND", "sherpa")
    if sherpa_env is None:
        monkeypatch.delenv("SHERPA_NUM_THREADS", raising=False)
    else:
        monkeypatch.setenv("SHERPA_NUM_THREADS", sherpa_env)
    monkeypatch.delenv("OMSAT_NUM_THREADS", raising=False)
    _mock_cpu(monkeypatch, physical, logical)
    iw._load_sherpa_model()
    return _FakeOfflineRecognizer.calls[-1]["num_threads"]


def test_sherpa_loader_derives_when_unset(monkeypatch, tmp_path):
    assert _load_with_mocks(monkeypatch, tmp_path, None) == 8


def test_sherpa_loader_derives_on_small_host(monkeypatch, tmp_path):
    # 4C/4T derives 4: a hardcoded 8 in the loader's default branch would pass
    # every large-host assertion (C3 included) but fails here.
    assert _load_with_mocks(monkeypatch, tmp_path, None, physical=4, logical=4) == 4


def test_sherpa_loader_empty_string_falls_back(monkeypatch, tmp_path):
    assert _load_with_mocks(monkeypatch, tmp_path, "") == 8


def test_sherpa_loader_invalid_string_falls_back(monkeypatch, tmp_path):
    assert _load_with_mocks(monkeypatch, tmp_path, "abc") == 8


def test_sherpa_loader_user_override_wins(monkeypatch, tmp_path):
    assert _load_with_mocks(monkeypatch, tmp_path, "5") == 5


def test_sherpa_loader_zero_and_negative_fall_back(monkeypatch, tmp_path):
    # L2 (PR #60 review): int("0")/-5 parse cleanly but are not valid thread
    # counts; the loader must fall back to the derived default like F-087.
    assert _load_with_mocks(monkeypatch, tmp_path, "0") == 8
    assert _load_with_mocks(monkeypatch, tmp_path, "-5") == 8
