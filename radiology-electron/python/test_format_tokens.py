"""Format-token rendering and the post-processing defaults.

MedASR writes spoken formatting commands as tokens ("{comma}",
"{new paragraph}") and section headers in brackets ("[FINDINGS]"). The worker
must render them instead of letting them reach the transcript as words, and
the abbreviation (S2) and SymSpell (S3) stages stay off unless their env flag
is set: on real dictation they damaged far more correct words than they fixed.
"""

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import inference_worker as w  # noqa: E402


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("no acute fracture {period}", "No acute fracture."),
        ("liver {comma} spleen {comma} and kidneys", "Liver, spleen, and kidneys"),
        ("impression {colon} normal {period}", "Impression: normal."),
        ("one {semicolon} two", "One; two"),
        ("120 {slash} 80", "120/80"),
        ("pressure {open parenthesis} seated {close parenthesis} {period}", "Pressure (seated)."),
        ("follow {hyphen} up", "Follow - up"),
        ("vaccinations {hyphen} influenza {comma} covid", "Vaccinations - influenza, covid"),
        ("related {dash} will evaluate", "Related - will evaluate"),
        ("follow {hyphen} {period} next", "Follow. Next"),
        ("x {newline} {period} y", "X.\nY"),
        ("x {new paragraph} {comma} y", "X,\n\nY"),
        ("normal {period} {newline} {period} next", "Normal.\nNext"),
        ("normal {period} {newline} no mass {period}", "Normal.\nNo mass."),
        ("normal {period} {new paragraph} no mass {period}", "Normal.\n\nNo mass."),
        ("normal {period}{period}", "Normal."),
        ("normal {comma} {period}", "Normal."),
        ("is it {question mark}", "Is it?"),
    ],
)
def test_render_format_tokens(raw, expected):
    assert w.render_format_tokens(raw) == expected


def test_section_header_gets_one_colon():
    assert w.render_format_tokens("[FINDINGS] {colon} normal {period}") == "Findings: normal."
    assert w.render_format_tokens("[FINDINGS] normal {period}") == "Findings: normal."


def test_multiword_header_title_case_and_acronyms():
    out = w.render_format_tokens("[HISTORY OF PRESENT ILLNESS] {colon} x")
    assert out == "History of Present Illness: x"
    assert w.render_format_tokens("[HPI] x").startswith("HPI:")


def test_two_headers_do_not_share_a_colon():
    out = w.render_format_tokens(
        "[CHIEF COMPLAINT] {colon} pain {period} {new paragraph} [HPI] the patient"
    )
    assert out == "Chief Complaint: pain.\n\nHPI: the patient"


def test_unclosed_header_bracket_is_dropped_not_content():
    out = w.render_format_tokens("[ROS {colon} {newline} constitutional {colon} denies fever {period}")
    assert out == "ROS:\nConstitutional: denies fever."


def test_spoken_hyphen_at_line_start_is_a_capitalised_bullet():
    out = w.render_format_tokens("plan {colon} {newline} {hyphen} monitor vitals {period}")
    assert out == "Plan:\n- Monitor vitals."


def test_bullet_capitalised_at_chunk_start_and_after_a_sentence():
    assert w.render_format_tokens("{hyphen} item one") == "- Item one"
    assert w.render_format_tokens("{newline} {hyphen} item one") == "\n- Item one"
    assert w.render_format_tokens("mellitus {period} {hyphen} hypertension") == "Mellitus. - Hypertension"


def test_header_acronyms():
    assert w.render_format_tokens("[HEENT] normal") == "HEENT: normal"


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("newline} {hyphen} poorly controlled", "\n- Poorly controlled"),
        ("line} cardiovascular", "\nCardiovascular"),
        ("paragraph} plan", "\n\nPlan"),
        ("riod} next", ". Next"),
        ("denies chest pain {new", "Denies chest pain"),
        ("denies chest pain {", "Denies chest pain"),
        ("RY] {colon} smokes", ": smokes"),
        ("on} next", "Next"),  # colon or semicolon: ambiguous, dropped
        ("colon} no known drug allergies", ": no known drug allergies"),  # exact name wins
        ("sis} LV {close parenthesis} function", "(LV) function"),
        ("T MEDICAL HISTORY] {colon} none", ": none"),
    ],
)
def test_tokens_split_by_a_chunk_boundary(raw, expected):
    assert w.render_format_tokens(raw) == expected


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("patient denies chest pain} next", "Patient denies chest pain next"),
        ("chest pain} next", "Chest pain next"),
        ("no acute distress newline} x", "No acute distress newline x"),
        ("CT OF THE ABDOMEN] shows", "CT OF THE ABDOMEN shows"),
    ],
)
def test_stray_brackets_never_delete_words(raw, expected):
    assert w.render_format_tokens(raw) == expected


def test_old_punctuated_vocab_keys_still_apply(monkeypatch):
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: {"fracture.": "fractures"})
    assert w.postprocess_results("no fracture {period}") == "No fractures."


