"""Draft acceptance contract for #97 paired-run qualification.

The first two tests use bounded JSON-like fixtures to exercise gate math only;
they make no real-model claim. The separate opt-in test consumes file-backed
worker and Electron receipts and the unchanged exact reference from the real
model smoke test. Required opt-in with missing receipts is a failure, never a
skip or an unrun-as-pass result.

Proposed API: ``qualify(manifest, artifact_root=None)`` returns bounded rows,
counts and denominators. For real evidence, each route receipt names capture
files relative to ``artifact_root``; qualify recomputes their SHA-256 values and
validates run, app/worker identity, backend, effective/default config, model
hash before spawn and after exit, and complete case identity rows. Validation
errors raise ``ValueError``. Synthetic results never set ``runtime_qualified``.
"""

import hashlib
import json
import os
from pathlib import Path

import pytest

from closeout_model_gate import qualify
from test_real_model_smoke import AUDIO_SHA256, EXPECTED_WINDOW_TEXTS, MODEL_SHA256


EXPECTED_LABEL_TEXT = "There is some evidence of pulmonary edema."
MAX_RECEIPT_BYTES = 64 * 1024


def _reference_corpus_sha256():
    reference = json.dumps(
        {"audio_sha256": AUDIO_SHA256, "window_texts": EXPECTED_WINDOW_TEXTS},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(reference).hexdigest()


def _synthetic_manifest():
    return {
        "evidence_kind": "synthetic_fixture",
        "model_sha256": MODEL_SHA256,
        "required_paths": ["worker", "electron"],
        "pairs": [
            {
                "pair_id": "clean-01",
                "input_sha256": "1" * 64,
                "worker_expected_text": EXPECTED_LABEL_TEXT,
                "worker": {
                    "state": "completed",
                    "raw_text": EXPECTED_LABEL_TEXT,
                    "processed_text": EXPECTED_LABEL_TEXT,
                },
                "electron_case": {
                    "case_id": "editor-clean-01",
                    "case_sha256": "3" * 64,
                    "expected_text": (
                        "Findings: There is some evidence of pulmonary edema.\n"
                        "\nImpression: No acute change."
                    ),
                    "state": "completed",
                    "editor_text": (
                        "Findings: There is some evidence of pulmonary edema.\n"
                        "\nImpression: No acute change."
                    ),
                    "capture_sha256": "4" * 64,
                    "predecessor_events": [],
                },
            },
            {
                "pair_id": "noisy-01",
                "input_sha256": "2" * 64,
                "worker_expected_text": EXPECTED_LABEL_TEXT,
                "worker": {
                    "state": "completed",
                    "raw_text": "There is no evidence of pulmonary edema.",
                    "processed_text": "There is no evidence of pulmonary edema.",
                },
                "electron_case": {
                    "case_id": "editor-noisy-01",
                    "case_sha256": "5" * 64,
                    "expected_text": "Findings: There is some evidence of pulmonary edema.",
                    "state": "unrun",
                },
            },
        ],
    }


def test_paired_gate_names_degradation_and_keeps_unrun_separate_from_pass():
    result = qualify(_synthetic_manifest())

    assert result["evidence_kind"] == "synthetic_fixture"
    assert result["runtime_qualified"] is False
    assert result["denominators"]["required_rows"] == 4
    assert result["counts"] == {"passed": 2, "failed": 1, "unrun": 1}
    rows = {(row["pair_id"], row["path"]): row for row in result["rows"]}
    assert rows[("noisy-01", "worker")]["status"] == "failed"
    assert rows[("noisy-01", "worker")]["raw_text"] != EXPECTED_LABEL_TEXT
    assert rows[("noisy-01", "worker")]["processed_text"] != EXPECTED_LABEL_TEXT
    assert rows[("noisy-01", "electron")]["status"] == "unrun"
    assert rows[("noisy-01", "electron")]["case_sha256"] == "5" * 64
    assert rows[("clean-01", "electron")]["status"] == "passed"
    assert rows[("clean-01", "electron")]["editor_text"] != rows[("clean-01", "worker")]["raw_text"]
    assert rows[("clean-01", "electron")]["case_sha256"] == "3" * 64
    assert result["passed"] is False


def test_clean_synthetic_control_passes_fixture_math_only():
    manifest = _synthetic_manifest()
    manifest["pairs"] = manifest["pairs"][:1]

    result = qualify(manifest)

    assert result["passed"] is True
    assert result["counts"] == {"passed": 2, "failed": 0, "unrun": 0}
    assert result["runtime_qualified"] is False


@pytest.mark.closeout_real_model
@pytest.mark.skipif(
    os.environ.get("OMSAT_REQUIRE_CLOSEOUT_REAL_CAPTURE") != "1",
    reason="opt-in real worker + Electron capture lane",
)
def test_opt_in_real_gate_requires_file_backed_receipts_and_exact_reference():
    def read_bounded_receipt(env_name):
        receipt_path = os.environ.get(env_name)
        assert receipt_path, f"required receipt path {env_name} is missing"
        path = Path(receipt_path)
        assert path.is_file(), f"required receipt file is missing: {env_name}"
        size = path.stat().st_size
        assert 0 < size <= MAX_RECEIPT_BYTES, f"receipt size is invalid: {env_name}"
        receipt = json.loads(path.read_text(encoding="utf-8"))
        assert isinstance(receipt, dict)
        return receipt

    worker_receipt = read_bounded_receipt("OMSAT_CLOSEOUT_WORKER_RECEIPT")
    electron_receipt = read_bounded_receipt("OMSAT_CLOSEOUT_ELECTRON_RECEIPT")
    corpus_file = os.environ.get("OMSAT_CLOSEOUT_CORPUS")
    assert corpus_file, "required synthetic corpus manifest is missing"
    corpus_path = Path(corpus_file)
    assert corpus_path.is_file() and 0 < corpus_path.stat().st_size <= MAX_RECEIPT_BYTES
    corpus_bytes = corpus_path.read_bytes()
    corpus_sha256 = hashlib.sha256(corpus_bytes).hexdigest()
    corpus = json.loads(corpus_bytes)
    declared_cases = corpus["evaluation_cases"]
    expected_cases = {row["case_id"]: row["case_sha256"] for row in declared_cases}
    assert expected_cases and len(expected_cases) == len(declared_cases)
    assert worker_receipt["run_id"] and worker_receipt["run_id"] == electron_receipt["run_id"]
    assert worker_receipt["reference_sha256"] == _reference_corpus_sha256()

    assert worker_receipt["path"] == "worker"
    assert worker_receipt["model_sha256"] == MODEL_SHA256
    assert worker_receipt["asset_sha256"] == MODEL_SHA256
    assert worker_receipt["audio_sha256"] == AUDIO_SHA256
    assert worker_receipt["corpus_sha256"] == corpus_sha256
    assert worker_receipt["capture_sha256"]
    assert worker_receipt["window_texts"] == EXPECTED_WINDOW_TEXTS

    assert electron_receipt["path"] == "electron"
    assert electron_receipt["asset_sha256"] == MODEL_SHA256
    assert electron_receipt["corpus_sha256"] == corpus_sha256
    assert electron_receipt["capture_sha256"]
    for receipt in (worker_receipt, electron_receipt):
        observed = receipt["case_rows"]
        assert len(observed) == len(expected_cases)
        assert {row["case_id"]: row["case_sha256"] for row in observed} == expected_cases
    assert electron_receipt["case_rows"]
    assert all(
        row["case_id"]
        and row["case_sha256"]
        and row["capture_sha256"]
        and "expected_text" in row
        and "editor_text" in row
        for row in electron_receipt["case_rows"]
    )

    result = qualify(
        {
            "evidence_kind": "real_runtime",
            "asset_sha256": MODEL_SHA256,
            "corpus_sha256": corpus_sha256,
            "expected_backend": "sherpa",
            "expected_model_sha256": MODEL_SHA256,
            "expected_effective_config_sha256": corpus["effective_config_sha256"],
            "default_config_sha256": corpus["default_config_sha256"],
            "expected_case_rows": declared_cases,
            "worker_reference": {
                "model_sha256": MODEL_SHA256,
                "audio_sha256": AUDIO_SHA256,
                "window_texts": EXPECTED_WINDOW_TEXTS,
            },
            "worker_receipt": worker_receipt,
            "electron_receipt": electron_receipt,
        },
        artifact_root=Path(os.environ["OMSAT_CLOSEOUT_ARTIFACT_ROOT"]),
    )
    assert result["passed"] is True
    assert result["runtime_qualified"] is True


def _artifact_backed_manifest(tmp_path):
    """Proposed qualify(manifest, artifact_root=...) artifact contract.

    Receipts bind process/backend/config/model provenance; capture files are
    independently hashed from disk and must differ across execution routes.
    """
    artifacts = {}
    for route, payload in (("worker", b"worker capture bytes"), ("electron", b"electron capture bytes")):
        capture = tmp_path / (route + ".capture")
        capture.write_bytes(payload)
        artifacts[route] = {
            "capture_path": capture.name,
            "capture_sha256": hashlib.sha256(payload).hexdigest(),
        }
    common = {
        "run_id": "run-2026-12-14-01",
        "asset_sha256_before_spawn": MODEL_SHA256,
        "asset_sha256_after_exit": MODEL_SHA256,
        "effective_config_sha256": "a" * 64,
        "default_config_sha256": "b" * 64,
        "corpus_sha256": "c" * 64,
        "case_rows": [{"case_id": "case-01", "case_sha256": "d" * 64, "status": "passed"}],
    }
    worker = {
        **common, "path": "worker", "model_sha256": MODEL_SHA256,
        "backend": "sherpa", "app_pid": 4100, "worker_pid": 4101,
        **artifacts["worker"],
    }
    electron = {
        **common, "path": "electron", "model_sha256": MODEL_SHA256,
        "backend": "sherpa", "app_pid": 4200, "worker_pid": 4201,
        **artifacts["electron"],
    }
    return {
        "evidence_kind": "artifact_fixture", "asset_sha256": MODEL_SHA256,
        "corpus_sha256": "c" * 64, "default_config_sha256": "b" * 64,
        "expected_effective_config_sha256": "a" * 64,
        "expected_backend": "sherpa", "expected_model_sha256": MODEL_SHA256,
        "expected_case_rows": [{"case_id": "case-01", "case_sha256": "d" * 64}],
        "worker_receipt": worker, "electron_receipt": electron,
    }


def test_artifact_provenance_contract_accepts_independent_bound_captures(tmp_path):
    manifest = _artifact_backed_manifest(tmp_path)

    result = qualify(manifest, artifact_root=tmp_path)

    assert result["passed"] is True
    assert result["runtime_qualified"] is False


@pytest.mark.parametrize(
    "mutation",
    [
        "app_identity", "worker_identity", "backend", "effective_config",
        "model_before_spawn", "model_after_exit", "capture_hash",
        "copied_capture", "missing_case_row",
    ],
)
def test_artifact_provenance_contract_rejects_substituted_or_incomplete_evidence(tmp_path, mutation):
    manifest = _artifact_backed_manifest(tmp_path)
    worker, electron = manifest["worker_receipt"], manifest["electron_receipt"]
    if mutation == "app_identity":
        electron["app_pid"] = worker["app_pid"]
    elif mutation == "worker_identity":
        electron["worker_pid"] = worker["worker_pid"]
    elif mutation == "backend":
        electron["backend"] = "different-backend"
    elif mutation == "effective_config":
        electron["effective_config_sha256"] = "e" * 64
    elif mutation == "model_before_spawn":
        electron["asset_sha256_before_spawn"] = "f" * 64
    elif mutation == "model_after_exit":
        electron["asset_sha256_after_exit"] = "f" * 64
    elif mutation == "capture_hash":
        (tmp_path / electron["capture_path"]).write_bytes(b"tampered capture")
    elif mutation == "copied_capture":
        electron["capture_path"] = worker["capture_path"]
        electron["capture_sha256"] = worker["capture_sha256"]
    elif mutation == "missing_case_row":
        electron["case_rows"] = []

    with pytest.raises((ValueError, AssertionError)):
        qualify(manifest, artifact_root=tmp_path)
