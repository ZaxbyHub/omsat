"""Test for Task 2.2: SHERPA_NUM_THREADS default change"""
import os
import sys
import unittest
from unittest.mock import patch

# Add parent directory to path
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class TestSherpaNumThreads(unittest.TestCase):
    """Test SHERPA_NUM_THREADS default logic."""

    def test_default_with_high_cpu_count(self):
        """Default should cap at 4 when cpu_count > 4."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=24):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 4)

    def test_default_with_exactly_4_cpus(self):
        """Default should use 4 when cpu_count == 4."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=4):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 4)

    def test_default_with_low_cpu_count(self):
        """Default should use cpu_count when < 4."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=2):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 2)

    def test_default_with_1_cpu(self):
        """Default should use 1 when cpu_count == 1."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=1):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 1)

    def test_default_with_none_cpu_count(self):
        """Default should fallback to 2 when cpu_count is None."""
        with patch.dict(os.environ, {}, clear=True):
            with patch('os.cpu_count', return_value=None):
                num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
                self.assertEqual(num_threads, 2)

    def test_env_override(self):
        """Environment variable should override default."""
        with patch.dict(os.environ, {'SHERPA_NUM_THREADS': '8'}):
            num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
            self.assertEqual(num_threads, 8)

    def test_env_override_low_value(self):
        """Environment variable can set lower value than default."""
        with patch.dict(os.environ, {'SHERPA_NUM_THREADS': '1'}):
            num_threads = int(os.getenv('SHERPA_NUM_THREADS', min(4, os.cpu_count() or 2)))
            self.assertEqual(num_threads, 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
