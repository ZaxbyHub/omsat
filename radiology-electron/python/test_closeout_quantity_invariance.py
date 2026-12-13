"""Issue #89: optional text rewriting preserves quantities across stage settings."""

import sys
from types import SimpleNamespace

import pytest

import inference_worker as iw


class _Suggestion:
    def __init__(self, term, distance):
        self.term = term
        self.distance = distance


class _CandidateChecker:
    """Return deterministic harmful candidates for selected tokens."""

    def __init__(self, candidates):
        self.candidates = candidates
        self.looked_up = []

    def lookup(self, token, *_args, **_kwargs):
        self.looked_up.append(token)
        candidate = self.candidates.get(token)
        return [] if candidate is None else [_Suggestion(candidate, 1)]

    def lookup_compound(self, phrase, *_args, **_kwargs):
        raise AssertionError(f"digit-bearing phrases must not use compound lookup: {phrase}")


QUANTITIES = "1.2 cm 4.2 cm 11.2 cm 7x9 mm -5 to +5 mm 1.5 cm"


@pytest.fixture
def candidate_symspell(monkeypatch):
    checker = _CandidateChecker(
        {
            "1.2": "t12",
            "4.2": "t12",
            "11.2": "t12",
            "7x9": "xxx",
            "+5": "5",
            "1.5": "15",
        }
    )
    monkeypatch.setitem(
        sys.modules, "symspellpy", SimpleNamespace(Verbosity=SimpleNamespace(CLOSEST=0))
    )
    monkeypatch.setattr(iw, "_get_symspell", lambda: checker)
    return checker


@pytest.mark.parametrize(
    ("abbreviations", "spell", "expected_prefix"),
    [
        (False, False, "CT"),
        (True, False, "computed tomography"),
        (False, True, "CT"),
        (True, True, "computed tomography"),
    ],
)
def test_quantities_survive_every_optional_stage_combination(
    monkeypatch, candidate_symspell, abbreviations, spell, expected_prefix
):
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", abbreviations)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", spell)
    monkeypatch.setattr(iw, "load_user_vocab", lambda: {})
    monkeypatch.setattr(
        iw,
        "load_abbreviations",
        lambda: {"CT": "computed tomography"} if abbreviations else {},
    )

    result = iw.postprocess_results(f"CT finding {QUANTITIES}", capitalise_start=False)

    assert result == f"{expected_prefix} finding {QUANTITIES}"
    if spell:
        assert candidate_symspell.looked_up
    else:
        assert candidate_symspell.looked_up == []


@pytest.mark.parametrize(
    ("source", "candidate", "expected"),
    [
        ("1.2", "t12", "1.2"),
        ("4.2", "t12", "4.2"),
        ("11.2", "t12", "11.2"),
        ("7x9", "xxx", "7x9"),
        ("+5", "5", "+5"),
        ("1.5", "15", "1.5"),
    ],
)
def test_spell_stage_rejects_digit_bearing_source_tokens(
    monkeypatch, candidate_symspell, source, candidate, expected
):
    assert candidate_symspell.candidates[source] == candidate
    assert iw.medical_spell_correct(source) == expected


def test_optional_stages_remain_off_in_a_clean_environment(monkeypatch):
    monkeypatch.delenv("OMSAT_ABBREVIATIONS", raising=False)
    monkeypatch.delenv("OMSAT_SPELL_CORRECT", raising=False)

    assert iw._env_flag("OMSAT_ABBREVIATIONS") is False
    assert iw._env_flag("OMSAT_SPELL_CORRECT") is False


def test_expansion_rejects_non_equivalent_measurement_rewrites(monkeypatch):
    monkeypatch.setattr(iw, "load_user_vocab", lambda: {})
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", False)
    monkeypatch.setattr(iw, "load_abbreviations", lambda: {
        "1.2": "t12", "cm": "centimeters", "mm": "kilometers", "7x9": "xxx"
    })

    assert iw.postprocess_results("1.2 cm 7x9 mm", capitalise_start=False) == (
        "1.2 centimeters 7x9 mm"
    )


def test_spelling_preserves_an_expanded_unit(monkeypatch, candidate_symspell):
    candidate_symspell.candidates["centimeters"] = "millimeters"
    monkeypatch.setattr(iw, "load_user_vocab", lambda: {})
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", True)
    monkeypatch.setattr(iw, "load_abbreviations", lambda: {"cm": "centimeters"})

    assert iw.postprocess_results("1.2 cm", capitalise_start=False) == "1.2 centimeters"
