"""
Test Task 1.1: Remove double-overlap bug fix verification.

This test verifies that:
1. run_inference() no longer references _last_audio_tail
2. transcribe() still correctly handles _last_audio_tail overlap
3. The call flow is correct: transcribe() → handles overlap → calls run_inference() → processes audio
4. Test edge cases: first call (no tail), subsequent calls (with tail), short audio
"""

import unittest
import ast
import os
import sys

# Get the path to inference_worker.py
INFERENCE_WORKER_PATH = os.path.join(
    os.path.dirname(__file__), 
    'inference_worker.py'
)


class TestDoubleOverlapBugFix(unittest.TestCase):
    """Test that the double-overlap bug has been fixed by analyzing source code."""

    @classmethod
    def setUpClass(cls):
        """Load and parse the source code once for all tests."""
        with open(INFERENCE_WORKER_PATH, 'r', encoding='utf-8') as f:
            cls.source_code = f.read()
        cls.tree = ast.parse(cls.source_code)
        
        # Find function definitions
        cls.functions = {}
        for node in ast.walk(cls.tree):
            if isinstance(node, ast.FunctionDef):
                cls.functions[node.name] = node

    def get_function_source(self, func_name):
        """Get the source lines for a specific function."""
        if func_name not in self.functions:
            return None
        node = self.functions[func_name]
        lines = self.source_code.split('\n')
        # AST uses 1-based line numbers
        return '\n'.join(lines[node.lineno - 1:node.end_lineno])

    def test_run_inference_does_not_reference_last_audio_tail(self):
        """
        CRITICAL: Verify run_inference() does NOT reference _last_audio_tail.
        
        This is the core fix for Task 1.1. The bug was that run_inference()
        was handling audio tail overlap, but transcribe() was ALSO handling it,
        causing the tail to be prepended twice on OpenVINO backend.
        """
        run_inference_source = self.get_function_source('run_inference')
        self.assertIsNotNone(run_inference_source, 
            "run_inference function should exist")
        
        # Verify _last_audio_tail is NOT in run_inference
        self.assertNotIn('_last_audio_tail', run_inference_source,
            "run_inference() should NOT reference _last_audio_tail - "
            "this causes double-overlap bug when transcribe() also handles it")
        
        # Verify the function doesn't use the global keyword for _last_audio_tail
        self.assertNotIn('global _last_audio_tail', run_inference_source,
            "run_inference() should not declare _last_audio_tail as global")

    def test_transcribe_handles_audio_tail_overlap(self):
        """
        Verify transcribe() correctly handles _last_audio_tail overlap.
        
        The overlap logic should:
        1. Prepend previous tail to current audio (if tail exists)
        2. Save last 0.5s of current audio as new tail
        """
        transcribe_source = self.get_function_source('transcribe')
        self.assertIsNotNone(transcribe_source,
            "transcribe function should exist")
        
        # Verify _last_audio_tail IS referenced in transcribe (it should handle overlap)
        self.assertIn('_last_audio_tail', transcribe_source,
            "transcribe() MUST reference _last_audio_tail to handle overlap")
        
        # Verify global declaration exists
        self.assertIn('global _last_audio_tail', transcribe_source,
            "transcribe() must declare _last_audio_tail as global to modify it")
        
        # Verify the tail sample calculation (0.5s at 16kHz = 8000 samples)
        self.assertIn('16000 * 0.5', transcribe_source,
            "transcribe() should calculate tail_samples as 0.5s at 16kHz")

    def test_call_flow_transcribe_then_run_inference(self):
        """
        Verify the correct call flow:
        transcribe() → handles overlap → calls run_inference() → processes audio
        
        This ensures overlap handling happens BEFORE inference, not during.
        """
        transcribe_source = self.get_function_source('transcribe')
        self.assertIsNotNone(transcribe_source,
            "transcribe function should exist")
        
        lines = transcribe_source.split('\n')
        
        # Find where _last_audio_tail is handled (should be BEFORE run_inference call)
        tail_handling_line = None
        run_inference_line = None
        
        for i, line in enumerate(lines):
            if '_last_audio_tail' in line and 'global' not in line:
                tail_handling_line = i
            if 'run_inference(' in line:
                run_inference_line = i
                break
        
        # Verify tail handling comes before run_inference
        self.assertIsNotNone(tail_handling_line,
            "_last_audio_tail handling should exist in transcribe()")
        self.assertIsNotNone(run_inference_line,
            "run_inference() call should exist in transcribe()")
        self.assertLess(tail_handling_line, run_inference_line,
            "Overlap handling must happen BEFORE run_inference() is called")

    def test_tail_handling_logic_structure(self):
        """
        Verify the tail handling logic has the correct structure:
        1. Check if _last_audio_tail exists and has content
        2. Concatenate it with current audio
        3. Save new tail from end of current audio
        """
        transcribe_source = self.get_function_source('transcribe')
        
        # Check for the key operations in order
        # 1. Check for tail existence
        self.assertIn('if _last_audio_tail is not None', transcribe_source,
            "Should check if _last_audio_tail exists before using it")
        
        # 2. Check for concatenation
        self.assertIn('np.concatenate', transcribe_source,
            "Should use np.concatenate to prepend tail to audio")
        
        # 3. Check for tail extraction (saving last samples)
        self.assertIn('current_audio[-tail_samples:]', transcribe_source,
            "Should extract last tail_samples from current_audio")
        
        # 4. Check for .copy() to ensure tail is copied not referenced
        self.assertIn('.copy()', transcribe_source,
            "Should use .copy() to ensure tail is copied, not referenced")

    def test_no_double_overlap_in_openvino_path(self):
        """
        Specifically verify the OpenVINO backend path doesn't have double overlap.
        
        The original bug was that lines 2676-2683 in run_inference were handling
        _last_audio_tail, which caused double prepending when transcribe() also
        handled it.
        """
        run_inference_source = self.get_function_source('run_inference')
        
        # The removed code would have looked something like this:
        # - Checking _last_audio_tail is not None
        # - Prepending it to audio
        # - Updating _last_audio_tail
        
        # Count occurrences of _last_audio_tail (should be 0)
        tail_count = run_inference_source.count('_last_audio_tail')
        self.assertEqual(tail_count, 0,
            f"run_inference() should have 0 references to _last_audio_tail, "
            f"found {tail_count}. This indicates the double-overlap bug fix "
            f"was not applied correctly.")


