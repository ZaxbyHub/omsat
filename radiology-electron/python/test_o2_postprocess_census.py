"""Census of what each optional post-processing stage changes (issue #72).

Runs postprocess_results over fixtures/report_sentences.txt with each stage
enabled in turn and compares to the all-stages-off baseline. Fails if a
protected word changes (Stage 2: any word that is not an exact abbreviation
key; Stage 3: any word of the clinical lexicon) or if an enabled stage changes
nothing on its positive-control sentence. Per-stage changed-word counts are
printed (run with -s).
"""

import difflib
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import inference_worker as w  # noqa: E402

FIXTURE = Path(__file__).parent / "fixtures" / "report_sentences.txt"
PUNCT = ".,;:!?)-("


def _load():
    sentences, controls = [], {}
    for raw in FIXTURE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        for stage in ("abbrev", "spell"):
            tag = f"[control:{stage}]"
            if line.startswith(tag):
                line = line[len(tag):].strip()
                controls[stage] = line
        sentences.append(line)
    return sentences, controls


def _norm(token):
    return token.strip(PUNCT)


def _changes(before, after):
    """[(removed_tokens, added_tokens)] for each differing span."""
    a, b = before.split(), after.split()
    ops = difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes()
    return [(a[i1:i2], b[j1:j2]) for tag, i1, i2, j1, j2 in ops if tag != "equal"]


def _run(monkeypatch, stage, text):
    monkeypatch.setattr(w, "load_user_vocab", lambda *a, **k: {})
    monkeypatch.setattr(w, "ENABLE_ABBREVIATION_EXPANSION", stage == "abbrev")
    monkeypatch.setattr(w, "ENABLE_SPELL_CORRECTION", stage == "spell")
    return w.postprocess_results(text)


def _census(monkeypatch, stage, protected):
    sentences, controls = _load()
    changed_words = 0
    violations = []
    for sentence in sentences:
        base = _run(monkeypatch, None, sentence)
        out = _run(monkeypatch, stage, sentence)
        for removed, added in _changes(base, out):
            changed_words += max(len(removed), len(added))
            violations.extend(t for t in removed if protected(_norm(t)))
    control = controls[stage]
    assert _run(monkeypatch, stage, control) != _run(monkeypatch, None, control), (
        f"stage {stage!r} changed nothing on its positive-control sentence: {control!r}"
    )
    print(f"[census] stage={stage} sentences={len(sentences)} changed_words={changed_words}")
    return changed_words, violations


def test_fixture_is_substantial():
    sentences, controls = _load()
    assert len(sentences) >= 30
    assert set(controls) == {"abbrev", "spell"}


def test_abbreviation_stage_census(monkeypatch):
    keys = set(w.load_abbreviations())
    # Protected: every word that is not an exact abbreviation key.
    changed, violations = _census(monkeypatch, "abbrev", lambda t: t not in keys)
    assert violations == [], f"abbreviation stage changed non-key words: {violations}"
    assert changed > 0


def test_spelling_stage_census(monkeypatch):
    import symspellpy

    assert hasattr(symspellpy, "SymSpell"), "symspellpy is missing or stubbed; install it"
    lexicon = w._get_clinical_lexicon()
    assert lexicon, "clinical_lexicon.txt did not load"
    changed, violations = _census(monkeypatch, "spell", lambda t: t.lower() in lexicon)
    assert violations == [], f"spelling stage changed clinical words: {violations}"
    assert changed > 0
