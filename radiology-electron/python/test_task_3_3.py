"""Tests for the production ctc_greedy_decode (inference_worker.py:1657-1720).

The real contract:

- returns a (text: str, confidence: float) tuple;
- the blank token id is hard-coded to 0 (production :1702); the tokenizer is
  only used for decoding and is called as
  tokenizer.decode(tokens, skip_special_tokens=True);
- logits arrive either as an openvino-result-style object exposing a
  ``.data`` ndarray (the shape production's own call site feeds it, of
  (1, T, vocab) or (T, vocab)) or as a one-element list wrapping an
  ndarray;
- CTC collapsing merges consecutive duplicate tokens and drops blanks;
- confidence is the mean of the RAW per-frame maxima over non-blank frames
  (no softmax normalization);
- degenerate inputs (empty frames, all-blank, batch dimension > 1,
  all-zeros) return ("", 0.0).
"""

from unittest.mock import MagicMock

import numpy as np
import pytest

from inference_worker import ctc_greedy_decode


class _OvLogits:
    """Minimal stand-in for an openvino inference result: the production
    decoder reads the ndarray through the ``.data`` attribute."""

    def __init__(self, arr):
        self.data = arr


class JoiningTokenizer:
    """Tokenizer stub: joins token ids with spaces (the real decoder only
    needs decode(tokens, skip_special_tokens=True); it never reads a
    blank_token_id attribute because blank is hard-coded to 0)."""

    def decode(self, tokens, skip_special_tokens=True):
        return " ".join(str(t) for t in tokens)


def make_logits(ids, vocab=512, value=10.0):
    """Build a (1, T, vocab) array whose argmax per frame is ids[t]."""
    arr = np.zeros((1, len(ids), vocab))
    for frame, token in enumerate(ids):
        arr[0, frame, token] = value
    return arr


class TestVerification:
    def test_empty_frames_returns_empty_result(self):
        result = ctc_greedy_decode(_OvLogits(np.zeros((1, 0, 512))), JoiningTokenizer())
        assert result == ("", 0.0)

    def test_all_blank_frames_returns_empty_result(self):
        result = ctc_greedy_decode(
            _OvLogits(make_logits([0, 0, 0])), JoiningTokenizer()
        )
        assert result == ("", 0.0)

    def test_single_non_blank_token_types(self):
        result = ctc_greedy_decode(
            _OvLogits(make_logits([10, 10])), JoiningTokenizer()
        )
        assert isinstance(result, tuple)
        assert len(result) == 2
        assert isinstance(result[0], str)
        assert isinstance(result[1], float)
        assert result[0] != ""
        assert result[1] > 0.0

    def test_repeated_tokens_collapse(self):
        # [5, 5, 5, blank, 6, 6] -> tokens [5, 6]
        result = ctc_greedy_decode(
            _OvLogits(make_logits([5, 5, 5, 0, 6, 6])), JoiningTokenizer()
        )
        assert result[0] == "5 6"

    def test_consecutive_duplicates_without_blank_collapse(self):
        result = ctc_greedy_decode(
            _OvLogits(make_logits([3, 3, 4, 4])), JoiningTokenizer()
        )
        assert result[0] == "3 4"

    def test_blank_separator_allows_repeated_token(self):
        # CTC semantics: [3, blank, 3] decodes to two distinct 3 tokens.
        result = ctc_greedy_decode(
            _OvLogits(make_logits([3, 0, 3])), JoiningTokenizer()
        )
        assert result[0] == "3 3"

    def test_two_dimensional_data_accepted(self):
        # A (T, vocab) .data array skips the batch-0 unwrap.
        result = ctc_greedy_decode(
            _OvLogits(make_logits([5, 5, 5, 0, 6, 6])[0]), JoiningTokenizer()
        )
        assert result[0] == "5 6"

    def test_one_element_list_wrapping_ndarray_accepted(self):
        result = ctc_greedy_decode(
            [make_logits([1, 2])[0]], JoiningTokenizer()
        )
        assert result[0] == "1 2"

    def test_single_frame(self):
        result = ctc_greedy_decode(
            _OvLogits(make_logits([42])), JoiningTokenizer()
        )
        assert result == ("42", 10.0)

    def test_all_same_non_blank_token_collapses_to_one(self):
        result = ctc_greedy_decode(
            _OvLogits(make_logits([7, 7, 7, 7, 7])), JoiningTokenizer()
        )
        assert result[0] == "7"


