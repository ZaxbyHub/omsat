import numpy as np
import sys
import os

# Copy the function to test in isolation
def ctc_greedy_decode(logits: np.ndarray, tokenizer) -> tuple:
    """Decode CTC logits to text using greedy (argmax) decoding with blank-token collapsing.

    Performs softmax over the vocabulary dimension, takes argmax at each frame,
    then applies standard CTC collapsing: consecutive repeated tokens are merged
    and blank tokens (id=0, <epsilon>) are removed.

    Args:
        logits: Raw model output of shape (1, T, vocab_size) — e.g. (1, T, 512).
        tokenizer: A PreTrainedTokenizerFast instance for decoding token ids to text.

    Returns:
        tuple: (text: str, confidence: float)
            - text: Decoded transcript string (whitespace-stripped).
            - confidence: Mean max-softmax probability of selected non-blank tokens,
              or 0.0 if all frames are blank or logits are empty.
    """
    # Guard: empty sequence (e.g. very short audio producing 0 frames)
    if logits.shape[1] == 0:
        return "", 0.0

    # Retrieve blank token id from tokenizer; fall back to 0 (<epsilon>) if not set
    blank_id = getattr(tokenizer, "blank_token_id", 0)
    if blank_id is None:
        blank_id = 0

    arr = logits[0]  # (T, vocab_size)
    # Numerically stable softmax
    max_vals = arr.max(axis=-1, keepdims=True)
    e = np.exp(arr - max_vals)
    probs = e / e.sum(axis=-1, keepdims=True)  # (T, vocab_size)
    ids = probs.argmax(axis=-1)                # (T,)

    # CTC collapse: remove consecutive repeats then blanks
    prev = None
    tokens = []
    for i in ids:
        if i == blank_id or i == prev:
            prev = i
            continue
        tokens.append(int(i))
        prev = i

    # Early return for all-blank / silent audio
    if not tokens:
        return "", 0.0

    text = tokenizer.decode(tokens, skip_special_tokens=True).strip()

    # Confidence: mean probability of the actually chosen non-blank token per frame
    non_blank = ids != blank_id
    selected_probs = probs[np.arange(len(ids)), ids]     # prob of argmax token each frame
    confidence = float(selected_probs[non_blank].mean()) if non_blank.any() else 0.0
    return text, confidence


# Mock tokenizer classes for testing
class MockTokenizer:
    blank_token_id = 0
    def decode(self, tokens, skip_special_tokens=True):
        return " ".join(str(t) for t in tokens)

class MockTokenizerNoBlanks:
    # no blank_token_id attribute — tests the fallback
    def decode(self, tokens, skip_special_tokens=True):
        return " ".join(str(t) for t in tokens)


