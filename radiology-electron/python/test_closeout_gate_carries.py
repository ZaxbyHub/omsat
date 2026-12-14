"""Carry falsifiers for closeout provenance and promotion gates."""

from closeout_model_gate import endpoint_rows, promotion_decision, validate_split


HASH_A = "a" * 64
HASH_B = "b" * 64
HASH_C = "c" * 64


def test_validate_split_rejects_empty_tuning():
    result = validate_split({
        "tuning": [],
        "evaluation": [{"case_id": "eval-only", "case_sha256": HASH_A}],
    })

    assert result["valid"] is False
    assert {error["code"] for error in result["errors"]} == {"empty_tuning"}


def test_audio_family_reuse_across_different_ids_and_bytes_is_rejected():
    result = validate_split(
        {
            "tuning": [
                {
                    "case_id": "train-noisy",
                    "content": "training transcript",
                    "case_sha256": HASH_A,
                    "root_audio_sha256": HASH_C,
                    "source_group": "root-case-1",
                    "family": "root-case-1",
                }
            ],
            "evaluation": [
                {
                    "case_id": "eval-speed",
                    "content": "evaluation transcript",
                    "case_sha256": HASH_B,
                    "root_audio_sha256": HASH_C,
                    "source_group": "root-case-1",
                    "family": "root-case-1",
                }
            ],
        }
    )

    assert result["valid"] is False
    family_errors = [item for item in result["errors"] if item["code"] == "audio_family_overlap"]
    assert family_errors
    assert all(set(item["case_ids"]) == {"train-noisy", "eval-speed"} for item in family_errors)


def test_case_id_byte_reuse_and_byte_reuse_under_new_ids_name_affected_cases():
    result = validate_split(
        {
            "tuning": [
                {"case_id": "reused-id", "content": "first bytes", "case_sha256": HASH_A},
                {"case_id": "train-copy", "content": "training copy", "case_sha256": HASH_B},
            ],
            "evaluation": [
                {"case_id": "reused-id", "content": "different bytes", "case_sha256": HASH_C},
                {"case_id": "eval-copy", "content": "different transcript", "case_sha256": HASH_B},
            ],
        }
    )

    assert result["valid"] is False
    mismatch = next(item for item in result["errors"] if item["code"] == "case_id_content_mismatch")
    assert mismatch["case_ids"] == ["reused-id", "reused-id"]
    overlaps = [item for item in result["errors"] if item["code"] == "audio_overlap"]
    assert any(set(item["case_ids"]) == {"train-copy", "eval-copy"} for item in overlaps)


def test_exact_audio_and_root_reuse_is_rejected_in_either_input_order():
    exact_audio = {"case_id": "original", "case_sha256": HASH_A}
    derived_root = {
        "case_id": "derived", "case_sha256": HASH_B, "root_audio_sha256": HASH_A,
    }

    for tuning_case, evaluation_case in ((exact_audio, derived_root), (derived_root, exact_audio)):
        result = validate_split({
            "tuning": [tuning_case],
            "evaluation": [evaluation_case],
        })

        assert result["valid"] is False
        overlaps = [
            error for error in result["errors"]
            if error["code"] == "audio_family_overlap"
        ]
        assert any(set(error["case_ids"]) == {"original", "derived"} for error in overlaps)


def _endpoint_case(case_id, candidate, *, controls=None, supported=None):
    return {
        "case_id": case_id,
        "split_id": "evaluation-1",
        "voice": "voice-a",
        "preceding_silence_ms": 100,
        "rate_wpm": 150,
        "window_id": "window-1",
        "window_start_s": 0.0,
        "window_end_s": 5.0,
        "expected_first_token": "Findings:",
        "expected_last_token": "normal.",
        "overlap": None,
        "supported_labels": supported or ["Findings"],
        "intentional_marker_controls": controls or [],
        "baseline_text": "Findings: heart size is normal.",
        "candidate_text": candidate,
        "baseline_finalize_ms": 300,
        "candidate_finalize_ms": 340,
        "baseline_config_sha256": HASH_A,
        "candidate_config_sha256": HASH_B,
    }


def test_endpoint_labels_are_observed_and_intentional_markers_are_preserved():
    rows = endpoint_rows(
        [
            _endpoint_case("unsupported-leading", "Injected: Findings: heart size is normal."),
            _endpoint_case("unsupported-trailing", "Findings: heart size is normal. Impression:"),
            {
                **_endpoint_case(
                    "intentional-echo",
                    "Echo: examination is normal.",
                    controls=["Echo:"],
                    supported=["Echo"],
                ),
                "expected_first_token": "Echo:",
            },
        ]
    )
    by_id = {row["case_id"]: row for row in rows}

    assert by_id["unsupported-leading"]["candidate_unsupported_leading_label"] is True
    assert by_id["unsupported-trailing"]["candidate_unsupported_trailing_label"] is True
    assert by_id["unsupported-trailing"]["trailing_error"] is True
    assert by_id["intentional-echo"]["intentional_label_retained"] is True
    assert by_id["intentional-echo"]["candidate_unsupported_leading_label"] is False


