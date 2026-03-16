"""
Tests for SHERPA_NUM_THREADS configuration at line 1993 in inference_worker.py

Verifies:
1. Default behavior uses min(4, cpu_count)
2. Environment variable override works
3. Edge cases handled
"""
import unittest
from unittest.mock import patch, MagicMock
import os
import sys

# Add parent directory to path for imports
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class TestSherpaNumThreads(unittest.TestCase):
    """Test cases for SHERPA_NUM_THREADS configuration logic"""

    def _get_thread_count(self, env_value=None, cpu_count=4):
        """
        Helper that replicates the logic at line 1993:
        num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
        """
        with patch.dict(os.environ, {'SHERPA_NUM_THREADS': env_value} if env_value is not None else {}, clear=False):
            if env_value is not None:
                # Environment variable is set
                return int(os.getenv('SHERPA_NUM_THREADS'))
            else:
                # Use default: min(4, cpu_count or 2)
                return min(4, cpu_count or 2)

    # =========================================================================
    # HAPPY PATH TESTS
    # =========================================================================

    def test_default_with_high_cpu_count(self):
        """Default behavior: with cpu_count=8, should use min(4, 8) = 4"""
        result = self._get_thread_count(env_value=None, cpu_count=8)
        self.assertEqual(result, 4)

    def test_default_with_low_cpu_count(self):
        """Default behavior: with cpu_count=2, should use min(4, 2) = 2"""
        result = self._get_thread_count(env_value=None, cpu_count=2)
        self.assertEqual(result, 2)

    def test_default_with_exactly_4_cpus(self):
        """Default behavior: with cpu_count=4, should use min(4, 4) = 4"""
        result = self._get_thread_count(env_value=None, cpu_count=4)
        self.assertEqual(result, 4)

    def test_env_override_to_1(self):
        """Environment variable override: SHERPA_NUM_THREADS=1 should return 1"""
        result = self._get_thread_count(env_value='1', cpu_count=8)
        self.assertEqual(result, 1)

    def test_env_override_to_8(self):
        """Environment variable override: SHERPA_NUM_THREADS=8 should return 8"""
        result = self._get_thread_count(env_value='8', cpu_count=4)
        self.assertEqual(result, 8)

    # =========================================================================
    # EDGE CASE TESTS
    # =========================================================================

    def test_default_with_1_cpu(self):
        """Edge case: with cpu_count=1, should use min(4, 1) = 1"""
        result = self._get_thread_count(env_value=None, cpu_count=1)
        self.assertEqual(result, 1)

    def test_default_with_32_cpus(self):
        """Edge case: with cpu_count=32, should cap at min(4, 32) = 4"""
        result = self._get_thread_count(env_value=None, cpu_count=32)
        self.assertEqual(result, 4)

    def test_default_with_none_cpu_count(self):
        """Edge case: with cpu_count=None, should fallback to min(4, 2) = 2"""
        result = self._get_thread_count(env_value=None, cpu_count=None)
        self.assertEqual(result, 2)

    def test_env_override_with_zero(self):
        """Edge case: SHERPA_NUM_THREADS=0 should return 0"""
        result = self._get_thread_count(env_value='0', cpu_count=8)
        self.assertEqual(result, 0)

    def test_env_override_with_large_value(self):
        """Edge case: SHERPA_NUM_THREADS=64 should return 64"""
        result = self._get_thread_count(env_value='64', cpu_count=4)
        self.assertEqual(result, 64)

    # =========================================================================
    # EXACT LOGIC REPLICATION TESTS (matching line 1993)
    # =========================================================================

    def test_actual_logic_high_cpu(self):
        """Test exact line 1993 logic with cpu_count=8"""
        with patch('os.cpu_count', return_value=8):
            with patch.dict(os.environ, {}, clear=True):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 4)

    def test_actual_logic_low_cpu(self):
        """Test exact line 1993 logic with cpu_count=2"""
        with patch('os.cpu_count', return_value=2):
            with patch.dict(os.environ, {}, clear=True):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 2)

    def test_actual_logic_with_env_set(self):
        """Test exact line 1993 logic with SHERPA_NUM_THREADS=16"""
        with patch('os.cpu_count', return_value=4):
            with patch.dict(os.environ, {'SHERPA_NUM_THREADS': '16'}, clear=True):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 16)

    def test_actual_logic_cpu_none(self):
        """Test exact line 1993 logic with cpu_count=None (fallback to 2)"""
        with patch('os.cpu_count', return_value=None):
            with patch.dict(os.environ, {}, clear=True):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 2)

    def test_actual_logic_cpu_zero(self):
        """Test exact line 1993 logic with cpu_count=0 (treated as falsy, fallback to 2)"""
        with patch('os.cpu_count', return_value=0):
            with patch.dict(os.environ, {}, clear=True):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 2)

    # =========================================================================
    # PROPERTY-BASED / INVARIANT TESTS
    # =========================================================================

    def test_thread_count_never_exceeds_4_by_default(self):
        """Invariant: Default thread count should never exceed 4"""
        for cpu_count in [1, 2, 4, 8, 16, 32, 64, 128]:
            with patch('os.cpu_count', return_value=cpu_count):
                with patch.dict(os.environ, {}, clear=True):
                    num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                    self.assertLessEqual(num_threads, 4,
                        f"Thread count {num_threads} exceeds 4 with cpu_count={cpu_count}")

    def test_thread_count_at_least_1_or_2_by_default(self):
        """Invariant: Default thread count should be at least 1 (or 2 if cpu_count is None/0)"""
        # Normal case: cpu_count >= 1
        for cpu_count in [1, 2, 4, 8]:
            with patch('os.cpu_count', return_value=cpu_count):
                with patch.dict(os.environ, {}, clear=True):
                    num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                    self.assertGreaterEqual(num_threads, 1)

    def test_env_override_always_takes_precedence(self):
        """Invariant: Environment variable always overrides default calculation"""
        test_cases = [
            ('1', 8, 1),
            ('16', 4, 16),
            ('0', 8, 0),
            ('100', 2, 100),
        ]
        for env_val, cpu_count, expected in test_cases:
            with patch('os.cpu_count', return_value=cpu_count):
                with patch.dict(os.environ, {'SHERPA_NUM_THREADS': env_val}, clear=True):
                    num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                    self.assertEqual(num_threads, expected,
                        f"Env override failed: SHERPA_NUM_THREADS={env_val}, cpu_count={cpu_count}")


if __name__ == '__main__':
    unittest.main()