def test_verification():
    """Run verification tests for ctc_greedy_decode function"""
    
    print("Running verification tests...")
    
    # Test 1: Empty logits (shape 1,0,512) → returns ("", 0.0)
    logits_empty = np.array([[[0.0] * 512] * 0])  # Shape (1, 0, 512)
    result = ctc_greedy_decode(logits_empty, MockTokenizer())
    assert result == ("", 0.0), f"Test 1 failed: expected ('', 0.0), got {result}"
    print("PASS: Test 1 passed: Empty logits")
    
    # Test 2: All-blank logits (all frames predict id=0) → returns ("", 0.0)
    logits_all_blank = np.array([[[0.0] * 512] * 3])  # Shape (1, 3, 512)
    logits_all_blank[0, :, 0] = 10.0  # Set all frames to predict token 0 (blank)
    result = ctc_greedy_decode(logits_all_blank, MockTokenizer())
    assert result == ("", 0.0), f"Test 2 failed: expected ('', 0.0), got {result}"
    print("PASS: Test 2 passed: All-blank logits")
    
    # Test 3: Single non-blank token logits → returns non-empty text, confidence > 0
    logits_single = np.array([[[0.0] * 512] * 2])  # Shape (1, 2, 512)
    logits_single[0, 0, 10] = 10.0  # Predict token 10 on frame 0
    logits_single[0, 1, 10] = 10.0  # Predict token 10 on frame 1
    result = ctc_greedy_decode(logits_single, MockTokenizer())
    assert isinstance(result, tuple), f"Test 3 failed: expected tuple, got {type(result)}"
    assert len(result) == 2, f"Test 3 failed: expected tuple of length 2, got {len(result)}"
    assert isinstance(result[0], str), f"Test 3 failed: expected string, got {type(result[0])}"
    assert isinstance(result[1], float), f"Test 3 failed: expected float, got {type(result[1])}"
    assert result[0] != "", f"Test 3 failed: expected non-empty text, got '{result[0]}'"
    assert result[1] > 0.0, f"Test 3 failed: expected confidence > 0, got {result[1]}"
    print("PASS: Test 3 passed: Single non-blank token logits")
    
    # Test 4: Repeated tokens (e.g. [5,5,5,0,6,6]) → CTC collapses to [5,6], NOT [5,5,5,6,6]
    logits_repeated = np.array([[[0.0] * 512] * 6])  # Shape (1, 6, 512)
    logits_repeated[0, 0, 5] = 10.0  # Frame 0: token 5
    logits_repeated[0, 1, 5] = 10.0  # Frame 1: token 5
    logits_repeated[0, 2, 5] = 10.0  # Frame 2: token 5
    logits_repeated[0, 3, 0] = 10.0  # Frame 3: token 0 (blank)
    logits_repeated[0, 4, 6] = 10.0  # Frame 4: token 6
    logits_repeated[0, 5, 6] = 10.0  # Frame 5: token 6
    result = ctc_greedy_decode(logits_repeated, MockTokenizer())
    assert result[0] == "5 6", f"Test 4 failed: expected '5 6', got '{result[0]}'"
    print("PASS: Test 4 passed: Repeated tokens CTC collapsing")
    
    # Test 5: Returns tuple of (str, float)
    logits_tuple = np.array([[[0.0] * 512] * 2])  # Shape (1, 2, 512)
    logits_tuple[0, 0, 1] = 10.0
    logits_tuple[0, 1, 2] = 10.0
    result = ctc_greedy_decode(logits_tuple, MockTokenizer())
    assert isinstance(result, tuple), f"Test 5 failed: expected tuple, got {type(result)}"
    assert len(result) == 2, f"Test 5 failed: expected tuple of length 2, got {len(result)}"
    assert isinstance(result[0], str), f"Test 5 failed: expected str, got {type(result[0])}"
    assert isinstance(result[1], float), f"Test 5 failed: expected float, got {type(result[1])}"
    print("PASS: Test 5 passed: Returns tuple of (str, float)")
    
    # Test 6: Confidence is in range [0.0, 1.0]
    logits_confidence = np.array([[[0.0] * 512] * 2])  # Shape (1, 2, 512)
    logits_confidence[0, 0, 1] = 10.0
    logits_confidence[0, 1, 2] = 10.0
    result = ctc_greedy_decode(logits_confidence, MockTokenizer())
    assert 0.0 <= result[1] <= 1.0, f"Test 6 failed: confidence out of range [0.0, 1.0], got {result[1]}"
    print("PASS: Test 6 passed: Confidence in range [0.0, 1.0]")
    
    # Test 7: Tokenizer without blank_token_id attribute (fallback to 0) works correctly
    logits_fallback = np.array([[[0.0] * 512] * 2])  # Shape (1, 2, 512)
    logits_fallback[0, 0, 1] = 10.0
    logits_fallback[0, 1, 2] = 10.0
    result = ctc_greedy_decode(logits_fallback, MockTokenizerNoBlanks())
    assert result[0] == "1 2", f"Test 7 failed: expected '1 2', got '{result[0]}'"
    print("PASS: Test 7 passed: Fallback to blank_id=0 works correctly")
    
    # Test 8: Text is stripped of leading/trailing whitespace
    class MockTokenizerWithSpaces:
        blank_token_id = 0
        def decode(self, tokens, skip_special_tokens=True):
            return "  " + " ".join(str(t) for t in tokens) + "  "  # Add leading/trailing spaces
    
    logits_spaces = np.array([[[0.0] * 512] * 2])  # Shape (1, 2, 512)
    logits_spaces[0, 0, 1] = 10.0
    logits_spaces[0, 1, 2] = 10.0
    result = ctc_greedy_decode(logits_spaces, MockTokenizerWithSpaces())
    assert result[0] == "1 2", f"Test 8 failed: expected '1 2' (stripped), got '{result[0]}'"
    print("PASS: Test 8 passed: Text is stripped of leading/trailing whitespace")