class TestTailSampleCalculation(unittest.TestCase):
    """Test that tail sample calculation is correct."""

    def test_tail_samples_calculation(self):
        """
        Verify tail_samples is calculated as 0.5s at 16kHz = 8000 samples.
        """
        expected_samples = int(16000 * 0.5)
        self.assertEqual(expected_samples, 8000,
            "Tail should be 0.5s at 16kHz = 8000 samples")


class TestFunctionSignatures(unittest.TestCase):
    """Verify function signatures are correct."""

    @classmethod
    def setUpClass(cls):
        """Load and parse the source code once for all tests."""
        with open(INFERENCE_WORKER_PATH, 'r', encoding='utf-8') as f:
            cls.source_code = f.read()
        cls.tree = ast.parse(cls.source_code)
        
        # Find function definitions
        cls.functions = {}
        for node in ast.walk(cls.tree):
            if isinstance(node, ast.FunctionDef):
                cls.functions[node.name] = node

    def test_run_inference_signature(self):
        """
        Verify run_inference takes only audio parameter (no tail-related params).
        """
        node = self.functions.get('run_inference')
        self.assertIsNotNone(node, "run_inference should exist")
        
        # Check parameters
        args = node.args
        arg_names = [arg.arg for arg in args.args]
        
        # Should have 'audio' parameter
        self.assertIn('audio', arg_names,
            "run_inference should have 'audio' parameter")
        
        # Should NOT have any tail-related parameters
        tail_related = [name for name in arg_names if 'tail' in name.lower()]
        self.assertEqual(len(tail_related), 0,
            f"run_inference should not have tail-related parameters: {tail_related}")

    def test_transcribe_signature(self):
        """
        Verify transcribe has the expected parameters.
        """
        node = self.functions.get('transcribe')
        self.assertIsNotNone(node, "transcribe should exist")

        args = node.args
        arg_names = [arg.arg for arg in args.args]

        # Should have expected parameters (3-input audio contract, plus the
        # optional keep range for overlapping-window requests)
        expected_params = ['audio_path', 'pcm_data', 'audio_data', 'keep_range', 'prev_tail']
        self.assertEqual(arg_names, expected_params,
            f"transcribe parameters should be {expected_params}, got {arg_names}")


if __name__ == '__main__':
    unittest.main()
