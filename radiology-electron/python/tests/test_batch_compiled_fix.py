"""
Test for Task 1.3: batch_compiled KeyError fix
Standalone test that verifies the fix logic without importing the module.
"""
import re
import sys


def simulate_original_bug():
    """
    Simulate the original bug scenario to demonstrate the KeyError.
    
    Original code (buggy):
        batch_compiled[cache_key] = pattern  # cache_key = wrong.lower()
        ...
        if wrong not in batch_compiled:  # Uses original case!
            continue
        batch_compiled[wrong].sub(...)  # KeyError - would skip due to guard!
        
    The actual bug was that mixed-case keys would be SKIPPED entirely
    because the guard check used original case, but storage used lowercase.
    """
    # Simulate storage with lowercased keys
    batch_compiled = {}
    user_vocab = {"Patient": "Subject", "MRI": "Scan"}
    
    # Storage phase (uses lowercase keys)
    for wrong, right in user_vocab.items():
        cache_key = wrong.lower()  # "patient", "mri"
        pattern = re.compile(r'\b' + re.escape(wrong) + r'\b', re.IGNORECASE)
        batch_compiled[cache_key] = pattern
    
    print(f"Storage keys: {list(batch_compiled.keys())}")
    
    # Original buggy lookup (uses original case)
    # The bug was that entries would be SKIPPED, not crash
    skipped = []
    processed = []
    for wrong, right in user_vocab.items():
        if wrong not in batch_compiled:  # "Patient" not in ["patient"] - TRUE!
            skipped.append(wrong)
            continue
        processed.append(wrong)
        batch_compiled[wrong].sub(right, "test")
    
    print(f"Original code would SKIP these entries: {skipped}")
    print(f"Original code would PROCESS these entries: {processed}")
    
    # The bug is that mixed-case vocab entries would NEVER be applied
    if len(skipped) > 0:
        print(f"CONFIRMED: Bug exists - {len(skipped)} entries skipped due to case mismatch")
        return True
    else:
        print("No bug detected")
        return False


def simulate_fixed_code():
    """
    Simulate the fixed code to demonstrate it works correctly.
    
    Fixed code:
        batch_compiled[cache_key] = pattern  # cache_key = wrong.lower()
        ...
        if wrong.lower() not in batch_compiled:  # Uses lowercase!
            batch_compiled[wrong.lower()].sub(...)  # Works!
    """
    # Simulate storage with lowercased keys
    batch_compiled = {}
    user_vocab = {"Patient": "Subject", "MRI": "Scan", "xray": "X-Ray"}
    
    # Storage phase (uses lowercase keys)
    for wrong, right in user_vocab.items():
        cache_key = wrong.lower()
        pattern = re.compile(r'\b' + re.escape(wrong) + r'\b', re.IGNORECASE)
        batch_compiled[cache_key] = pattern
    
    print(f"Storage keys: {list(batch_compiled.keys())}")
    
    # Fixed lookup (uses lowercase)
    text = "The Patient needs an MRI and an xray."
    try:
        for wrong, right in user_vocab.items():
            if wrong.lower() not in batch_compiled:
                continue
            text = batch_compiled[wrong.lower()].sub(right, text)
        print(f"Fixed code result: {text}")
        
        # Verify all replacements were made
        assert "Subject" in text, "Patient should be replaced with Subject"
        assert "Scan" in text, "MRI should be replaced with Scan"
        assert "X-Ray" in text, "xray should be replaced with X-Ray"
        assert "Patient" not in text, "Patient should not be in result"
        assert "MRI" not in text, "MRI should not be in result"
        print("FIX CONFIRMED: All replacements successful!")
        return True
    except Exception as e:
        print(f"FIX FAILED: {e}")
        return False


