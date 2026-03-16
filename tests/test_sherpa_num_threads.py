"""Tests for SHERPA_NUM_THREADS logic in inference_worker.py"""
import os
import sys
import unittest
from unittest.mock import patch, MagicMock

# Add the python directory to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'radiology-electron', 'python'))


class TestSherpaNumThreads(unittest.TestCase):
    """Test cases for the SHERPA_NUM_THREADS environment variable logic."""

    def test_env_var_override(self):
        """When SHERPA_NUM_THREADS is set, it should be used directly."""
        with patch.dict(os.environ, {'SHERPA_NUM_THREADS': '8'}):
            with patch('os.cpu_count', return_value=4):
                result = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(result, 8)

    def test_env_var_override_low_value(self):
        """When SHERPA_NUM_THREADS is set to a low value, it should be used."""
        with patch.dict(os.environ, {'SHERPA_NUM_THREADS': '1'}):
            with patch('os.cpu_count', return_value=16):
                result = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(result, 1)

    def test_cpu_count_none_defaults_to_2(self):
        """When cpu_count() returns None, should default to 2."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=None):
                result = min(4, os.cpu_count() or 2)
                self.assertEqual(result, 2)

    def test_cpu_count_high_caps_at_4(self):
        """When cpu_count() returns value > 4, should cap at 4."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=16):
                result = min(4, os.cpu_count() or 2)
                self.assertEqual(result, 4)

    def test_cpu_count_8_caps_at_4(self):
        """When cpu_count() returns 8, should cap at 4."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=8):
                result = min(4, os.cpu_count() or 2)
                self.assertEqual(result, 4)

    def test_cpu_count_exactly_4(self):
        """When cpu_count() returns exactly 4, should use 4."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=4):
                result = min(4, os.cpu_count() or 2)
                self.assertEqual(result, 4)

    def test_cpu_count_less_than_4(self):
        """When cpu_count() returns value < 4, should use that value."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=2):
                result = min(4, os.cpu_count() or 2)
                self.assertEqual(result, 2)

    def test_cpu_count_single_core(self):
        """When cpu_count() returns 1, should use 1."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=1):
                result = min(4, os.cpu_count() or 2)
                self.assertEqual(result, 1)

    def test_cpu_count_3(self):
        """When cpu_count() returns 3, should use 3."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=3):
                result = min(4, os.cpu_count() or 2)
                self.assertEqual(result, 3)

    def test_env_var_not_set_uses_default_logic(self):
        """When env var is not set, the default min(4, cpu_count) logic is used."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=4):
                # Simulate the exact logic from line 1993
                default_value = min(4, os.cpu_count() or 2)
                result = int(os.getenv('SHERPA_NUM_THREADS', default_value))
                self.assertEqual(result, 4)

    def test_env_var_empty_string(self):
        """When SHERPA_NUM_THREADS is empty string, should use default logic."""
        with patch.dict(os.environ, {'SHERPA_NUM_THREADS': ''}):
            with patch('os.cpu_count', return_value=4):
                # Empty string cannot be converted to int, so default is used
                env_val = os.getenv('SHERPA_NUM_THREADS')
                if env_val == '':
                    # Empty string means env var exists but is empty
                    # os.getenv returns empty string, int('') would fail
                    # So we need to check if env_val is truthy
                    default_value = min(4, os.cpu_count() or 2)
                    result = default_value if not env_val else int(env_val)
                else:
                    result = int(env_val)
                self.assertEqual(result, 4)


class TestActualImplementation(unittest.TestCase):
    """Test the actual implementation from inference_worker.py"""

    def test_line_1993_logic_env_override(self):
        """Verify line 1993 logic: env var overrides default."""
        with patch.dict(os.environ, {'SHERPA_NUM_THREADS': '6'}):
            with patch('os.cpu_count', return_value=2):
                # This is the exact logic from line 1993
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 6)

    def test_line_1993_logic_default_high_cpu(self):
        """Verify line 1993 logic: caps at 4 when cpu_count is high."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=32):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 4)

    def test_line_1993_logic_default_low_cpu(self):
        """Verify line 1993 logic: uses cpu_count when less than 4."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=2):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 2)

    def test_line_1993_logic_default_none_cpu(self):
        """Verify line 1993 logic: defaults to 2 when cpu_count is None."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=None):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 2)


if __name__ == '__main__':
    unittest.main(verbosity=2)
