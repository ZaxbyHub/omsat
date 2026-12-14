"""Draft acceptance contract for #98 candidate promotion decisions.

Synthetic scored rows prove that a higher aggregate exact-match count cannot
hide a spurious label, dropped final word, repeated seam token, or tuning/holdout
reuse. The no-regression control is eligible for review on an independent
holdout; it does not authorize shipping or remove the unchanged baseline.

Proposed API: ``promotion_decision(package)`` returns a decision, exact-match
denominator/counts, all affected case IDs and reason codes, and an unchanged
baseline option.
"""

from closeout_model_gate import promotion_decision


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


def test_tied_candidate_does_not_displace_the_baseline():
    result = promotion_decision(_clean_comparison(improves=False))
    assert result["decision"] == "reject"
    assert "no_improvement" in result["reason_codes"]
    assert result["exact_match_counts"] == {
        "baseline": 2, "candidate": 2, "denominator": 2,
    }
    assert result["baseline_option_available"] is True
    assert result["baseline_artifact_sha256"] == "d" * 64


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
