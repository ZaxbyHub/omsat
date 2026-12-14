"""Carry falsifiers for closeout capture evidence V-03a and V-03b."""

import hashlib
import json
from pathlib import Path

import pytest

from closeout_capture_evidence import MODEL_SHA256, config_sha256, qualification_config, qualify
from closeout_capture_evidence import _pinned_corpus

HERE = Path(__file__).resolve().parent
CORPUS_PATH = HERE / "closeout_fixtures" / "manifest.json"


def _committed_corpus():
    data = CORPUS_PATH.read_bytes()
    assert 0 < len(data) <= 64 * 1024
    return json.loads(data.decode("utf-8")), hashlib.sha256(data).hexdigest()


def _pinned_manifest(corpus, corpus_hash):
    return {
        "corpus_sha256": corpus_hash,
        "default_config_sha256": corpus["default_config_sha256"],
        "expected_effective_config_sha256": corpus["effective_config_sha256"],
        "expected_case_rows": corpus["evaluation_cases"],
    }


def _artifact_fixture(root):
    corpus, corpus_hash = _committed_corpus()
    root.mkdir(parents=True, exist_ok=True)
    common = {
        "run_id": "capture-carry-run-01",
        "asset_sha256_before_spawn": MODEL_SHA256,
        "asset_sha256_after_exit": MODEL_SHA256,
        "effective_config_sha256": corpus["effective_config_sha256"],
        "default_config_sha256": corpus["default_config_sha256"],
        "corpus_sha256": corpus_hash,
    }
    receipts = {}
    for route, app_pid, worker_pid, payload in (
        ("worker", 31000, 31001, b"worker capture bytes"),
        ("electron", 41000, 41001, b"electron capture bytes"),
    ):
        capture_path = f"{route}.capture"
        (root / capture_path).write_bytes(payload)
        receipts[route] = {
            **common,
            "path": route,
            "model_sha256": MODEL_SHA256,
            "backend": "sherpa",
            "app_pid": app_pid,
            "worker_pid": worker_pid,
            "capture_path": capture_path,
            "capture_sha256": hashlib.sha256(payload).hexdigest(),
            "case_rows": [
                {
                    "case_id": row["case_id"],
                    "case_sha256": row["case_sha256"],
                    "status": "passed",
                }
                for row in corpus["evaluation_cases"]
            ],
        }
    return {
        "evidence_kind": "artifact_fixture",
        "asset_sha256": MODEL_SHA256,
        "corpus_sha256": corpus_hash,
        "default_config_sha256": corpus["default_config_sha256"],
        "expected_effective_config_sha256": corpus["effective_config_sha256"],
        "expected_backend": "sherpa",
        "expected_model_sha256": MODEL_SHA256,
        "expected_case_rows": corpus["evaluation_cases"],
        "worker_receipt": receipts["worker"],
        "electron_receipt": receipts["electron"],
    }


def test_regenerated_corpus_with_changed_defaults_cannot_qualify(tmp_path):
    corpus, committed_hash = _committed_corpus()
    valid_pin = _pinned_manifest(corpus, committed_hash)
    assert _pinned_corpus(valid_pin) == corpus["evaluation_cases"]

    altered = dict(corpus)
    altered["default_config_sha256"] = config_sha256(
        {**qualification_config(), "abbreviation_expansion": True}
    )
    altered_bytes = json.dumps(
        altered, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    mutant = {
        "evidence_kind": "real_runtime",
        "asset_sha256": MODEL_SHA256,
        "expected_model_sha256": MODEL_SHA256,
        "expected_backend": "sherpa",
        **_pinned_manifest(altered, hashlib.sha256(altered_bytes).hexdigest()),
    }

    with pytest.raises(ValueError, match="committed manifest bytes"):
        qualify(mutant, artifact_root=tmp_path)


def test_artifact_fixture_relabelled_real_without_reference_is_rejected(tmp_path):
    manifest = _artifact_fixture(tmp_path)
    manifest["evidence_kind"] = "real_runtime"

    with pytest.raises(ValueError, match="worker_reference"):
        qualify(manifest, artifact_root=tmp_path)


def test_capture_path_outside_artifact_root_is_rejected(tmp_path):
    root = tmp_path / "artifacts"
    manifest = _artifact_fixture(root)
    outside = tmp_path / "outside.capture"
    outside.write_bytes(b"outside root")
    manifest["electron_receipt"]["capture_path"] = "../outside.capture"
    manifest["electron_receipt"]["capture_sha256"] = hashlib.sha256(
        outside.read_bytes()
    ).hexdigest()

    with pytest.raises(ValueError, match="artifact_root"):
        qualify(manifest, artifact_root=root)
