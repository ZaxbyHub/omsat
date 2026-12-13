"""Issue #89: established clinical words and explicit corrections outrank guesses."""

import sys
from types import SimpleNamespace

import pytest

import inference_worker as iw


class _Suggestion:
    def __init__(self, term, distance):
        self.term = term
        self.distance = distance


class _CandidateChecker:
    def __init__(self, candidates=None, compounds=None):
        self.candidates = candidates or {}
        self.compounds = compounds or {}
        self.looked_up = []
        self.compounded = []

    def lookup(self, token, *_args, **_kwargs):
        self.looked_up.append(token)
        return [
            _Suggestion(term, distance)
            for term, distance in self.candidates.get(token, [])
        ]

    def lookup_compound(self, phrase, *_args, **_kwargs):
        self.compounded.append(phrase)
        return [
            _Suggestion(term, distance)
            for term, distance in self.compounds.get(phrase, [])
        ]


@pytest.fixture
def checker(monkeypatch):
    value = _CandidateChecker(
        {
            "bibasilar": [("basilar", 1)],
            "1.2": [("t12", 1)],
            "t12": [("tiz", 1)],
            "qzxvterm": [("qzxvtern", 1)],
            "unclear": [("unclearA", 1), ("unclearB", 1)],
        }
    )
    monkeypatch.setitem(
        sys.modules, "symspellpy", SimpleNamespace(Verbosity=SimpleNamespace(CLOSEST=0))
    )
    monkeypatch.setattr(iw, "_get_symspell", lambda: value)
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", False)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", True)
    return value


def test_known_clinical_terms_and_anatomical_level_survive_candidates(checker):
    assert iw.medical_spell_correct("bibasilar T12") == "bibasilar T12"
    assert "bibasilar" not in checker.looked_up
    assert "t12" not in checker.looked_up


def test_explicit_saved_mapping_is_applied_once_without_spell_override(
    monkeypatch, checker
):
    monkeypatch.setattr(iw, "load_user_vocab", lambda: {"misheard": "qzxvterm"})

    assert iw.postprocess_results("misheard 3", capitalise_start=False) == "qzxvterm 3"


def test_equal_rank_alternatives_abstain_from_rewriting(checker):
    assert iw.medical_spell_correct("unclear 3") == "unclear 3"


def test_unique_best_candidate_remains_correctable(monkeypatch, checker):
    value = _CandidateChecker({"misspelt": [("corrected", 1)]})
    monkeypatch.setattr(iw, "_get_symspell", lambda: value)

    assert iw.medical_spell_correct("misspelt 3") == "corrected 3"


def test_digit_bearing_spell_candidate_is_rejected(checker):
    assert iw.medical_spell_correct("plaxor 3") == "plaxor 3"
    assert "plaxor" in checker.looked_up


def test_digit_free_compound_tie_abstains(checker):
    source = "plaxor vextin"
    checker.compounds[source] = [("plaxor vexlin", 1), ("plaxar vextin", 1)]

    assert iw.medical_spell_correct(source) == source
    assert checker.compounded == [source]


def test_unique_compound_candidate_is_corroborated_by_word_lookup(monkeypatch, checker):
    source = "plaxor vextin"
    checker.compounds[source] = [("plaxer vextin", 1)]
    checker.candidates.update({"plaxor": [("plaxer", 1)]})

    assert iw.medical_spell_correct(source) == "plaxer vextin"
    assert checker.compounded == [source]
    assert "plaxor" in checker.looked_up
