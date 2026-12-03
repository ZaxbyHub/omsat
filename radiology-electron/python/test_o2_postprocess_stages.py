"""Optional post-processing stages leave correct clinical words alone (issue #72).

Stage 2 (abbreviation expansion) matches dictionary keys by exact case only and
the shipped dictionary no longer holds ordinary English words; Stage 3 (spell
correction) never changes a word in data/vocabulary/clinical_lexicon.txt; the
SymSpell dictionary is not loaded at worker startup while Stage 3 is off.
"""

import inspect
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import inference_worker as w  # noqa: E402

ORDINARY_SENTENCE = (
    "no pneumothorax or effusion; status post cholecystectomy; grade IV; "
    "March; cat scan; fast growing; stat; US"
)
MUST_NOT_BE_KEYS = ["or", "post", "OR", "US", "CC", "IV", "STAT", "MARCH", "CAT", "FAST", "March"]


def test_abbreviations_leave_ordinary_words():
    abbrevs = w.load_abbreviations()
    assert abbrevs, "abbreviations.json failed to load"
    for key in MUST_NOT_BE_KEYS:
        assert key not in abbrevs, f"{key!r} is an ordinary English word, not an abbreviation key"
    assert w.expand_abbreviations(ORDINARY_SENTENCE, abbrevs) == ORDINARY_SENTENCE
    # An exact-case dictionary key still expands, so the stage is not inert.
    assert w.expand_abbreviations("CT of the chest", abbrevs) == "computed tomography of the chest"
    # No case-insensitive fallback: "Ct" and "ct" are not the key "CT".
    assert w.expand_abbreviations("Ct ct", abbrevs) == "Ct ct"


def test_abbreviations_through_postprocess(monkeypatch):
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: {})
    monkeypatch.setattr(w, "ENABLE_SPELL_CORRECTION", False)
    monkeypatch.setattr(w, "ENABLE_ABBREVIATION_EXPANSION", True)
    out = w.postprocess_results(ORDINARY_SENTENCE)
    for word in ("or", "status post", "grade IV", "March", "cat scan", "fast growing", "stat", "US"):
        assert word in out, f"{word!r} changed: {out!r}"
    assert "operating room" not in out and "intravenous" not in out


def test_spelling_leaves_clinical_words(monkeypatch):
    # No importorskip: a missing symspellpy must FAIL, not skip, so the test
    # can never pass with the stage inert.
    import symspellpy

    assert hasattr(symspellpy, "SymSpell"), "symspellpy is missing or stubbed; install it"
    lexicon = w._get_clinical_lexicon()
    assert len(lexicon) >= 100, "clinical_lexicon.txt did not load"
    must_hold = ["spondylosis", "nonocclusive", "loculated", "hypodense", "sonography", "atraumatic"]
    for word in must_hold:
        assert word in lexicon, f"{word!r} missing from the clinical lexicon"
    monkeypatch.setattr(w, "_symspell", None)
    assert w._get_symspell() is not None, "SymSpell failed to initialise"
    # Every lexicon word, alone and in a sentence, comes back unchanged.
    for word in sorted(lexicon):
        assert w.medical_spell_correct(word) == word, word
    sentence = " ".join(must_hold)
    assert w.medical_spell_correct(sentence) == sentence
    # Positive control: the stage still corrects a misspelling.
    assert w.medical_spell_correct("pnuemothorax") == "pneumothorax"


def test_symspell_not_loaded_when_stage_off(monkeypatch):
    loads = []
    monkeypatch.setattr(w, "_get_symspell", lambda: loads.append("symspell"))
    monkeypatch.setattr(w, "_init_vad", lambda: None)
    monkeypatch.setattr(w, "ENABLE_SPELL_CORRECTION", False)
    w._preinit_optional_components()
    assert loads == []
    # The wiring: worker startup goes through this helper.
    assert "_preinit_optional_components()" in inspect.getsource(w.main)
    # With the stage on, the dictionary is still warmed.
    monkeypatch.setattr(w, "ENABLE_SPELL_CORRECTION", True)
    w._preinit_optional_components()
    assert loads == ["symspell"]


def test_spelling_keeps_punctuation_around_lexicon_words(monkeypatch):
    import symspellpy

    assert hasattr(symspellpy, "SymSpell"), "symspellpy is missing or stubbed; install it"
    monkeypatch.setattr(w, "_symspell", None)
    assert w._get_symspell() is not None, "SymSpell failed to initialise"
    # Leading and trailing punctuation never hides a lexicon word, and is
    # never dropped.
    for text in (
        "(aorta",
        "'pneumothorax'",
        "(pneumothorax)",
        "the (aorta is normal",
        "a “pneumothorax” is seen",
    ):
        assert w.medical_spell_correct(text) == text, text
    # Positive controls: a misspelling is corrected and the punctuation kept,
    # in the per-word path (digit in phrase) and the compound path.
    assert w.medical_spell_correct("(pnuemothorax") == "(pneumothorax"
    assert w.medical_spell_correct("'pnuemothorax',") == "'pneumothorax',"
    assert w.medical_spell_correct("seen (pnuemothorax) 3") == "seen (pneumothorax) 3"
