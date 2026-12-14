"""Draft acceptance contract for #98 candidate promotion decisions.

Synthetic scored rows prove that a higher aggregate exact-match count cannot
hide a spurious label, dropped final word, repeated seam token, or tuning/holdout
reuse. The no-regression control is eligible for review on an independent
holdout; it does not authorize shipping or remove the unchanged baseline.

Proposed API: ``promotion_decision(package)`` returns a decision, exact-match
denominator/counts, all affected case IDs and reason codes, and an unchanged
baseline option.
"""

from closeout_model_gate import captured_promotion_rows, endpoint_rows, promotion_decision
from closeout_worker_capture import compare_endpoints, report_case


def _harmful_candidate_package():
    rows = [
        {
            "case_id": "heading-recovered-1",
            "split": "evaluation",
            "baseline_exact": False,
            "candidate_exact": True,
            "candidate_errors": [],
        },
        {
            "case_id": "heading-recovered-2",
            "split": "evaluation",
            "baseline_exact": False,
            "candidate_exact": True,
            "candidate_errors": [],
        },
        {
            "case_id": "unsupported-label-added",
            "split": "evaluation",
            "baseline_exact": True,
            "candidate_exact": False,
            "candidate_errors": ["unsupported_label_added"],
        },
        {
            "case_id": "final-word-dropped",
            "split": "evaluation",
            "baseline_exact": True,
            "candidate_exact": False,
            "candidate_errors": ["final_word_dropped"],
        },
        {
            "case_id": "seam-token-repeated",
            "split": "evaluation",
            "baseline_exact": True,
            "candidate_exact": False,
            "candidate_errors": ["seam_token_repeated"],
        },
        {
            "case_id": "date-recovered",
            "split": "evaluation",
            "baseline_exact": False,
            "candidate_exact": True,
            "candidate_errors": [],
        },
        {
            "case_id": "unit-recovered",
            "split": "evaluation",
            "baseline_exact": False,
            "candidate_exact": True,
            "candidate_errors": [],
        },
    ]
    evaluation_ids = [row["case_id"] for row in rows]
    return {
        "rows": rows,
        "tuning_case_ids": ["tuning-only"],
        "evaluation_case_ids": evaluation_ids,
        "candidate_evaluation_case_ids": evaluation_ids + ["tuning-only"],
        "baseline_artifact_sha256": "c" * 64,
    }


def test_guard_rejects_tradeoffs_and_tuning_reuse_even_when_exact_matches_rise():
    result = promotion_decision(_harmful_candidate_package())

    assert result["decision"] == "reject"
    assert result["exact_match_counts"] == {
        "baseline": 3,
        "candidate": 4,
        "denominator": 7,
    }
    assert result["exact_match_counts"]["candidate"] > result["exact_match_counts"]["baseline"]
    assert set(result["affected_case_ids"]) == {
        "unsupported-label-added",
        "final-word-dropped",
        "seam-token-repeated",
        "tuning-only",
    }
    assert {
        "unsupported_label_added",
        "final_word_dropped",
        "seam_token_repeated",
        "holdout_contamination",
    } <= set(result["reason_codes"])
    assert result["baseline_option_available"] is True
    assert result["baseline_artifact_sha256"] == "c" * 64


def _clean_comparison(*, improves):
    case_ids = ["control-a", "control-b"]
    return {
        "rows": [
            {
                "case_id": case_id,
                "split": "evaluation",
                "baseline_exact": not improves or case_id == "control-b",
                "candidate_exact": True,
                "candidate_errors": [],
            }
            for case_id in case_ids
        ],
        "tuning_case_ids": ["tuning-only"],
        "evaluation_case_ids": case_ids,
        "candidate_evaluation_case_ids": case_ids,
        "baseline_artifact_sha256": "d" * 64,
    }


def test_empty_tuning_case_ids_reject_an_improving_candidate():
    package = _clean_comparison(improves=True)
    package["tuning_case_ids"] = []

    result = promotion_decision(package)

    assert result["decision"] == "reject"
    assert "empty_tuning" in result["reason_codes"]


