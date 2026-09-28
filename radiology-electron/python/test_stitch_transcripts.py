"""Tests for the production stitch_transcripts (inference_worker.py:2552).

The production signature is::

    stitch_transcripts(previous: str, current: str, overlap_words: int = 8) -> str

There is no ``redundant_phrases`` parameter: the redundant-phrase list is
built into the function (inference_worker.py:2626-2632). These tests pin the
real algorithm:

- overlap detection compares the last words of ``previous`` with the first
  words of ``current`` (up to ``overlap_words``), case-insensitively and
  after punctuation stripping (strip_punct, :2547);
- the longest matching overlap wins and is removed from ``current``,
  preserving the original case of the kept words;
- with no overlap, ``current`` is returned unchanged;
- the built-in redundant-phrase cleanup strips the first matching phrase
  from the stitched result.
"""

import pytest

from inference_worker import stitch_transcripts, strip_punct


class TestOverlapDetection:
    """Overlapping words are detected and removed."""

    def test_no_overlap_returns_current_unchanged(self):
        previous = "The report shows normal findings."
        current = "The lungs are clear."
        assert stitch_transcripts(previous, current) == current

    def test_basic_overlap_removal(self):
        assert stitch_transcripts("Hello world.", "World is here.") == "is here."

    def test_multi_word_overlap_removal(self):
        # "c d" appears at the end of previous and start of current.
        assert stitch_transcripts("a b c d", "c d e f") == "e f"

    def test_longest_match_wins(self):
        # The 3-word check fails, the 2-word check ("beta gamma") wins.
        assert stitch_transcripts("alpha beta gamma", "beta gamma delta") == "delta"

    def test_case_insensitive_comparison_preserves_current_case(self):
        # "MASS" (previous) matches "mass" (current); the kept words keep
        # the case they have in current.
        assert stitch_transcripts("found MASS", "mass was seen") == "was seen"

    def test_punctuation_stripped_for_comparison(self):
        # "findings." matches "findings" after punctuation stripping.
        assert stitch_transcripts("findings.", "findings are normal") == "are normal"

    def test_overlap_equal_to_whole_current(self):
        # current is entirely an overlap of previous -> empty result.
        assert stitch_transcripts("one two three four", "three four") == ""

    def test_repeated_word_overlap(self):
        # Longest-first search: n=2 ("it it" vs "say it") fails, n=1 wins.
        assert stitch_transcripts("say it", "it it again") == "it again"

    def test_overlap_words_parameter_limits_search(self):
        # A real 2-word overlap ("b c") is invisible through a 1-word
        # window: only the last word of previous ("c") is compared with the
        # first word of current ("b"), no match, current returned intact.
        assert stitch_transcripts("a b c", "b c d", overlap_words=1) == "b c d"

    def test_overlap_words_one_matches_single_word(self):
        assert stitch_transcripts("a b c", "c d e", overlap_words=1) == "d e"

    def test_overlap_words_one(self):
        assert stitch_transcripts("one two", "two one three", overlap_words=1) == (
            "one three"
        )

    def test_two_argument_call(self):
        # (previous, current) positional form works with the default window.
        assert stitch_transcripts("Hello world.", "World test.") == "test."

    def test_overlap_larger_than_shorter_text(self):
        # search_limit is min(overlap_words, len(prev), len(curr)); the
        # 8-word default cannot overshoot a 2-word current.
        assert stitch_transcripts("a b c d e f g h", "g h") == ""


class TestRedundantPhraseCleanup:
    """The built-in phrase list (production :2626-2632) is applied after
    overlap removal; the first matching phrase is replaced and the loop
    breaks."""

    def test_patient_presents_with_stripped(self):
        result = stitch_transcripts("abc def", "def patient presents with chest pain")
        assert result == "chest pain"

    def test_was_noted_to_have_stripped(self):
        # The phrase is replaced with "" and the result strip()ed; the inner
        # double space left where the phrase stood is kept as-is.
        result = stitch_transcripts(
            "ctx here", "here the patient was noted to have a mass"
        )
        assert result == "the  a mass"

    def test_assessment_and_plan_stripped_mid_string(self):
        result = stitch_transcripts("prev context", "context assessment and plan final words")
        assert result == "final words"

    def test_only_first_matching_phrase_removed(self):
        # Both "patient presents with" and "was noted to have" are in the
        # built-in list; only the first match is replaced (break).
        result = stitch_transcripts(
            "start word", "word patient presents with was noted to have pain"
        )
        assert result == "was noted to have pain"

    def test_no_builtin_phrase_matches_keeps_stitched_text(self):
        # The historical "mass was identified as a" phrase is NOT in the
        # production list, so it survives stitching.
        result = stitch_transcripts(
            "The patient has a liver mass.", "Mass was identified as a 2cm lesion."
        )
        assert result == "was identified as a 2cm lesion."


class TestEdgeCases:
    """Empty and degenerate inputs."""

    def test_empty_previous_returns_current(self):
        assert stitch_transcripts("", "current text") == "current text"

    def test_empty_current_returns_current(self):
        assert stitch_transcripts("previous text", "") == ""

    def test_both_empty(self):
        assert stitch_transcripts("", "") == ""

    def test_whitespace_only_current_returned_unchanged(self):
        # current has no words to compare; it is returned as-is.
        assert stitch_transcripts("prev", "   ") == "   "

    def test_whitespace_only_previous_returns_current(self):
        assert stitch_transcripts("   ", "next segment") == "next segment"


class TestStripPunct:
    """Direct tests of the production comparison helper (:2547)."""

    @pytest.mark.parametrize(
        ("word", "expected"),
        [
            ("hello,", "hello"),
            ("mass.", "mass"),
            ("don't", "dont"),
            ("a-b", "ab"),
            ("(parenthetical)", "parenthetical"),
            ("plain", "plain"),
            ("", ""),
        ],
    )
    def test_strips_non_word_characters(self, word, expected):
        assert strip_punct(word) == expected


if __name__ == "__main__":
    # pytest is the supported runner (see python/conftest.py).
    raise SystemExit(pytest.main([__file__, "-v"]))