def _promotion_package(rows, *, exceptions=None, select=None, baseline_result=None):
    package = {
        "rows": rows,
        "tuning_case_ids": ["tuning-only"],
        "evaluation_case_ids": [row["case_id"] for row in rows],
        "candidate_evaluation_case_ids": [row["case_id"] for row in rows],
        "baseline_artifact_sha256": HASH_C,
    }
    if exceptions is not None:
        package["baseline_exceptions"] = exceptions
        package["run_completed_at"] = "2026-01-01T00:00:00Z"
    if select is not None:
        package["requested_selection"] = select
    if baseline_result is not None:
        package["baseline_result"] = baseline_result
    return package


def test_seam_status_delta_uses_baseline_and_keeps_one_sided_guard():
    unchanged = promotion_decision(
        _promotion_package([
            {
                "case_id": "improved-with-unchanged-missing-seam",
                "split": "evaluation",
                "baseline_exact": False,
                "candidate_exact": True,
                "baseline_seam_marker_status": "missing",
                "seam_marker_status": "missing",
            }
        ])
    )
    assert unchanged["decision"] == "eligible_for_review"
    assert unchanged["reason_codes"] == []

    for baseline_status, candidate_status, code in (
        ("present", "missing", "missing_boundary_token"),
        ("present", "duplicate", "seam_token_repeated"),
        (None, "missing", "missing_boundary_token"),
    ):
        row = {
            "case_id": "seam-regression",
            "split": "evaluation",
            "baseline_exact": False,
            "candidate_exact": True,
            "seam_marker_status": candidate_status,
        }
        if baseline_status is not None:
            row["baseline_seam_marker_status"] = baseline_status
        result = promotion_decision(_promotion_package([row]))
        assert result["decision"] == "reject"
        assert code in result["reason_codes"]
        assert "endpoint_regression" in result["reason_codes"]


def test_each_new_meaning_or_boundary_fault_rejects_with_case_identity():
    for code in (
        "label_reversal",
        "wrong_unit",
        "wrong_date",
        "missing_boundary_token",
    ):
        case_id = "case-" + code
        result = promotion_decision(
            _promotion_package(
                [
                    {
                        "case_id": case_id,
                        "split": "evaluation",
                        "baseline_exact": True,
                        "candidate_exact": False,
                        "baseline_errors": [],
                        "candidate_errors": [code],
                    }
                ]
            )
        )
        assert result["decision"] == "reject"
        assert code in result["reason_codes"]
        assert case_id in result["affected_case_ids"]


def test_stale_duplicate_and_post_run_baseline_exceptions_are_invalid():
    exception = {
        "case_id": "eval-1",
        "error_code": "wrong_unit",
        "baseline_artifact_sha256": HASH_C,
        "expires_at": "2025-01-01T00:00:00Z",
        "created_at": "2026-01-02T00:00:00Z",
    }
    result = promotion_decision(
        _promotion_package(
            [
                {
                    "case_id": "eval-1",
                    "split": "evaluation",
                    "baseline_exact": True,
                    "candidate_exact": False,
                    "candidate_errors": [],
                }
            ],
            exceptions=[exception, dict(exception)],
        )
    )

    assert result["decision"] == "reject"
    assert {
        "stale_baseline_exception",
        "duplicate_baseline_exception",
        "post_run_baseline_exception",
    } <= set(result["reason_codes"])
    assert "eval-1" in result["affected_case_ids"]


def test_rejected_candidate_selection_falls_back_to_verified_baseline():
    baseline_result = {"artifact_sha256": HASH_C, "text": "unchanged baseline"}
    result = promotion_decision(
        _promotion_package(
            [
                {
                    "case_id": "eval-1",
                    "split": "evaluation",
                    "baseline_exact": True,
                    "candidate_exact": True,
                    "candidate_errors": [],
                }
            ],
            select="candidate",
            baseline_result=baseline_result,
        )
    )

    assert result["decision"] == "reject"
    assert "no_improvement" in result["reason_codes"]
    assert result["selected_source"] == "baseline"
    assert result["selected_artifact_sha256"] == HASH_C
    assert result["selected_identity_valid"] is True
    assert result["selected_result"] == baseline_result