def test_adversarial():
    """Run adversarial tests for ctc_greedy_decode function"""
    
    print("Running adversarial tests...")
    
    # Test 1: Logits with extremely large values (1e30) — no overflow/NaN in softmax
    logits_large = np.array([[[0.0] * 512] * 2])  # Shape (1, 2, 512)
    logits_large[0, 0, 1] = 1e30
    logits_large[0, 1, 2] = 1e30
    result = ctc_greedy_decode(logits_large, MockTokenizer())
    assert isinstance(result, tuple), "Test 1 failed: expected tuple"
    assert result[0] != "", "Test 1 failed: expected non-empty text"
    assert not np.isnan(result[1]) and not np.isinf(result[1]), "Test 1 failed: confidence is NaN or infinity"
    print("PASS: Test 1 passed: Extremely large values handled correctly")
    
    # Test 2: Logits with very negative values (-1e30) — no underflow/NaN
    logits_negative = np.array([[[0.0] * 512] * 2])  # Shape (1, 2, 512)
    logits_negative[0, 0, 1] = -1e30
    logits_negative[0, 1, 2] = -1e30
    result = ctc_greedy_decode(logits_negative, MockTokenizer())
    assert isinstance(result, tuple), "Test 2 failed: expected tuple"
    # The test is more about ensuring no crash and valid confidence, not about text content
    assert not np.isnan(result[1]) and not np.isinf(result[1]), "Test 2 failed: confidence is NaN or infinity"
    print("PASS: Test 2 passed: Very negative values handled correctly")
    
    # Test 3: Logits all zeros — deterministic output (uniform probs), no crash
    logits_zeros = np.array([[[0.0] * 512] * 3])  # Shape (1, 3, 512)
    result = ctc_greedy_decode(logits_zeros, MockTokenizer())
    assert result == ("", 0.0), "Test 3 failed: expected ('', 0.0) for all zeros"
    print("PASS: Test 3 passed: All zeros logits handled correctly")
    
    # Test 4: Single frame logit (T=1) — works correctly
    logits_single_frame = np.array([[[0.0] * 512] * 1])  # Shape (1, 1, 512)
    logits_single_frame[0, 0, 42] = 10.0
    result = ctc_greedy_decode(logits_single_frame, MockTokenizer())
    assert result[0] == "42", f"Test 4 failed: expected '42', got '{result[0]}'"
    print("PASS: Test 4 passed: Single frame logit works correctly")
    
    # Test 5: All same token (non-blank) repeated — collapses to one token
    logits_same_token = np.array([[[0.0] * 512] * 5])  # Shape (1, 5, 512)
    for i in range(5):
        logits_same_token[0, i, 7] = 10.0  # All frames predict token 7
    result = ctc_greedy_decode(logits_same_token, MockTokenizer())
    assert result[0] == "7", f"Test 5 failed: expected '7', got '{result[0]}'"
    print("PASS: Test 5 passed: All same token repeated collapses correctly")


if __name__ == "__main__":
    try:
        test_verification()
        test_adversarial()
        print("\nAll tests passed!")
        sys.exit(0)
    except Exception as e:
        print(f"\nTest failed: {e}")
        sys.exit(1)