def test_unknown_token_keeps_its_words():
    assert w.render_format_tokens("a {hyen} b") == "A hyen b"


def test_leading_break_and_punctuation_survive_for_the_chunk_join():
    assert w.render_format_tokens("{new paragraph} next") == "\n\nNext"
    assert w.render_format_tokens("{period} next") == ". Next"


def test_empty_input():
    assert w.render_format_tokens("") == ""


def test_postprocess_keeps_line_breaks_and_leaves_terms_alone(monkeypatch):
    # Formatting only: pin S2/S3 off so a caller's OMSAT_ABBREVIATIONS=1
    # ("or" -> "operating room") cannot change the expectation.
    monkeypatch.setattr(w, "ENABLE_ABBREVIATION_EXPANSION", False)
    monkeypatch.setattr(w, "ENABLE_SPELL_CORRECTION", False)
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: {})
    out = w.postprocess_results(
        "status post repair or revision {period} {newline} atraumatic {comma} no spondylosis {period}"
    )
    assert out == "Status post repair or revision.\nAtraumatic, no spondylosis."


def test_s2_s3_are_off_by_default():
    # The env flags are read at import; skip only when the caller actually
    # enabled a stage (a flag set to "0" still means off and is checked).
    if w._env_flag("OMSAT_ABBREVIATIONS") or w._env_flag("OMSAT_SPELL_CORRECT"):
        pytest.skip("caller enabled the optional stages")
    assert w.ENABLE_ABBREVIATION_EXPANSION is False
    assert w.ENABLE_SPELL_CORRECTION is False


def test_flags_reenable_the_stages(monkeypatch):
    calls = []
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: {})
    monkeypatch.setattr(w, "load_abbreviations", lambda: {"CT": "computed tomography"})
    monkeypatch.setattr(
        w, "expand_abbreviations", lambda t, a: calls.append("s2") or t.replace("CT", "computed tomography")
    )
    monkeypatch.setattr(
        w,
        "medical_spell_correct",
        lambda t, protected_terms=None: calls.append("s3") or t,
    )
    monkeypatch.setattr(w, "ENABLE_ABBREVIATION_EXPANSION", True)
    monkeypatch.setattr(w, "ENABLE_SPELL_CORRECTION", True)
    out = w.postprocess_results("CT head {period} {newline} normal {period}")
    assert out == "Computed tomography head.\nNormal."
    assert calls == ["s2", "s3", "s2", "s3"]


@pytest.mark.parametrize(
    "key, expected",
    [("fracture.", "fracture"), (".5", ".5"), ("-5", "-5"), ("5%", "5%"), ("5.", "5"), ("(mass),", "mass")],
)
def test_vocab_key_keeps_number_signs_decimals_and_percent(key, expected):
    assert w._vocab_key(key) == expected


def test_user_vocab_still_applies(monkeypatch):
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: {"hepatic steatosis": "fatty liver"})
    assert w.postprocess_results("hepatic steatosis {period}") == "Fatty liver."


@pytest.mark.parametrize("value, expected", [("1", True), ("true", True), ("ON", True), ("0", False), ("", False)])
def test_env_flag_parsing(monkeypatch, value, expected):
    monkeypatch.setenv("OMSAT_TEST_FLAG", value)
    assert w._env_flag("OMSAT_TEST_FLAG") is expected


@pytest.mark.parametrize("entries", [
    {"fracture.": "fractures", "fracture": "fracture line"},
    {"fracture": "fracture line", "fracture.": "fractures"},
])
def test_a_clean_vocab_key_beats_an_old_punctuated_one(monkeypatch, entries):
    # The clean key is the newer correction, whatever its order in the file.
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: entries)
    assert w.postprocess_results("no fracture {period}") == "No fracture line."


@pytest.mark.parametrize(
    "word, expected",
    [
        ("\u201cfracture\u201d", "fracture"),
        ("fracture\u2026", "fracture"),
        ("[mass]", "mass"),
        ("*mass*", "mass"),
        ("\u00bfqu\u00e9?", "qu\u00e9"),
        ("cafe\u0301.", "cafe\u0301"),
        ("-", "-"),
        ("+5", "+5"),
        ("-.5,", "-.5"),
        ("(-5%),", "-5%"),
        ("120/80.", "120/80"),
        ("left-sided", "left-sided"),
    ],
)
def test_vocab_key_matches_the_renderer_rule(word, expected):
    # Same cases as src/renderer/__tests__/vocab-key.test.ts.
    assert w._vocab_key(word) == expected


def test_postprocess_can_leave_the_first_word_lowercase(monkeypatch):
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: {})
    assert w.postprocess_results("normal {period} next", capitalise_start=False) == "normal. Next"
    assert w.postprocess_results("{new paragraph} next", capitalise_start=False) == "\n\nNext"
    assert w.postprocess_results("normal {period} next") == "Normal. Next"
