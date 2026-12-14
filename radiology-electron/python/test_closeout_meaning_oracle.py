"""Draft acceptance contract for the #97 hand-labeled meaning oracle.

These fixtures are deliberately synthetic. They specify scorer behavior and
split hygiene; they are not evidence about worker, Electron, or model runtime.

Proposed API: ``score_text(records)`` returns ``rows``, category ``counts``,
case ``identities``, and ``denominators``. ``validate_split`` accepts a mapping
of split name to raw JSON-like case records and returns ``valid`` plus
structured ``errors``. Production may add fields, but these observations must
remain stable.
"""

from closeout_model_gate import score_text, validate_split


def _oracle_cases():
    return [
        {
            "case_id": "label-exact",
            "expected": {
                "labels": {
                    "pulmonary_edema": {
                        "expected": "present",
                        "context": "pulmonary edema",
                        "witnesses": {
                            "present": ["some evidence of pulmonary edema"],
                            "absent": ["no evidence of pulmonary edema"],
                        },
                    }
                },
                "measurements": {
                    "nodule": {
                        "value": 5,
                        "unit": "mm",
                        "context": "nodule",
                        "witnesses": {
                            "exact": ["5 mm nodule"],
                            "wrong_unit": ["5 cm nodule"],
                        },
                    }
                },
                "dates": {
                    "study": {
                        "value": "2025-03-01",
                        "context": "study date",
                        "witnesses": {
                            "exact": ["Study date: 2025-03-01"],
                            "wrong": ["Study date: 2025-03-02"],
                        },
                    }
                },
                "required_headings": ["Findings"],
            },
            "text": (
                "Findings: There is some evidence of pulmonary edema. "
                "A 5 mm nodule is present. Study date: 2025-03-01."
            ),
        },
        {
            "case_id": "label-opposite",
            "expected": {
                "labels": {
                    "pulmonary_edema": {
                        "expected": "present",
                        "context": "pulmonary edema",
                        "witnesses": {
                            "present": ["some evidence of pulmonary edema"],
                            "absent": ["no evidence of pulmonary edema"],
                        },
                    }
                }
            },
            "text": "There is no evidence of pulmonary edema.",
        },
        {
            "case_id": "label-missing",
            "expected": {
                "labels": {
                    "pneumothorax": {
                        "expected": "absent",
                        "context": "pneumothorax",
                        "witnesses": {
                            "absent": ["no pneumothorax"],
                            "present": ["pneumothorax is present"],
                        },
                    }
                }
            },
            "text": "The lungs are clear.",
        },
        {
            "case_id": "label-ambiguous",
            "expected": {
                "labels": {
                    "pulmonary_edema": {
                        "expected": "present",
                        "context": "pulmonary edema",
                        "witnesses": {
                            "present": ["some evidence of pulmonary edema"],
                            "absent": ["no evidence of pulmonary edema"],
                        },
                    }
                }
            },
            "text": (
                "There is some evidence of pulmonary edema, but no evidence "
                "of pulmonary edema."
            ),
        },
        {
            "case_id": "unit-wrong",
            "expected": {
                "measurements": {
                    "nodule": {
                        "value": 5,
                        "unit": "mm",
                        "context": "nodule",
                        "witnesses": {
                            "exact": ["5 mm nodule"],
                            "wrong_unit": ["5 cm nodule"],
                        },
                    }
                }
            },
            "text": "A 5 cm nodule is present.",
        },
        {
            "case_id": "date-wrong",
            "expected": {
                "dates": {
                    "study": {
                        "value": "2025-03-01",
                        "context": "study date",
                        "witnesses": {
                            "exact": ["Study date: 2025-03-01"],
                            "wrong": ["Study date: 2025-03-02"],
                        },
                    }
                }
            },
            "text": "Study date: 2025-03-02.",
        },
        {
            "case_id": "heading-stripped",
            "expected": {"required_headings": ["Impression"]},
            "text": ": Acute segmental embolus.",
        },
    ]


def test_hand_labeled_fixture_reports_counts_identities_and_denominators():
    result = score_text(_oracle_cases())

    assert result["denominators"] == {
        "labels": 4,
        "measurements": 2,
        "dates": 2,
        "headings": 2,
    }
    assert result["counts"] == {
        "labels": {"exact": 1, "opposite": 1, "missing": 1, "ambiguous": 1},
        "measurements": {"exact": 1, "wrong": 1},
        "dates": {"exact": 1, "wrong": 1},
        "headings": {"present": 1, "missing": 1},
    }
    assert result["identities"] == {
        "labels": {
            "exact": ["label-exact"],
            "opposite": ["label-opposite"],
            "missing": ["label-missing"],
            "ambiguous": ["label-ambiguous"],
        },
        "measurements": {"exact": ["label-exact"], "wrong": ["unit-wrong"]},
        "dates": {"exact": ["label-exact"], "wrong": ["date-wrong"]},
        "headings": {
            "present": ["label-exact"],
            "missing": ["heading-stripped"],
        },
    }


def test_seeded_new_reversal_and_unit_change_are_named_as_failures():
    controls = [
        {
            "case_id": "seed-new-reversal",
            "expected": {
                "labels": {
                    "pleural_effusion": {
                        "expected": "present",
                        "context": "pleural effusion",
                        "witnesses": {
                            "present": ["pleural effusion is present"],
                            "absent": ["no pleural effusion"],
                        },
                    }
                }
            },
            "text": "There is no pleural effusion.",
        },
        {
            "case_id": "seed-changed-unit",
            "expected": {
                "measurements": {
                    "lesion": {
                        "value": 8,
                        "unit": "mm",
                        "context": "lesion",
                        "witnesses": {
                            "exact": ["lesion measures 8 mm"],
                            "wrong_unit": ["lesion measures 8 cm"],
                        },
                    }
                }
            },
            "text": "The lesion measures 8 cm.",
        },
    ]

    result = score_text(controls)

    assert result["denominators"] == {"labels": 1, "measurements": 1}
    assert result["identities"]["labels"]["opposite"] == ["seed-new-reversal"]
    assert result["identities"]["measurements"]["wrong"] == ["seed-changed-unit"]


def test_split_validation_rejects_empty_and_content_overlapping_holdout():
    valid = validate_split(
        {
            "tuning": [{"case_id": "t-1", "content": "left base is clear"}],
            "evaluation": [{"case_id": "e-1", "content": "right base is clear"}],
        }
    )
    assert valid["valid"] is True
    assert valid["errors"] == []

    empty = validate_split(
        {"tuning": [{"case_id": "t-1", "content": "training note"}], "evaluation": []}
    )
    assert empty["valid"] is False
    assert any(error["code"] == "empty_evaluation" for error in empty["errors"])

    leaked = validate_split(
        {
            "tuning": [
                {"case_id": "t-original", "content": "same report: 5 mm nodule"}
            ],
            "evaluation": [
                {"case_id": "e-copy", "content": "same report: 5 mm nodule"}
            ],
        }
    )
    assert leaked["valid"] is False
    assert any(
        error["code"] == "content_overlap"
        and set(error["case_ids"]) == {"t-original", "e-copy"}
        for error in leaked["errors"]
    )