def verify_code_changes():
    """Verify the actual code changes in inference_worker.py"""
    import os
    
    file_path = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "inference_worker.py"
    )
    
    with open(file_path, 'r') as f:
        content = f.read()
    
    lines = content.split('\n')
    
    # Check line 2391 (0-indexed: 2390)
    line_2391 = lines[2390] if len(lines) > 2390 else ""
    # Check line 2394 (0-indexed: 2393)
    line_2394 = lines[2393] if len(lines) > 2393 else ""
    
    print(f"\nVerifying code changes in {file_path}:")
    print(f"  Line 2391: {line_2391.strip()}")
    print(f"  Line 2394: {line_2394.strip()}")
    
    # Verify the fix is present
    checks = []
    
    # Line 2391 should use wrong.lower()
    if "wrong.lower() not in batch_compiled" in line_2391:
        print("  [OK] Line 2391 correctly uses wrong.lower()")
        checks.append(True)
    else:
        print("  [FAIL] Line 2391 does NOT use wrong.lower()")
        checks.append(False)
    
    # Line 2394 should use wrong.lower()
    if "batch_compiled[wrong.lower()]" in line_2394:
        print("  [OK] Line 2394 correctly uses wrong.lower()")
        checks.append(True)
    else:
        print("  [FAIL] Line 2394 does NOT use wrong.lower()")
        checks.append(False)
    
    return all(checks)


def test_all_batch_compiled_lookups():
    """Verify no other batch_compiled lookups exist that might have the same bug."""
    import os
    
    file_path = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "inference_worker.py"
    )
    
    with open(file_path, 'r') as f:
        content = f.read()
    
    lines = content.split('\n')
    
    batch_compiled_usages = []
    for i, line in enumerate(lines, 1):
        if 'batch_compiled' in line:
            batch_compiled_usages.append((i, line.strip()))
    
    print("\nAll batch_compiled usages:")
    for line_num, line_content in batch_compiled_usages:
        print(f"  Line {line_num}: {line_content}")
    
    # Check that all lookups use .lower()
    problematic_lines = []
    for line_num, line_content in batch_compiled_usages:
        # Skip initialization and storage lines
        if 'batch_compiled = {}' in line_content:
            continue
        if 'batch_compiled[' in line_content and '= pattern' in line_content:
            continue
        if 'batch_compiled[' in line_content and '_vocab_regex_cache' in line_content:
            continue
        if 'not in batch_compiled' in line_content and 'wrong.lower()' in line_content:
            continue
        if 'batch_compiled[wrong.lower()]' in line_content:
            continue
        if 'if batch_compiled:' in line_content:
            continue
        if 'len(batch_compiled)' in line_content:
            continue
        
        # Any other usage is potentially problematic
        if 'batch_compiled[' in line_content or 'not in batch_compiled' in line_content:
            problematic_lines.append((line_num, line_content))
    
    if problematic_lines:
        print("\n[!] Potentially problematic batch_compiled usages:")
        for line_num, line_content in problematic_lines:
            print(f"  Line {line_num}: {line_content}")
        return False
    else:
        print("\n[OK] All batch_compiled lookups use correct lowercase format")
        return True


if __name__ == "__main__":
    print("=" * 60)
    print("Task 1.3: batch_compiled KeyError Fix Verification")
    print("=" * 60)
    
    all_passed = True
    
    # Test 1: Demonstrate the original bug
    print("\n--- Test 1: Original Bug Demonstration ---")
    bug_confirmed = simulate_original_bug()
    all_passed = all_passed and bug_confirmed
    
    # Test 2: Demonstrate the fix works
    print("\n--- Test 2: Fixed Code Demonstration ---")
    fix_works = simulate_fixed_code()
    all_passed = all_passed and fix_works
    
    # Test 3: Verify actual code changes
    print("\n--- Test 3: Code Change Verification ---")
    code_correct = verify_code_changes()
    all_passed = all_passed and code_correct
    
    # Test 4: Check for other potential issues
    print("\n--- Test 4: All batch_compiled Lookups Check ---")
    no_other_issues = test_all_batch_compiled_lookups()
    all_passed = all_passed and no_other_issues
    
    # Summary
    print("\n" + "=" * 60)
    if all_passed:
        print("VERDICT: PASS - All tests passed!")
        print("=" * 60)
        sys.exit(0)
    else:
        print("VERDICT: FAIL - Some tests failed!")
        print("=" * 60)
        sys.exit(1)
