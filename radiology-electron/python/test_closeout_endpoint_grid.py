"""Draft acceptance contract for #98 endpoint and overlap measurement.

All rows are synthetic. ``endpoint_rows(cases)`` is expected to emit one
bounded row per predeclared case/window, retaining independent leading and
trailing observations, silence/voice/rate strata, timings, and both config
hashes. This does not attribute a single-window error to a seam.
"""

from closeout_model_gate import endpoint_rows
from test_real_model_smoke import SAMPLE_RATE, schedule_windows


BASE_CONFIG = "a" * 64
CANDIDATE_CONFIG = "b" * 64


def _grid_cases():
    return [
        {
            "case_id": "single-short-heading-loss",
            "split_id": "holdout-short-1",
            "voice": "voice-a",
            "preceding_silence_ms": 80,
            "rate_wpm": 100,
            "window_id": "single-1",
            "window_start_s": 0.0,
            "window_end_s": 5.2,
            "overlap": None,
            "expected_first_token": "Findings:",
            "expected_last_token": "normal.",
            "supported_labels": ["Findings"],
            "intentional_marker_controls": [],
            "baseline_text": "Findings: Heart size is normal.",
            "candidate_text": ": Heart size is normal.",
            "baseline_finalize_ms": 320,
            "candidate_finalize_ms": 410,
            "baseline_config_sha256": BASE_CONFIG,
            "candidate_config_sha256": CANDIDATE_CONFIG,
        },
        {
            "case_id": "intentional-echo-label",
            "split_id": "holdout-label-1",
            "voice": "voice-b",
            "preceding_silence_ms": 420,
            "rate_wpm": 165,
            "window_id": "single-2",
            "window_start_s": 0.0,
            "window_end_s": 4.7,
            "overlap": None,
            "expected_first_token": "Echo:",
            "expected_last_token": "unchanged.",
            "supported_labels": ["Echo"],
            "intentional_marker_controls": ["Echo:"],
            "baseline_text": "Echo: examination is unchanged.",
            "candidate_text": "Echo: examination is unchanged.",
            "baseline_finalize_ms": 540,
            "candidate_finalize_ms": 590,
            "baseline_config_sha256": BASE_CONFIG,
            "candidate_config_sha256": CANDIDATE_CONFIG,
        },
        {
            "case_id": "overlap-left-side",
            "split_id": "holdout-boundary-1",
            "voice": "voice-a",
            "preceding_silence_ms": 120,
            "rate_wpm": 165,
            "window_id": "window-left",
            "window_start_s": 0.0,
            "window_end_s": 20.0,
            "overlap": {
                "overlap_id": "seam-1",
                "side": "left",
                "start_s": 18.0,
                "end_s": 20.0,
            },
            "seam_marker": {"expected": "seam-1", "observed": []},
            "expected_first_token": "Findings:",
            "expected_last_token": "clear.",
            "supported_labels": ["Findings"],
            "intentional_marker_controls": [],
            "baseline_text": "Findings: Left lung is clear.",
            "candidate_text": "Findings: Left lung is clear.",
            "baseline_finalize_ms": 700,
            "candidate_finalize_ms": 740,
            "baseline_config_sha256": BASE_CONFIG,
            "candidate_config_sha256": CANDIDATE_CONFIG,
        },
        {
            "case_id": "overlap-right-side",
            "split_id": "holdout-boundary-1",
            "voice": "voice-a",
            "preceding_silence_ms": 120,
            "rate_wpm": 165,
            "window_id": "window-right",
            "window_start_s": 18.0,
            "window_end_s": 38.0,
            "overlap": {
                "overlap_id": "seam-1",
                "side": "right",
                "start_s": 18.0,
                "end_s": 20.0,
            },
            "seam_marker": {
                "expected": "seam-1",
                "observed": ["seam-1", "seam-1"],
            },
            "expected_first_token": "Right",
            "expected_last_token": "clear.",
            "supported_labels": [],
            "intentional_marker_controls": [],
            "baseline_text": "Right base is clear.",
            "candidate_text": "Right base is",
            "baseline_finalize_ms": 720,
            "candidate_finalize_ms": 760,
            "baseline_config_sha256": BASE_CONFIG,
            "candidate_config_sha256": CANDIDATE_CONFIG,
        },
        {
            "case_id": "soft-ending-single-window",
            "split_id": "holdout-soft-1",
            "voice": "voice-b",
            "preceding_silence_ms": 80,
            "rate_wpm": 100,
            "window_id": "single-3",
            "window_start_s": 0.0,
            "window_end_s": 6.1,
            "overlap": None,
            "expected_first_token": "Lungs:",
            "expected_last_token": "pneumothorax.",
            "supported_labels": ["Lungs"],
            "intentional_marker_controls": [],
            "baseline_text": "Lungs: no pneumothorax.",
            "candidate_text": "Lungs: no pneumothorax.",
            "baseline_finalize_ms": 350,
            "candidate_finalize_ms": 430,
            "baseline_config_sha256": BASE_CONFIG,
            "candidate_config_sha256": CANDIDATE_CONFIG,
        },
    ]


