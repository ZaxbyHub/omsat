"""Tests for the production apply_user_vocab (inference_worker.py:2419).

These tests import the REAL function and exercise:

- case-insensitive whole-word matching via \\b-anchored regexes;
- the batch-compile/apply flow keyed by lowercased terms (the historical
  batch_compiled KeyError regression);
- the module-level security limits MAX_CORRECTIONS / MAX_TERM_LENGTH;
- the module-global regex cache _vocab_regex_cache (patched per test for
  isolation; python/conftest.py also resets it before every test).
"""

import re

import pytest

import inference_worker
from inference_worker import MAX_CORRECTIONS, MAX_TERM_LENGTH, apply_user_vocab


@pytest.fixture
def fresh_vocab_cache(monkeypatch):
    """Isolate the module-global regex cache for one test."""
    monkeypatch.setattr(inference_worker, "_vocab_regex_cache", {})
    return inference_worker._vocab_regex_cache


class TestCaseInsensitiveMatching:
    """Vocabulary replacement is case-insensitive on both sides."""

    def test_lowercase_vocab_term(self, fresh_vocab_cache):
        result = apply_user_vocab(
            "The patient has cardiac issues.", {"cardiac": "heart"}
        )
        assert result == "The patient has heart issues."

    def test_uppercase_vocab_term(self, fresh_vocab_cache):
        result = apply_user_vocab(
            "The patient went to the ER.", {"ER": "emergency room"}
        )
        assert result == "The patient went to the emergency room."

    def test_mixed_case_vocab_term(self, fresh_vocab_cache):
        result = apply_user_vocab(
            "The patient has Cardiac issues.", {"Cardiac": "heart"}
        )
        assert result == "The patient has heart issues."

    def test_input_text_case_variations(self, fresh_vocab_cache):
        vocab = {"cardiac": "heart"}
        cases = [
            ("The patient has cardiac issues.", "The patient has heart issues."),
            ("The patient has CARDIAC issues.", "The patient has heart issues."),
            ("The patient has Cardiac issues.", "The patient has heart issues."),
        ]
        for text, expected in cases:
            assert apply_user_vocab(text, vocab) == expected

    def test_case_insensitive_matching(self, fresh_vocab_cache):
        vocab = {"hospital": "medical center"}
        cases = [
            ("Patient at hospital", "Patient at medical center"),
            ("Patient at HOSPITAL", "Patient at medical center"),
            ("Patient at Hospital", "Patient at medical center"),
        ]
        for text, expected in cases:
            assert apply_user_vocab(text, vocab) == expected


class TestBatchCompiledKeyErrorRegression:
    """The historical bug: batch_compiled was keyed by wrong.lower() while
    the apply loop looked up by original-case 'wrong', skipping every term
    whose input casing differed from lowercase."""

    def test_all_case_patterns_applied(self, fresh_vocab_cache):
        vocab = {
            "Patient": "Subject",
            "MRI": "Scan",
            "ER": "Emergency Room",
            "Cardiac": "Heart",
            "cT": "CT Scan",
            "lowercase": "replaced",
        }
        text = "The Patient had an MRI. Cardiac findings. ER visit. cT scan done. lowercase text."
        result = apply_user_vocab(text, vocab)

        for expected in (
            "Subject",
            "Scan",
            "Emergency Room",
            "Heart",
            "CT Scan",
            "replaced",
        ):
            assert expected in result
        for original in ("Patient", "MRI", "Cardiac"):
            assert original not in result

    def test_multiple_mixed_case_terms(self, fresh_vocab_cache):
        vocab = {
            "HOsptl": "hospital",
            "Cardiac": "heart",
            "ABC": "American Cancer Society",
            "cT": "computed tomography",
        }
        text = "Patient taken to HOsptl. Cardiac evaluation needed. ABC screening. cT scan ordered."
        result = apply_user_vocab(text, vocab)
        assert "hospital" in result
        assert "heart" in result
        assert "American Cancer Society" in result
        assert "computed tomography" in result


