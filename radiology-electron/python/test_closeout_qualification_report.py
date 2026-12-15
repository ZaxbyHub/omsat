from copy import deepcopy

import pytest

from closeout_qualification_report import bound_worker_baseline, compare
from closeout_worker_capture import text_errors


def baseline():
    return {
        "corpus_sha256": "1" * 64,
        "case_errors": {
            "worker/negation": {"case_sha256": "2" * 64, "errors": []},
            "electron/negation": {"case_sha256": "2" * 64, "errors": ["heading_missing"]},
        },
    }


def test_baseline_classification_rejects_new_meaning_loss_on_only_one_route():
    reviewed = baseline()
    capture = deepcopy(reviewed)
    assert compare(reviewed, capture) == []
    capture["case_errors"]["worker/negation"]["errors"].append("opposite_target")
    assert compare(reviewed, capture) == [
        {"row": "worker/negation", "introduced": ["opposite_target"]},
    ]


@pytest.mark.parametrize("mutate", [
    lambda report: report["case_errors"].pop("electron/negation"),
    lambda report: report.update(corpus_sha256="0" * 64),
    lambda report: report["case_errors"]["electron/negation"].update(case_sha256="0" * 64),
])
def test_baseline_requires_complete_bound_case_artifacts(mutate):
    capture = baseline()
    mutate(capture)
    with pytest.raises(ValueError, match="different corpus|coverage|identity drift"):
        compare(baseline(), capture)


def interval_case():
    return {
        "case_id": "e-interval-a", "case_sha256": "a" * 64, "family": "E-INTERVAL",
        "expected_text": "Follow-up ultrasound in 6 weeks.", "target": "6 weeks", "other": "6 months",
        "samples": 16000, "voice": "synthetic", "rate": 0, "variant": "clean", "preceding_silence_ms": 320,
    }


@pytest.mark.parametrize("amount", ["16", "6.5"])
def test_different_quantity_cannot_match_witness_inside_another_token(amount):
    case = interval_case()
    assert text_errors(case, "Follow-up ultrasound in 6 weeks.") == []
    assert "labels_missing" in text_errors(case, f"Follow-up ultrasound in {amount} weeks.")


def test_endpoint_cannot_remove_errors_from_verified_worker_text():
    case = interval_case()
    window = {"first": 0, "end": 16000, "keep_from_s": 0.0, "keep_to_s": None,
              "raw_text": "follow-up ultrasound in 16 weeks", "text": "Follow-up ultrasound in 16 weeks.",
              "finalize_ms": 12}
    captured = {"raw_window_texts": [window["raw_text"]], "processed_window_texts": [window["text"]]}
    reported = {"windows": [window], "errors": ["labels_missing"]}
    assert bound_worker_baseline(case, reported, captured) == ["labels_missing"]
    with pytest.raises(ValueError, match="classifications differ"):
        bound_worker_baseline(case, {**reported, "errors": []}, captured)
    altered = {**window, "text": "Follow-up ultrasound in 6 weeks."}
    with pytest.raises(ValueError, match="differs from verified worker capture"):
        bound_worker_baseline(case, {**reported, "windows": [altered], "errors": []}, captured)