def test_tied_candidate_does_not_displace_the_baseline():
    result = promotion_decision(_clean_comparison(improves=False))
    assert result["decision"] == "reject"
    assert "no_improvement" in result["reason_codes"]
    assert result["exact_match_counts"] == {
        "baseline": 2, "candidate": 2, "denominator": 2,
    }
    assert result["baseline_option_available"] is True
    assert result["baseline_artifact_sha256"] == "d" * 64


def _captured_endpoint_comparison(case_id, candidate_text):
    return endpoint_rows([
        {
            "case_id": case_id,
            "split_id": "holdout-" + case_id,
            "voice": "voice-a",
            "preceding_silence_ms": 100,
            "rate_wpm": 150,
            "window_start_s": 0.0,
            "window_end_s": 5.0,
            "expected_first_token": "Findings:",
            "expected_last_token": "normal.",
            "supported_labels": ["Findings"],
            "intentional_marker_controls": [],
            "baseline_text": "Findings: heart size is normal.",
            "candidate_text": candidate_text,
            "baseline_finalize_ms": 300,
            "candidate_finalize_ms": 340,
            "baseline_config_sha256": "a" * 64,
            "candidate_config_sha256": "b" * 64,
        }
    ])[0]


def _captured_package(candidate_endpoint_text):
    ids = ["exact-gain", "endpoint-case"]
    endpoints = {
        case_id: _captured_endpoint_comparison(case_id, text)
        for case_id, text in (
            ("exact-gain", "Findings: heart size is normal."),
            ("endpoint-case", candidate_endpoint_text),
        )
    }
    grid = {
        case_id: {
            "baseline": {"exact": False, "errors": []},
            "leading": {
                "exact": case_id == "exact-gain",
                "errors": [],
                "endpoint_comparison": endpoints[case_id],
            },
        }
        for case_id in ids
    }
    return {
        "rows": captured_promotion_rows(grid, ids, "leading"),
        "tuning_case_ids": ["tuning-only"],
        "evaluation_case_ids": ids,
        "candidate_evaluation_case_ids": ids,
        "baseline_artifact_sha256": "c" * 64,
    }


def test_real_package_rows_reject_endpoint_regressions_and_keep_clean_gain_eligible():
    harmful = _captured_package("Findings: heart size is normal. Impression:")
    harmful_row = next(row for row in harmful["rows"] if row["case_id"] == "endpoint-case")
    assert harmful_row["baseline_endpoint_errors"] == []
    assert "unsupported_label_added" in harmful_row["candidate_endpoint_errors"]

    rejected = promotion_decision(harmful)
    assert rejected["decision"] == "reject"
    assert "unsupported_label_added" in rejected["reason_codes"]
    assert "endpoint_regression" in rejected["reason_codes"]
    assert "endpoint-case" in rejected["affected_case_ids"]
    assert rejected["exact_match_counts"] == {"baseline": 0, "candidate": 1, "denominator": 2}
    assert rejected["selected_source"] == "baseline"

    clean = promotion_decision(_captured_package("Findings: heart size is normal."))
    assert clean["decision"] == "eligible_for_review"
    assert clean["reason_codes"] == []
    assert clean["exact_match_counts"] == {"baseline": 0, "candidate": 1, "denominator": 2}
    assert clean["selected_source"] == "baseline"


def _reported_case(case_id, expected_text, actual_text, seams, *, shift, arm):
    case = {
        "case_id": case_id,
        "case_sha256": "e" * 64,
        "split": "evaluation",
        "expected_text": expected_text,
        "seam": seams,
        "voice": "voice-a",
        "rate": 150,
        "variant": "seam-control",
        "preceding_silence_ms": 100,
        "samples": 10000,
    }
    windows = [{
        "first": 0,
        "end": 13200,
        "keep_from_s": 0.0,
        "keep_to_s": None,
        "raw_text": actual_text,
        "text": actual_text,
        "finalize_ms": 300,
    }]
    return case, report_case(case, windows, shift, arm)