class TestMatchingSemantics:
    """Whole-word boundaries and multi-word terms."""

    def test_word_boundary_prevents_substring_match(self, fresh_vocab_cache):
        # 'cardiac' inside 'myocardiac' is not a whole word and must not be
        # replaced.
        result = apply_user_vocab(
            "The patient has myocardiac changes.", {"cardiac": "heart"}
        )
        assert result == "The patient has myocardiac changes."

    def test_multi_word_term_replaced(self, fresh_vocab_cache):
        vocab = {"mass identified as a": "mass is a"}
        text = "A mass identified as a lesion."
        assert apply_user_vocab(text, vocab) == "A mass is a lesion."

    def test_longest_term_wins_over_substring(self, fresh_vocab_cache):
        # Sorted longest-first so 'abc' applies before 'ab' can eat into it.
        vocab = {"ab": "X", "abc": "Y"}
        assert apply_user_vocab("abc ab", vocab) == "Y X"

    def test_special_characters_in_vocab(self, fresh_vocab_cache):
        result = apply_user_vocab(
            "Patient has a-fib.", {"a-fib": "atrial fibrillation"}
        )
        assert result == "Patient has atrial fibrillation."

    def test_right_term_inserted_with_its_exact_casing(self, fresh_vocab_cache):
        result = apply_user_vocab("seen on ct", {"ct": "Computed Tomography"})
        assert result == "seen on Computed Tomography"


class TestSecurityLimits:
    """MAX_CORRECTIONS / MAX_TERM_LENGTH truncation and skip rules."""

    def test_entries_beyond_max_corrections_truncated(self, fresh_vocab_cache):
        assert MAX_CORRECTIONS == 128
        vocab = {f"wrong{i}": f"right{i}" for i in range(MAX_CORRECTIONS)}
        vocab["cardiac"] = "heart"  # entry 129: beyond the processed prefix
        result = apply_user_vocab("cardiac wrong0", vocab)
        # wrong0 (inside the first MAX_CORRECTIONS entries) is applied...
        assert "right0" in result
        # ...but the overflow entry is silently dropped.
        assert "cardiac" in result

    def test_terms_over_max_term_length_skipped(self, fresh_vocab_cache):
        assert MAX_TERM_LENGTH == 80
        over = "x" * (MAX_TERM_LENGTH + 1)
        vocab = {over: "y", "cardiac": "heart"}
        result = apply_user_vocab(f"{over} cardiac", vocab)
        assert over in result  # oversized term untouched
        assert "heart" in result  # valid term still applied

    def test_empty_wrong_or_right_skipped(self, fresh_vocab_cache):
        result = apply_user_vocab(
            "cardiac issues", {"": "x", "cardiac": "", "issues": "problems"}
        )
        assert result == "cardiac problems"


class TestDegenerateInputs:
    def test_empty_vocab_returns_text(self):
        assert apply_user_vocab("The patient has cardiac issues.", {}) == (
            "The patient has cardiac issues."
        )

    def test_empty_text_returns_empty(self):
        assert apply_user_vocab("", {"cardiac": "heart"}) == ""

    def test_no_match_returns_text_unchanged(self, fresh_vocab_cache):
        text = "The patient has cardiac issues."
        assert apply_user_vocab(text, {"xyz123": "replacement"}) == text


class TestRegexCache:
    """The module-global _vocab_regex_cache seam (production :2504-2518)."""

    def test_first_call_populates_cache(self, fresh_vocab_cache):
        apply_user_vocab("cadiac issues", {"cadiac": "cardiac"})
        assert "cadiac" in inference_worker._vocab_regex_cache
        cached = inference_worker._vocab_regex_cache["cadiac"]
        assert isinstance(cached, re.Pattern)
        assert cached.flags & re.IGNORECASE

    def test_cached_pattern_is_reused_for_same_term(self, fresh_vocab_cache):
        apply_user_vocab("cadiac issues", {"cadiac": "cardiac"})
        first = inference_worker._vocab_regex_cache["cadiac"]
        apply_user_vocab("CADIAC issues", {"cadiac": "cardiac"})
        assert inference_worker._vocab_regex_cache["cadiac"] is first

    def test_preseeded_cache_is_consulted(self, fresh_vocab_cache, monkeypatch):
        """A pattern already in the cache is used verbatim: poisoning the
        cache with a non-matching pattern suppresses the replacement."""
        poisoned = re.compile(r"\bzzz\b", re.IGNORECASE)
        monkeypatch.setattr(
            inference_worker, "_vocab_regex_cache", {"cardiac": poisoned}
        )
        result = apply_user_vocab("cardiac issues", {"cardiac": "heart"})
        assert result == "cardiac issues"

    def test_cache_key_is_lowercased_term(self, fresh_vocab_cache):
        apply_user_vocab("Cardiac issues", {"Cardiac": "heart"})
        assert "cardiac" in inference_worker._vocab_regex_cache
        assert "Cardiac" not in inference_worker._vocab_regex_cache