class TestConfidence:
    def test_confidence_is_mean_raw_max_of_non_blank_frames(self):
        # Frame maxima: 0.8 (token 1), 0.9 (blank -> excluded), 0.9 (token 1)
        logits = np.array(
            [[[0.0, 0.8], [0.9, 0.1], [0.1, 0.9]]]
        )
        text, confidence = ctc_greedy_decode(_OvLogits(logits), JoiningTokenizer())
        assert text == "1 1"  # token 1, blank separator, token 1 again
        assert confidence == pytest.approx(0.85)  # mean(0.8, 0.9)

    def test_confidence_excludes_blank_frames(self):
        # Only one non-blank frame with max 0.8; the blank frame's 0.9 must
        # not drag the average.
        logits = np.array([[[0.0, 0.8, 0.1], [0.9, 0.05, 0.05]]])
        text, confidence = ctc_greedy_decode(_OvLogits(logits), JoiningTokenizer())
        assert text == "1"
        assert confidence == pytest.approx(0.8)

    def test_confidence_is_raw_max_not_softmax(self):
        # Production reads maxima directly from the logits: a 1e30 logit
        # yields a 1e30 confidence (finite, no NaN), not a softmaxed 1.0.
        logits = np.array([[[0.0, 1e30], [1e30, 0.0]]])
        text, confidence = ctc_greedy_decode(_OvLogits(logits), JoiningTokenizer())
        assert text == "1"
        assert np.isfinite(confidence)
        assert confidence == pytest.approx(1e30)

    def test_all_zero_logits_returns_empty(self):
        # Uniform zeros: argmax is index 0 (blank) on every frame.
        result = ctc_greedy_decode(_OvLogits(np.zeros((1, 3, 512))), JoiningTokenizer())
        assert result == ("", 0.0)

    def test_dominated_negative_logits_decode_to_blank(self):
        # -1e30 candidates lose to the 0.0 blank logit on every frame.
        logits = np.zeros((1, 2, 512))
        logits[0, 0, 1] = -1e30
        logits[0, 1, 2] = -1e30
        result = ctc_greedy_decode(_OvLogits(logits), JoiningTokenizer())
        assert result == ("", 0.0)


class TestDegenerateShapes:
    def test_batch_dimension_greater_than_one_returns_empty(self):
        # Production only extracts batch 0 when shape[0] == 1; a (2, T, V)
        # array is rejected as an unexpected shape.
        result = ctc_greedy_decode(
            _OvLogits(np.zeros((2, 3, 512))), JoiningTokenizer()
        )
        assert result == ("", 0.0)


class TestTokenizerContract:
    def test_decode_called_with_skip_special_tokens(self):
        tokenizer = MagicMock()
        tokenizer.decode.return_value = "decoded text"
        result = ctc_greedy_decode(_OvLogits(make_logits([3, 4])), tokenizer)
        assert result == ("decoded text", 10.0)
        tokenizer.decode.assert_called_once_with([3, 4], skip_special_tokens=True)

    def test_magicmock_decode_return_value_used_verbatim(self):
        tokenizer = MagicMock()
        tokenizer.decode.return_value = "hello world"
        text, _ = ctc_greedy_decode(_OvLogits(make_logits([1, 2])), tokenizer)
        assert text == "hello world"

    def test_decoded_text_is_stripped(self):
        class PaddingTokenizer:
            def decode(self, tokens, skip_special_tokens=True):
                return "  " + " ".join(str(t) for t in tokens) + "  "

        result = ctc_greedy_decode(
            _OvLogits(make_logits([1, 2])), PaddingTokenizer()
        )
        assert result[0] == "1 2"


if __name__ == "__main__":
    # pytest is the supported runner (see python/conftest.py).
    raise SystemExit(pytest.main([__file__, "-v"]))