def _reported_seam_package(baseline_seam_text, candidate_seam_text):
    seam_case = {
        "case_id": "e-seam",
        "expected_text": "Findings: diaphragm contour clear.",
        "seams": [
            {"word": "diaphragm", "sample": 100, "kept_side": "left"},
            {"word": "contour", "sample": 200, "kept_side": "right"},
        ],
    }
    gain_case = {
        "case_id": "gain",
        "expected_text": "Findings: left lung is clear.",
        "seams": [],
    }
    grid = {}
    for spec in (seam_case, gain_case):
        case_id, expected = spec["case_id"], spec["expected_text"]
        baseline_text = baseline_seam_text if case_id == "e-seam" else "Findings: left lung clear."
        candidate_text = candidate_seam_text if case_id == "e-seam" else expected
        case, baseline = _reported_case(
            case_id, expected, baseline_text, spec["seams"], shift=0, arm="baseline"
        )
        _, candidate = _reported_case(
            case_id, expected, candidate_text, spec["seams"], shift=3200, arm="leading"
        )
        candidate["endpoint_comparison"] = compare_endpoints(case, baseline, candidate)
        grid[case_id] = {"baseline": baseline, "leading": candidate}

    ids = ["e-seam", "gain"]
    rows = captured_promotion_rows(grid, ids, "leading")
    return {
        "rows": rows,
        "tuning_case_ids": ["tuning-only"],
        "evaluation_case_ids": ids,
        "candidate_evaluation_case_ids": ids,
        "baseline_artifact_sha256": "c" * 64,
    }, grid


def test_real_report_path_rejects_marker_identity_swaps_without_changing_error_ledger():
    package, grid = _reported_seam_package(
        "Findings: contour clear.",
        "Findings: diaphragm clear.",
    )
    baseline = grid["e-seam"]["baseline"]
    candidate = grid["e-seam"]["leading"]

    assert baseline["errors"] == candidate["errors"] == ["seam_marker_missing"]
    assert [row["source_sample"] for row in baseline["seam_markers"]] == [100, 200]
    assert [row["source_sample"] for row in candidate["seam_markers"]] == [100, 200]
    assert [row["status"] for row in baseline["seam_markers"]] == ["missing", "retained"]
    assert [row["status"] for row in candidate["seam_markers"]] == ["retained", "missing"]
    assert [row["sample"] for row in candidate["seam_markers"]] == [3300, 3400]

    result = promotion_decision(package)
    assert result["decision"] == "reject"
    assert "seam_marker_missing" in result["reason_codes"]
    assert "endpoint_regression" in result["reason_codes"]
    assert "e-seam" in result["affected_case_ids"]
    assert result["exact_match_counts"] == {"baseline": 0, "candidate": 1, "denominator": 2}


def test_real_report_path_allows_same_missing_marker_and_rejects_new_duplicate():
    unchanged, _ = _reported_seam_package(
        "Findings: contour clear.",
        "Findings: contour clear.",
    )
    allowed = promotion_decision(unchanged)
    assert allowed["decision"] == "eligible_for_review"
    assert allowed["reason_codes"] == []
    assert allowed["exact_match_counts"] == {"baseline": 0, "candidate": 1, "denominator": 2}

    duplicated, _ = _reported_seam_package(
        "Findings: diaphragm diaphragm contour clear.",
        "Findings: diaphragm contour contour clear.",
    )
    rejected = promotion_decision(duplicated)
    assert rejected["decision"] == "reject"
    assert "seam_marker_duplicate" in rejected["reason_codes"]
    assert "endpoint_regression" in rejected["reason_codes"]
    assert rejected["exact_match_counts"] == {"baseline": 0, "candidate": 1, "denominator": 2}


def test_promotion_rejects_mismatched_explicit_seam_marker_sets():
    package = _clean_comparison(improves=True)
    package["rows"][0]["baseline_seam_markers"] = []
    package["rows"][0]["candidate_seam_markers"] = [
        {"source_sample": 100, "word": "diaphragm", "status": "missing"},
    ]

    result = promotion_decision(package)

    assert result["decision"] == "reject"
    assert "invalid_seam_marker_observation" in result["reason_codes"]
    assert "control-a" in result["affected_case_ids"]


def test_improvement_without_regression_is_eligible_for_review():
    result = promotion_decision(_clean_comparison(improves=True))
    assert result["decision"] == "eligible_for_review"
    assert result["reason_codes"] == []
    assert result["exact_match_counts"] == {
        "baseline": 1, "candidate": 2, "denominator": 2,
    }
    assert result["baseline_option_available"] is True
    assert result["baseline_artifact_sha256"] == "d" * 64
    assert result["evaluation_case_ids"] == ["control-a", "control-b"]
