"""
Test for batch_compiled KeyError fix in apply_user_vocab()
Tests vocabulary term matching with various case combinations.
This is a standalone test that copies the relevant function logic.
"""
import re
import sys


# Copy of constants needed for the function
MAX_CORRECTIONS = 128
MAX_TERM_LENGTH = 80

# Copy of the vocab regex cache (module-level variable)
_vocab_regex_cache = {}


def apply_user_vocab(text: str, user_vocab: dict) -> str:
    """Apply user vocabulary corrections - copied from inference_worker.py"""
    if not text or not user_vocab:
        return text

    # Optimization 1: Limit total corrections early
    corrections_to_process = list(user_vocab.items())
    if len(corrections_to_process) > MAX_CORRECTIONS:
        corrections_to_process = corrections_to_process[:MAX_CORRECTIONS]

    # Optimization 2: Filter and validate in single pass
    valid_corrections = []
    skipped_count = 0
    for wrong, right in corrections_to_process:
        if len(wrong) > MAX_TERM_LENGTH or len(right) > MAX_TERM_LENGTH:
            skipped_count += 1
            continue
        if not wrong or not right:
            skipped_count += 1
            continue
        valid_corrections.append((wrong, right))

    if not valid_corrections:
        return text

    # Optimization 3: Sort by length ONCE (longest first)
    sorted_corrections = sorted(valid_corrections, key=lambda x: len(x[0]), reverse=True)

    # Optimization 4: Batch compile regex patterns (check cache first)
    batch_compiled = {}
    batch_failures = []
    for wrong, right in sorted_corrections:
        cache_key = wrong.lower()
        if cache_key in _vocab_regex_cache:
            batch_compiled[cache_key] = _vocab_regex_cache[cache_key]
        else:
            try:
                escaped_wrong = re.escape(wrong)
                pattern = re.compile(r'\b' + escaped_wrong + r'\b', re.IGNORECASE)
                _vocab_regex_cache[cache_key] = pattern
                batch_compiled[cache_key] = pattern
            except re.error as e:
                batch_failures.append(wrong)
                continue

    # Optimization 5: Apply all successful corrections in batch
    if batch_compiled:
        for wrong, right in sorted_corrections:
            if wrong.lower() not in batch_compiled:
                continue
            try:
                text = batch_compiled[wrong.lower()].sub(right, text)
            except Exception as e:
                if wrong not in batch_failures:
                    batch_failures.append(wrong)

    return text


# ========== TESTS ==========

def test_lowercase_vocab_term():
    """Test 1: All lowercase vocabulary term should work (regression check)."""
    user_vocab = {"cardiac": "heart"}
    text = "The patient has cardiac issues."
    result = apply_user_vocab(text, user_vocab)
    assert result == "The patient has heart issues.", f"Expected 'The patient has heart issues.', got '{result}'"
    print("[PASS] test_lowercase_vocab_term")


def test_uppercase_vocab_term():
    """Test 2: All uppercase vocabulary term should work."""
    user_vocab = {"ER": "emergency room"}
    text = "The patient went to the ER."
    result = apply_user_vocab(text, user_vocab)
    assert result == "The patient went to the emergency room.", f"Expected 'The patient went to the emergency room.', got '{result}'"
    print("[PASS] test_uppercase_vocab_term")


def test_mixed_case_vocab_term():
    """Test 3: Mixed case vocabulary term should work."""
    user_vocab = {"Cardiac": "heart"}
    text = "The patient has Cardiac issues."
    result = apply_user_vocab(text, user_vocab)
    assert result == "The patient has heart issues.", f"Expected 'The patient has heart issues.', got '{result}'"
    print("[PASS] test_mixed_case_vocab_term")


def test_mixed_case_input_text():
    """Test 4: Input text with different case variations should match."""
    user_vocab = {"cardiac": "heart"}
    test_cases = [
        ("The patient has cardiac issues.", "The patient has heart issues."),
        ("The patient has CARDIAC issues.", "The patient has heart issues."),
        ("The patient has Cardiac issues.", "The patient has heart issues."),
    ]
    for text, expected in test_cases:
        result = apply_user_vocab(text, user_vocab)
        assert result == expected, f"For input '{text}', expected '{expected}', got '{result}'"
    print("[PASS] test_mixed_case_input_text")


def test_multiple_mixed_case_terms():
    """Test 5: Multiple vocabulary terms with different case combinations."""
    user_vocab = {
        "HOsptl": "hospital",
        "Cardiac": "heart",
        "ABC": "American Cancer Society",
        "cT": "computed tomography"
    }
    text = "Patient taken to HOsptl. Cardiac evaluation needed. ABC screening. cT scan ordered."
    result = apply_user_vocab(text, user_vocab)
    assert "hospital" in result, f"Expected 'hospital' in result, got '{result}'"
    assert "heart" in result, f"Expected 'heart' in result, got '{result}'"
    assert "American Cancer Society" in result, f"Expected 'American Cancer Society' in result, got '{result}'"
    assert "computed tomography" in result, f"Expected 'computed tomography' in result, got '{result}'"
    print("[PASS] test_multiple_mixed_case_terms")