def test_endpoint_rows_keep_separate_errors_controls_strata_and_overlap_sides():
    rows = endpoint_rows(_grid_cases())
    by_case = {row["case_id"]: row for row in rows}

    assert len(rows) == 5
    assert set(by_case) == {
        "single-short-heading-loss",
        "intentional-echo-label",
        "overlap-left-side",
        "overlap-right-side",
        "soft-ending-single-window",
    }
    assert by_case["single-short-heading-loss"]["leading_error"] is True
    assert by_case["single-short-heading-loss"]["trailing_error"] is False
    assert by_case["overlap-right-side"]["leading_error"] is False
    assert by_case["overlap-right-side"]["trailing_error"] is True
    assert by_case["overlap-left-side"]["seam_marker_status"] == "missing"
    assert by_case["overlap-right-side"]["seam_marker_status"] == "duplicate"
    assert by_case["intentional-echo-label"]["intentional_label_retained"] is True
    assert by_case["soft-ending-single-window"]["trailing_error"] is False

    left = by_case["overlap-left-side"]
    right = by_case["overlap-right-side"]
    assert left["overlap"]["overlap_id"] == right["overlap"]["overlap_id"] == "seam-1"
    assert left["overlap"]["side"] == "left"
    assert right["overlap"]["side"] == "right"
    assert left["overlap"]["start_s"] == right["overlap"]["start_s"] == 18.0
    assert left["overlap"]["end_s"] == right["overlap"]["end_s"] == 20.0
    assert (left["window_start_s"], left["window_end_s"]) == (0.0, 20.0)
    assert (right["window_start_s"], right["window_end_s"]) == (18.0, 38.0)
    assert all(row["baseline_config_sha256"] == BASE_CONFIG for row in rows)
    assert all(row["candidate_config_sha256"] == CANDIDATE_CONFIG for row in rows)
    assert all(row["baseline_finalize_ms"] > 0 for row in rows)
    assert all(row["candidate_finalize_ms"] > 0 for row in rows)
    assert {
        case_id: (row["baseline_finalize_ms"], row["candidate_finalize_ms"])
        for case_id, row in by_case.items()
    } == {
        "single-short-heading-loss": (320, 410),
        "intentional-echo-label": (540, 590),
        "overlap-left-side": (700, 740),
        "overlap-right-side": (720, 760),
        "soft-ending-single-window": (350, 430),
    }
    assert {row["preceding_silence_ms"] for row in rows} == {80, 120, 420}
    assert {row["voice"] for row in rows} == {"voice-a", "voice-b"}
    assert {row["rate_wpm"] for row in rows} == {100, 165}


def test_scheduler_sample_counts_emit_keep_intervals_for_each_seam_side():
    total_samples = int(43.8 * SAMPLE_RATE)
    scheduled = schedule_windows(total_samples)
    assert scheduled == [
        (0, 320000, 0.0, 19.0),
        (288000, 608000, 1.0, 19.0),
        (576000, 700800, 1.0, None),
    ]

    seam_cases = []
    specs = [
        (0, "scheduler-seam-1-left", "seam-1", "left", 18.0, 20.0, []),
        (1, "scheduler-seam-1-right", "seam-1", "right", 18.0, 20.0, ["seam-1"]),
        (1, "scheduler-seam-2-left", "seam-2", "left", 36.0, 38.0, ["seam-2"]),
        (
            2,
            "scheduler-seam-2-right",
            "seam-2",
            "right",
            36.0,
            38.0,
            ["seam-2", "seam-2"],
        ),
    ]
    for index, case_id, seam_id, side, overlap_start, overlap_end, observed in specs:
        first_sample, end_sample, keep_from_s, keep_to_s = scheduled[index]
        seam_cases.append(
            {
                "case_id": case_id,
                "split_id": "scheduler-holdout-43s8",
                "voice": "voice-a",
                "preceding_silence_ms": 120,
                "rate_wpm": 165,
                "sample_rate": SAMPLE_RATE,
                "total_samples": total_samples,
                "window_start_sample": first_sample,
                "window_end_sample": end_sample,
                "keep_from_s": keep_from_s,
                "keep_to_s": keep_to_s,
                "overlap": {
                    "overlap_id": seam_id,
                    "side": side,
                    "start_s": overlap_start,
                    "end_s": overlap_end,
                },
                "seam_marker": {"expected": seam_id, "observed": observed},
                "expected_first_token": "Findings:",
                "expected_last_token": "clear.",
                "supported_labels": ["Findings"],
                "intentional_marker_controls": [],
                "baseline_text": "Findings: the lung is clear.",
                "candidate_text": "Findings: the lung is clear.",
                "baseline_config_sha256": BASE_CONFIG,
                "candidate_config_sha256": CANDIDATE_CONFIG,
                "baseline_finalize_ms": 700 + index * 100,
                "candidate_finalize_ms": 740 + index * 100,
            }
        )

    rows = endpoint_rows(seam_cases)
    by_case = {row["case_id"]: row for row in rows}
    assert len(rows) == 4
    expected_schedule_fields = {
        "scheduler-seam-1-left": (0, 320000, 0.0, 19.0),
        "scheduler-seam-1-right": (288000, 608000, 1.0, 19.0),
        "scheduler-seam-2-left": (288000, 608000, 1.0, 19.0),
        "scheduler-seam-2-right": (576000, 700800, 1.0, None),
    }
    for case_id, expected in expected_schedule_fields.items():
        row = by_case[case_id]
        assert (
            row["window_start_sample"],
            row["window_end_sample"],
            row["keep_from_s"],
            row["keep_to_s"],
        ) == expected
        assert row["window_start_s"] == row["window_start_sample"] / SAMPLE_RATE
        assert row["window_end_s"] == row["window_end_sample"] / SAMPLE_RATE
    assert by_case["scheduler-seam-1-left"]["seam_marker_status"] == "missing"
    assert by_case["scheduler-seam-2-right"]["seam_marker_status"] == "duplicate"
