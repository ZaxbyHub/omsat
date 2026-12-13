"""Issue #106: plain numeric vocabulary rules match whole values only."""

import inference_worker as iw
import pytest


@pytest.fixture(autouse=True)
def clean_vocabulary_cache(monkeypatch):
    iw.invalidate_vocab_cache()
    iw._user_vocab_path = None
    yield
    iw.invalidate_vocab_cache()
    iw._user_vocab_path = None


def test_plain_numeric_rule_changes_only_the_isolated_value(tmp_path, monkeypatch):
    monkeypatch.setattr(iw, "app_data_dir", str(tmp_path))
    vocab_file = tmp_path / "user_vocab.json"
    vocab_file.write_text(
        '{"corrections": {"5": "6"}}', encoding="utf-8"
    )

    source = "5, -5, +5, 5%, 15, 1.5, 5.2, 1,500, 1'500, 5-4, 4-5, 5–4, 4–5, 5−4, 4−5, 5.2-4, 4-5.2, 1,500-2,500, 2,500-1,500, 1'500-2'500, 2'500-1'500, 7x5, 5x7, 5 mm, value5, 5value"
    expected = "6, -5, +5, 5%, 15, 1.5, 5.2, 1,500, 1'500, 5-4, 4-5, 5–4, 4–5, 5−4, 4−5, 5.2-4, 4-5.2, 1,500-2,500, 2,500-1,500, 1'500-2'500, 2'500-1'500, 7x5, 5x7, 6 mm, value5, 5value"

    assert iw.postprocess_results(source, capitalise_start=False) == expected


def test_existing_affixed_and_text_vocabulary_rules_still_work(tmp_path, monkeypatch):
    monkeypatch.setattr(iw, "app_data_dir", str(tmp_path))
    vocab_file = tmp_path / "user_vocab.json"
    vocab_file.write_text(
        '{"corrections": {"-5": "-4", "5%": "6%", "cadiac": "cardiac"}}',
        encoding="utf-8",
    )

    source = "-5, -50, -5%, 5%, 15%, cadiac."
    expected = "-4, -50, -5%, 6%, 15%, cardiac."

    assert iw.postprocess_results(source, capitalise_start=False) == expected