def test_case_insensitive_matching():
    """Test 6: Vocabulary replacement should be case-insensitive."""
    user_vocab = {"hospital": "medical center"}
    test_cases = [
        ("Patient at hospital", "Patient at medical center"),
        ("Patient at HOSPITAL", "Patient at medical center"),
        ("Patient at Hospital", "Patient at medical center"),
    ]
    for text, expected in test_cases:
        result = apply_user_vocab(text, user_vocab)
        assert result == expected, f"For input '{text}', expected '{expected}', got '{result}'"
    print("[PASS] test_case_insensitive_matching")


def test_special_characters_in_vocab():
    """Test 7: Vocabulary with special characters should work."""
    user_vocab = {"a-fib": "atrial fibrillation"}
    text = "Patient has a-fib."
    result = apply_user_vocab(text, user_vocab)
    assert result == "Patient has atrial fibrillation.", f"Expected 'Patient has atrial fibrillation.', got '{result}'"
    print("[PASS] test_special_characters_in_vocab")


def test_empty_vocab():
    """Test 8: Empty vocabulary should return text unchanged."""
    user_vocab = {}
    text = "The patient has cardiac issues."
    result = apply_user_vocab(text, user_vocab)
    assert result == text, f"Expected '{text}', got '{result}'"
    print("[PASS] test_empty_vocab")


def test_empty_text():
    """Test 9: Empty text should return empty string."""
    user_vocab = {"cardiac": "heart"}
    text = ""
    result = apply_user_vocab(text, user_vocab)
    assert result == "", f"Expected '', got '{result}'"
    print("[PASS] test_empty_text")


def test_no_match():
    """Test 10: Text with no matching vocabulary should remain unchanged."""
    user_vocab = {"xyz123": "replacement"}
    text = "The patient has cardiac issues."
    result = apply_user_vocab(text, user_vocab)
    assert result == text, f"Expected '{text}', got '{result}'"
    print("[PASS] test_no_match")


def test_batch_compiled_keyerror_fix():
    """
    Test 11: Critical test for batch_compiled KeyError fix.
    
    The bug was that batch_compiled used wrong.lower() as keys, but
    the lookup used 'wrong' (original case), causing KeyError or
    entries being skipped.
    
    This test specifically verifies that entries that would have
    been skipped due to case mismatch are now properly processed.
    """
    # Vocabulary with various case patterns that would trigger the bug
    user_vocab = {
        "Patient": "Subject",          # Capitalized - would be SKIPPED in buggy code
        "MRI": "Scan",                # All caps - would be SKIPPED in buggy code
        "ER": "Emergency Room",       # All caps - would be SKIPPED in buggy code
        "Cardiac": "Heart",           # Capitalized - would be SKIPPED in buggy code
        "cT": "CT Scan",              # Mixed - would be SKIPPED in buggy code
        "lowercase": "replaced",      # Lowercase - would work in both
    }
    
    text = "The Patient had an MRI. Cardiac findings. ER visit. cT scan done. lowercase text."
    result = apply_user_vocab(text, user_vocab)
    
    # Verify all replacements occurred
    assert "Subject" in result, f"Expected 'Subject' in result, got '{result}'"
    assert "Scan" in result, f"Expected 'Scan' in result, got '{result}'"
    assert "Emergency Room" in result, f"Expected 'Emergency Room' in result, got '{result}'"
    assert "Heart" in result, f"Expected 'Heart' in result, got '{result}'"
    assert "CT Scan" in result, f"Expected 'CT Scan' in result, got '{result}'"
    assert "replaced" in result, f"Expected 'replaced' in result, got '{result}'"
    
    # Verify originals are NOT in result
    assert "Patient" not in result, f"'Patient' should not be in result: {result}"
    assert "MRI" not in result, f"'MRI' should not be in result: {result}"
    assert "Cardiac" not in result, f"'Cardiac' should not be in result: {result}"
    
    print("[PASS] test_batch_compiled_keyerror_fix")


def run_all_tests():
    """Run all tests and report results."""
    print("=" * 60)
    print("Testing batch_compiled KeyError fix in apply_user_vocab()")
    print("=" * 60)
    
    tests = [
        test_lowercase_vocab_term,
        test_uppercase_vocab_term,
        test_mixed_case_vocab_term,
        test_mixed_case_input_text,
        test_multiple_mixed_case_terms,
        test_case_insensitive_matching,
        test_special_characters_in_vocab,
        test_empty_vocab,
        test_empty_text,
        test_no_match,
        test_batch_compiled_keyerror_fix,
    ]
    
    passed = 0
    failed = 0
    failed_tests = []
    
    for test in tests:
        try:
            test()
            passed += 1
        except AssertionError as e:
            failed += 1
            failed_tests.append((test.__name__, str(e)))
            print(f"[FAIL] {test.__name__}: {e}")
        except Exception as e:
            failed += 1
            failed_tests.append((test.__name__, f"Unexpected error: {e}"))
            print(f"[ERROR] {test.__name__}: {e}")
    
    print("\n" + "=" * 60)
    print(f"RESULTS: {passed} passed, {failed} failed")
    print("=" * 60)
    
    if failed_tests:
        print("\nFailed tests:")
        for name, error in failed_tests:
            print(f"  - {name}: {error}")
        return False
    else:
        print("\nVERDICT: PASS - All tests passed!")
        return True


if __name__ == "__main__":
    success = run_all_tests()
    sys.exit(0 if success else 1)
