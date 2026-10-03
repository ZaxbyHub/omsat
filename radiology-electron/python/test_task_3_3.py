"""Tests for the production ctc_greedy_decode (inference_worker.py).

The real contract (issue #39, F-037: confidence semantics are softmax
probabilities — previously the mean of RAW per-frame logit maxima, which
escaped [0, 1]):

- returns a (text: str, confidence: float) tuple;
- the blank token id is hard-coded to 0; the tokenizer is
  only used for decoding and is called as
  tokenizer.decode(tokens, skip_special_tokens=True);
- logits arrive either as an openvino-result-style object exposing a
  ``.data`` ndarray (a legacy wrapper shape production keeps accepting), as
  an OVDict-style mapping, as a plain ndarray, or as a one-element list
  wrapping an ndarray;
- CTC collapsing merges consecutive duplicate tokens and drops blanks;
- confidence is the mean of the per-frame SOFTMAX maxima over non-blank
  frames — a probability in [0, 1] (the worker reports this via its
  confidence_is_probability status flag);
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
        # One-hot logit 10.0 over vocab 512: softmax max is
        # e^10 / (511 + e^10) = 0.9773266...
        assert result[0] == "42"
        assert result[1] == pytest.approx(0.9773266433479069)

    def test_all_same_non_blank_token_collapses_to_one(self):
        result = ctc_greedy_decode(
            _OvLogits(make_logits([7, 7, 7, 7, 7])), JoiningTokenizer()
        )
        assert result[0] == "7"


class TestConfidence:
    def test_confidence_is_mean_softmax_max_of_non_blank_frames(self):
        # Issue #39 (F-037): frame maxima are softmax PROBABILITIES now.
        # Frame maxima: e^0.8/(1+e^0.8) (token 1), 0.6900 (blank -> excluded),
        # e^0.9/(e^0.1+e^0.9) (token 1) — mean of the two non-blank frames.
        logits = np.array(
            [[[0.0, 0.8], [0.9, 0.1], [0.1, 0.9]]]
        )
        text, confidence = ctc_greedy_decode(_OvLogits(logits), JoiningTokenizer())
        assert text == "1 1"  # token 1, blank separator, token 1 again
        assert confidence == pytest.approx(0.6899744811276125)

    def test_confidence_excludes_blank_frames(self):
        # Only one non-blank frame; the blank frame's higher raw logit must
        # not drag the average (softmax max of [0.0, 0.8, 0.1] = 0.5139).
        logits = np.array([[[0.0, 0.8, 0.1], [0.9, 0.05, 0.05]]])
        text, confidence = ctc_greedy_decode(_OvLogits(logits), JoiningTokenizer())
        assert text == "1"
        assert confidence == pytest.approx(0.5138972546178763)

    def test_confidence_is_softmax_probability_for_extreme_logits(self):
        # Issue #39 (F-037): a 1e30 logit softmaxes to exactly 1.0
        # (exp(-1e30) underflows to 0.0), so confidence stays a finite
        # probability in [0, 1] instead of the raw 1e30 logit value.
        logits = np.array([[[0.0, 1e30], [1e30, 0.0]]])
        text, confidence = ctc_greedy_decode(_OvLogits(logits), JoiningTokenizer())
        assert text == "1"
        assert np.isfinite(confidence)
        assert confidence == pytest.approx(1.0)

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
        # Issue #39 (F-037): softmax max of a one-hot 10.0 over vocab 512.
        assert result[0] == "decoded text"
        assert result[1] == pytest.approx(0.9773266433479069)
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
