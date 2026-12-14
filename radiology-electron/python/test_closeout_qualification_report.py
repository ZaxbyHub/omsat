from copy import deepcopy

import pytest

from closeout_qualification_report import compare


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
