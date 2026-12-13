"""Supplemental quantity and whole-value cases for OMSAT #89 and #106."""

import json
import sys
import types
from types import SimpleNamespace

import pytest

import inference_worker as iw

class _Checker:
    def __init__(self):
        self.looked_up = []

    def lookup(self, token, *_args, **_kwargs):
        self.looked_up.append(token)
        candidate = {
            "hounsfield": "houndsfield",
            "units": "unitz",
        }.get(token)
        if candidate is None:
            return []
        return [SimpleNamespace(term=candidate, distance=1)]

    def lookup_compound(self, phrase, *_args, **_kwargs):
        raise AssertionError(f"digit-bearing phrase used compound lookup: {phrase}")


def test_hu_equivalence_survives_spelling(monkeypatch):
    monkeypatch.setitem(
        sys.modules, "symspellpy", SimpleNamespace(Verbosity=SimpleNamespace(CLOSEST=0))
    )
    checker = _Checker()
    monkeypatch.setattr(iw, "_get_symspell", lambda: checker)
    monkeypatch.setattr(iw, "load_user_vocab", lambda: {})
    monkeypatch.setattr(iw, "load_abbreviations", lambda: {"hu": "Hounsfield units"})
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", True)

    assert iw.postprocess_results("40 hu", capitalise_start=False) == (
        "40 Hounsfield units"
    )
    assert "hounsfield" not in checker.looked_up
    assert "units" not in checker.looked_up


def test_unapproved_quantity_adjacent_mappings_stay_verbatim(monkeypatch):
    monkeypatch.setattr(iw, "load_user_vocab", lambda: {})
    monkeypatch.setattr(iw, "load_abbreviations", lambda: {
        "HU": "Hounsfield units",
        "hu": "kilohounsfield",
        "mm": "kilometers",
        "cm": "meters",
        "1.2": "t12",
        "7x9": "xxx",
    })
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", False)

    assert iw.postprocess_results(
        "40 HU 5 hu 1.2 mm 7x9 cm", capitalise_start=False
    ) == "40 HU 5 hu 1.2 mm 7x9 cm"


def test_nonunit_abbreviation_before_quantity_still_expands(monkeypatch):
    monkeypatch.setattr(iw, "load_user_vocab", lambda: {})
    monkeypatch.setattr(
        iw,
        "load_abbreviations",
        lambda: {"CT": "computed tomography", "mm": "millimeters"},
    )
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", False)

    assert iw.postprocess_results("CT 5 mm", capitalise_start=False) == (
        "computed tomography 5 millimeters"
    )


def test_attached_measurements_stay_intact_and_clinical_abbreviations_expand(
    monkeypatch,
):
    class Checker:
        def __init__(self):
            self.looked_up = []

        def lookup(self, token, *_args, **_kwargs):
            self.looked_up.append(token)
            return []

        def lookup_compound(self, *_args, **_kwargs):
            raise AssertionError("digit-bearing phrase used compound lookup")

    abbreviations = {
        "1.2cm": "12",
        "7x9mm": "xxx",
        "7×9mm": "yyy",
        "-5cm": "5",
        "−5hu": "5",
        "SpO2": "oxygen saturation",
        "9-line": "medevac request format",
    }
    source = "1.2cm 7x9mm 7×9mm -5cm −5hu SpO2 T12 9-line"
    expected = (
        "1.2cm 7x9mm 7×9mm -5cm −5hu "
        "oxygen saturation T12 medevac request format"
    )
    checker = Checker()
    monkeypatch.setitem(
        sys.modules, "symspellpy", SimpleNamespace(Verbosity=SimpleNamespace(CLOSEST=0))
    )
    monkeypatch.setattr(iw, "_get_symspell", lambda: checker)
    monkeypatch.setattr(iw, "_get_clinical_lexicon", lambda: frozenset())
    monkeypatch.setattr(iw, "load_user_vocab", lambda: {})
    monkeypatch.setattr(iw, "load_abbreviations", lambda: abbreviations)
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", True)

    assert iw.expand_abbreviations(source, abbreviations) == expected
    assert iw.postprocess_results(source, capitalise_start=False) == expected
    assert not {"1.2cm", "7x9mm", "7×9mm", "-5cm", "−5hu"}.intersection(
        checker.looked_up
    )


def test_plain_numeric_rules_reject_spaced_dimensions_and_ranges(tmp_path, monkeypatch):
    monkeypatch.setattr(iw, "app_data_dir", str(tmp_path))
    iw.invalidate_vocab_cache()
    (tmp_path / "user_vocab.json").write_text(
        json.dumps({"corrections": {"5": "6", "5%": "6%"}}),
        encoding="utf-8",
    )
    source = "5 - 4, 4 - 5, 5 x 7, 7 × 5, 5 mm, 5, 5 5, -5, +5, −5, 5%, –5%, −5%, 1 500, 5.2"
    expected = "5 - 4, 4 - 5, 5 x 7, 7 × 5, 6 mm, 6, 6 6, -5, +5, −5, 6%, –5%, −5%, 1 500, 5.2"

    assert iw.postprocess_results(source, capitalise_start=False) == expected


