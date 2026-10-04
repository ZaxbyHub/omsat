"""Stitch contracts for production ``stitch_transcripts`` (real import).

Replaces the retired ``test_stitch_transcripts.py`` per issue #40's
Files-to-change contract ("real-import replacements for the replica suite").
Every case carries its disposition from the trace's retirement table:

- ported: same inputs and expectation the replica pinned (26 cases);
- rewritten: same inputs, expectation updated to the F-034 contract —
  redundant-phrase cleanup fires only on a REAL overlap AND only when the
  phrase appears in the previous text; whitespace collapses after a strip
  (4 cases);
- new: the audit repro byte-identity pin and the true-positive strip case.

Production anchors at the fix: overlap scan, ``if max_overlap > 0:`` branch
holding the phrase loop, ``phrase in stitched and phrase in previous``.
"""

import pytest

from inference_worker import stitch_transcripts, strip_punct


class TestNoOverlapByteIdentity:
    """F-034: with no overlap the output IS the input, byte-identical."""

    def test_no_overlap_returns_current_unchanged(self):
        previous = "The report shows normal findings."
        current = "The lungs are clear."
        assert stitch_transcripts(previous, current) == current

    def test_audit_repro_nonoverlapping_chunk_is_byte_identical(self):
        # The audit's executed repro (issue #40 F-034): a non-overlapping
        # continuation containing a listed phrase must come back whole.
        previous = "Findings are unremarkable."
        current = "The patient presents with chest pain."
        result = stitch_transcripts(previous, current)
        assert result == current
        assert "  " not in result

    def test_phrase_in_current_only_survives_no_overlap(self):
        # rewritten from TestRedundantPhraseCleanup.patient_presents_with_stripped:
        # the 1-word overlap is real, but the phrase does NOT appear in
        # previous -> no strip, clinical content survives.
        result = stitch_transcripts("abc def", "def patient presents with chest pain")
        assert result == "patient presents with chest pain"

    def test_phrase_in_current_only_survives_was_noted(self):
        # rewritten from TestRedundantPhraseCleanup.was_noted_to_have_stripped:
        # phrase not in previous -> no strip (and no "the  a mass" double space).
        result = stitch_transcripts(
            "ctx here", "here the patient was noted to have a mass"
        )
        assert result == "the patient was noted to have a mass"

    def test_phrase_in_current_only_survives_assessment(self):
        # rewritten from TestRedundantPhraseCleanup.assessment_and_plan_stripped_mid_string.
        result = stitch_transcripts("prev context", "context assessment and plan final words")
        assert result == "assessment and plan final words"

    def test_first_match_semantics_with_phrase_in_both_texts(self):
        # rewritten from TestRedundantPhraseCleanup.only_first_matching_phrase_removed:
        # with the phrase present in BOTH texts the strip fires once (first
        # match), whitespace collapses, the rest of the sentence survives.
        previous = "the patient presents with word"
        current = "word patient presents with pain"
        result = stitch_transcripts(previous, current)
        assert result == "pain"
        assert "  " not in result

    def test_assessment_and_plan_stripped_when_in_both_texts(self):
        # PRR-028: a SECOND listed phrase keeps a strip-fires pin (in both
        # texts, real overlap) so removing it from the phrase list fails a test.
        previous = "note assessment and plan word"
        current = "word assessment and plan unchanged"
        result = stitch_transcripts(previous, current)
        assert result == "unchanged"
        assert "  " not in result

    def test_only_first_listed_phrase_stripped_when_both_in_both_texts(self):
        # Break exclusivity (plan-critic round-2 advisory): TWO listed phrases
        # present in BOTH texts — exactly one strip fires per stitch (the first
        # match, "patient presents with"); the second listed phrase
        # ("was noted to have") SURVIVES the same call. Deleting the loop's
        # `break` fails this test.
        previous = "the patient presents with was noted to have word"
        current = "word patient presents with was noted to have pain"
        result = stitch_transcripts(previous, current)
        assert result == "was noted to have pain"
        assert "patient presents with" not in result
        assert "  " not in result


class TestOverlapDetection:
    """Overlapping words are detected and removed (ported cases)."""

    def test_basic_overlap_removal(self):
        assert stitch_transcripts("Hello world.", "World is here.") == "is here."

    def test_multi_word_overlap_removal(self):
        # "c d" appears at the end of previous and start of current.
        assert stitch_transcripts("a b c d", "c d e f") == "e f"

    def test_longest_match_wins(self):
        # The 3-word check fails, the 2-word check ("beta gamma") wins.
        assert stitch_transcripts("alpha beta gamma", "beta gamma delta") == "delta"

    def test_case_insensitive_comparison_preserves_current_case(self):
        assert stitch_transcripts("found MASS", "mass was seen") == "was seen"

    def test_punctuation_stripped_for_comparison(self):
        assert stitch_transcripts("findings.", "findings are normal") == "are normal"

    def test_overlap_equal_to_whole_current(self):
        assert stitch_transcripts("one two three four", "three four") == ""

    def test_repeated_word_overlap(self):
        assert stitch_transcripts("say it", "it it again") == "it again"

    def test_overlap_words_parameter_limits_search(self):
        assert stitch_transcripts("a b c", "b c d", overlap_words=1) == "b c d"

    def test_overlap_words_one_matches_single_word(self):
        assert stitch_transcripts("a b c", "c d e", overlap_words=1) == "d e"

    def test_overlap_words_one(self):
        assert stitch_transcripts("one two", "two one three", overlap_words=1) == (
            "one three"
        )

    def test_two_argument_call(self):
        assert stitch_transcripts("Hello world.", "World test.") == "test."

    def test_overlap_larger_than_shorter_text(self):
        assert stitch_transcripts("a b c d e f g h", "g h") == ""

    def test_non_list_phrase_survives_stitch(self):
        # ported: the historical "mass was identified as a" phrase is NOT in
        # the production list, so it survives stitching.
        result = stitch_transcripts(
            "The patient has a liver mass.", "Mass was identified as a 2cm lesion."
        )
        assert result == "was identified as a 2cm lesion."


class TestEdgeCases:
    """Empty and degenerate inputs (ported)."""

    def test_empty_previous_returns_current(self):
        assert stitch_transcripts("", "current text") == "current text"

    def test_empty_current_returns_current(self):
        assert stitch_transcripts("previous text", "") == ""

    def test_both_empty(self):
        assert stitch_transcripts("", "") == ""

    def test_whitespace_only_current_returned_unchanged(self):
        assert stitch_transcripts("prev", "   ") == "   "

    def test_whitespace_only_previous_returns_current(self):
        assert stitch_transcripts("   ", "next segment") == "next segment"


class TestStripPunct:
    """Direct tests of the production comparison helper (ported)."""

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
    raise SystemExit(pytest.main([__file__, "-v"]))