def test_saved_unicode_signed_numbers_remain_distinct_from_positive_values(
    tmp_path, monkeypatch
):
    monkeypatch.setattr(iw, "app_data_dir", str(tmp_path))
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", False)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", False)
    iw.invalidate_vocab_cache()
    (tmp_path / "user_vocab.json").write_text(
        json.dumps({"corrections": {"−5": "−4", "–5": "–4"}}),
        encoding="utf-8",
    )

    assert iw.postprocess_results(
        "−5, –5, 5, +5, -5", capitalise_start=False
    ) == "−4, –4, 5, +5, -5"


@pytest.mark.parametrize("signed_result", ["-.5", "-.4"])
def test_saved_leading_decimal_does_not_rewrite_signed_values(
    tmp_path, monkeypatch, signed_result
):
    monkeypatch.setattr(iw, "app_data_dir", str(tmp_path))
    monkeypatch.setattr(iw, "ENABLE_ABBREVIATION_EXPANSION", False)
    monkeypatch.setattr(iw, "ENABLE_SPELL_CORRECTION", False)
    iw.invalidate_vocab_cache()
    corrections = {".5": ".7"}
    if signed_result == "-.4":
        corrections["-.5"] = signed_result
    (tmp_path / "user_vocab.json").write_text(
        json.dumps({"corrections": corrections}),
        encoding="utf-8",
    )

    cases = {
        ".5": ".7",
        "-.5": signed_result,
        "+.5": "+.5",
        "–.5": "–.5",
        "−.5": "−.5",
        "3.5": "3.5",
    }
    results = {
        source: iw.postprocess_results(source, capitalise_start=False)
        for source in cases
    }
    assert results == cases
    assert iw.apply_user_vocab("- .5", corrections) == "- .5"
    assert iw.apply_user_vocab("+ .5", corrections) == "+ .5"


def test_digit_bearing_spell_candidate_is_rejected(monkeypatch):
    class Suggestion:
        term = "1.2"
        distance = 1

    class Checker:
        def lookup(self, token, *_args, **_kwargs):
            return [Suggestion()] if token == "plaxor" else []

        def lookup_compound(self, *_args, **_kwargs):
            return []

    monkeypatch.setitem(
        sys.modules, "symspellpy", SimpleNamespace(Verbosity=SimpleNamespace(CLOSEST=0))
    )
    monkeypatch.setattr(iw, "_get_symspell", lambda: Checker())
    monkeypatch.setattr(iw, "_get_clinical_lexicon", lambda: frozenset())

    assert iw.medical_spell_correct("plaxor") == "plaxor"


def test_tied_compound_abstains_even_when_a_token_candidate_is_unique(monkeypatch):
    class Suggestion:
        def __init__(self, term, distance):
            self.term = term
            self.distance = distance

    class Checker:
        def __init__(self):
            self.word_lookups = []

        def lookup(self, token, *_args, **_kwargs):
            self.word_lookups.append(token)
            if token == "plaxor":
                return [Suggestion("plaxer", 1)]
            return []

        def lookup_compound(self, *_args, **_kwargs):
            return [
                Suggestion("plaxer vextin", 1),
                Suggestion("plaxar vextin", 1),
            ]

    monkeypatch.setitem(
        sys.modules, "symspellpy", SimpleNamespace(Verbosity=SimpleNamespace(CLOSEST=0))
    )
    checker = Checker()
    monkeypatch.setattr(iw, "_get_symspell", lambda: checker)
    monkeypatch.setattr(iw, "_get_clinical_lexicon", lambda: frozenset())

    assert iw.medical_spell_correct("plaxor vextin") == "plaxor vextin"
    assert checker.word_lookups == []


@pytest.mark.parametrize("contents", ["", "# generated header\n# comment only\n"])
def test_spelling_fails_closed_when_clinical_lexicon_is_empty_or_unusable(
    monkeypatch, tmp_path, contents
):
    dictionary = tmp_path / "frequency_dictionary_en_82_765.txt"
    dictionary.write_text("synthetic 1\n", encoding="utf-8")
    lexicon = tmp_path / "clinical_lexicon.txt"
    lexicon.write_text(contents, encoding="utf-8")

    class SymSpell:
        def __init__(self, **_kwargs):
            pass

        def load_dictionary(self, *_args, **_kwargs):
            return True

        def create_dictionary_entry(self, *_args):
            raise AssertionError("missing clinical protection must stop initialization")

    module = types.ModuleType("symspellpy")
    module.__file__ = str(tmp_path / "__init__.py")
    module.SymSpell = SymSpell
    monkeypatch.setitem(sys.modules, "symspellpy", module)
    monkeypatch.setattr(iw, "CLINICAL_LEXICON_PATH", lexicon)
    monkeypatch.setattr(iw, "_symspell", None)
    monkeypatch.setattr(iw, "_clinical_lexicon", None)
    monkeypatch.setattr(iw, "_clinical_lexicon_state", "unknown")

    assert iw._get_clinical_lexicon() == frozenset()
    assert iw._clinical_lexicon_state == "failed"
    assert iw._get_symspell() is None
    assert iw._spelling_stage_state == "failed"
