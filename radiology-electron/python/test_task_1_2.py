#!/usr/bin/env python3
"""
Test file for Task 1.2: ELECTRON_USER_DATA_PATH validation and fallback logic
Tests the adversarial fix that validates the environment variable before use.
"""

import os
import sys
import unittest
import tempfile
import shutil
from pathlib import Path
from unittest.mock import patch, MagicMock

# Add parent directory to path to import the module
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class TestUserDataPathValidation(unittest.TestCase):
    """Test cases for ELECTRON_USER_DATA_PATH validation and fallback logic."""

    def test_validate_user_data_path_with_valid_absolute_path(self):
        """Test that valid absolute paths are accepted."""
        # Import the validation function
        from inference_worker import _validate_user_data_path
        import platform
        
        # Create a real temp directory to use as parent (validation requires parent.exists())
        temp_dir = tempfile.mkdtemp()
        try:
            # Create the full path including the subdirectory
            valid_path = os.path.join(temp_dir, "radiology-electron")
            os.makedirs(valid_path, exist_ok=True)
            result = _validate_user_data_path(valid_path)
            self.assertEqual(result, valid_path)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_validate_user_data_path_rejects_none(self):
        """Test that None input returns None."""
        from inference_worker import _validate_user_data_path
        
        result = _validate_user_data_path(None)
        self.assertIsNone(result)

    def test_validate_user_data_path_rejects_empty_string(self):
        """Test that empty string returns None."""
        from inference_worker import _validate_user_data_path
        
        result = _validate_user_data_path("")
        self.assertIsNone(result)
        
        # Also test whitespace-only
        result = _validate_user_data_path("   ")
        self.assertIsNone(result)

    def test_validate_user_data_path_rejects_non_string(self):
        """Test that non-string inputs return None."""
        from inference_worker import _validate_user_data_path
        
        result = _validate_user_data_path(123)
        self.assertIsNone(result)
        
        result = _validate_user_data_path(["path"])
        self.assertIsNone(result)

    def test_validate_user_data_path_rejects_path_traversal(self):
        """Test that paths with '..' are rejected."""
        from inference_worker import _validate_user_data_path
        
        malicious_path = r"C:\Users\Test\..\..\Windows\System32"
        result = _validate_user_data_path(malicious_path)
        self.assertIsNone(result)

    def test_validate_user_data_path_rejects_excessive_backslashes(self):
        """Test that paths with excessive backslashes are rejected."""
        from inference_worker import _validate_user_data_path
        
        # Path with >100 backslashes
        malicious_path = "C:\\" + "\\\\" * 101 + "test"
        result = _validate_user_data_path(malicious_path)
        self.assertIsNone(result)

    def test_validate_user_data_path_rejects_excessive_slashes(self):
        """Test that paths with excessive forward slashes are rejected."""
        from inference_worker import _validate_user_data_path
        
        # Path with >100 forward slashes
        malicious_path = "/" + "/path" * 101
        result = _validate_user_data_path(malicious_path)
        self.assertIsNone(result)

    def test_validate_user_data_path_rejects_null_bytes(self):
        """Test that paths with null bytes are rejected."""
        from inference_worker import _validate_user_data_path
        
        malicious_path = "C:\\Users\\Test\x00\\malicious"
        result = _validate_user_data_path(malicious_path)
        self.assertIsNone(result)

    def test_validate_user_data_path_rejects_relative_paths(self):
        """Test that relative paths are rejected."""
        from inference_worker import _validate_user_data_path
        
        relative_path = "relative\\path\\to\\data"
        result = _validate_user_data_path(relative_path)
        self.assertIsNone(result)
        
        relative_unix = "relative/path/to/data"
        result = _validate_user_data_path(relative_unix)
        self.assertIsNone(result)

    def test_validate_user_data_path_rejects_dangerous_characters(self):
        """Test that paths with dangerous characters are rejected."""
        from inference_worker import _validate_user_data_path
        
        # Test various dangerous characters
        dangerous_chars = ['<', '>', '|', '*', '?']
        for char in dangerous_chars:
            malicious_path = f"C:\\Users\\Test{char}\\data"
            result = _validate_user_data_path(malicious_path)
            self.assertIsNone(result, f"Path with '{char}' should be rejected")

    def test_validate_user_data_path_rejects_excessive_length(self):
        """Test that paths longer than 4096 chars are rejected."""
        from inference_worker import _validate_user_data_path
        
        long_path = "C:\\" + "a" * 4096
        result = _validate_user_data_path(long_path)
        self.assertIsNone(result)

    def test_validate_user_data_path_strips_whitespace(self):
        """Test that whitespace is stripped from valid paths."""
        from inference_worker import _validate_user_data_path
        
        # Create a real temp directory to use as parent (validation requires parent.exists())
        temp_dir = tempfile.mkdtemp()
        try:
            # Create the full path including subdirectory so parent exists
            base_path = os.path.join(temp_dir, "AppData")
            os.makedirs(base_path, exist_ok=True)
            path_with_whitespace = f"  {base_path}  "
            result = _validate_user_data_path(path_with_whitespace)
            self.assertEqual(result, base_path)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)


class TestAppDataDirFallback(unittest.TestCase):
    """Test cases for app_data_dir fallback logic."""

    @patch.dict(os.environ, {'ELECTRON_USER_DATA_PATH': r'C:\Valid\Electron\Path'}, clear=True)
    @patch('inference_worker._validate_user_data_path')
    def test_uses_electron_path_when_valid(self, mock_validate):
        """Test that valid ELECTRON_USER_DATA_PATH is used."""
        mock_validate.return_value = r'C:\Valid\Electron\Path'
        
        # Reload to trigger the module-level code
        import importlib
        import inference_worker
        importlib.reload(inference_worker)
        
        self.assertEqual(inference_worker.app_data_dir, r'C:\Valid\Electron\Path')

    @patch.dict(os.environ, {'ELECTRON_USER_DATA_PATH': r'..\Invalid\Path', 'APPDATA': r'C:\Users\Test\AppData\Roaming'}, clear=True)
    def test_fallback_to_appdata_when_electron_invalid(self):
        """Test fallback to APPDATA when ELECTRON_USER_DATA_PATH is invalid."""
        # Reload to trigger the module-level code
        import importlib
        import inference_worker
        importlib.reload(inference_worker)
        
        expected = os.path.join(r'C:\Users\Test\AppData\Roaming', 'radiology-electron')
        self.assertEqual(inference_worker.app_data_dir, expected)

    @patch.dict(os.environ, {'APPDATA': r'C:\Users\Test\AppData\Roaming'}, clear=True)
    def test_fallback_to_appdata_when_electron_not_set(self):
        """Test fallback to APPDATA when ELECTRON_USER_DATA_PATH is not set."""
        # Reload to trigger the module-level code
        import importlib
        import inference_worker
        importlib.reload(inference_worker)
        
        expected = os.path.join(r'C:\Users\Test\AppData\Roaming', 'radiology-electron')
        self.assertEqual(inference_worker.app_data_dir, expected)

    @patch.dict(os.environ, {}, clear=True)
    @patch('os.path.expanduser')
    def test_fallback_to_home_config(self, mock_expanduser):
        """Test fallback to ~/.config when APPDATA is not set."""
        mock_expanduser.return_value = '/home/testuser'
        
        # Reload to trigger the module-level code
        import importlib
        import inference_worker
        importlib.reload(inference_worker)
        
        expected = os.path.join('/home/testuser', '.config', 'radiology-electron')
        self.assertEqual(inference_worker.app_data_dir, expected)


class TestSecurityBoundaries(unittest.TestCase):
    """Test security boundary conditions."""

    def test_exactly_4096_chars_is_accepted(self):
        """Test that exactly 4096 character path is accepted."""
        from inference_worker import _validate_user_data_path
        
        # Create a path that is exactly 4096 characters
        base = "C:\\" + "a" * 4090  # "C:\\" is 3 chars, so 4090 + 3 = 4093... adjust
        # Actually let's calculate: we need total length of 4096
        base = "C:\\" + "a" * (4096 - 3)  # 3 for "C:\\"
        self.assertEqual(len(base), 4096)
        
        result = _validate_user_data_path(base)
        self.assertIsNotNone(result)

    def test_4097_chars_is_rejected(self):
        """Test that 4097 character path is rejected."""
        from inference_worker import _validate_user_data_path
        
        base = "C:\\" + "a" * (4097 - 3)
        self.assertEqual(len(base), 4097)
        
        result = _validate_user_data_path(base)
        self.assertIsNone(result)

    def test_exactly_100_slashes_accepted(self):
        """Test that exactly 100 slashes is accepted."""
        from inference_worker import _validate_user_data_path
        import platform
        
        # Create a real temp directory to use as parent (validation requires parent.exists())
        temp_dir = tempfile.mkdtemp()
        try:
            # Build a path with exactly 100 path components (100 slashes in the full path)
            # Start with temp_dir and add 99 more components (temp_dir already has slashes)
            # We need the final path to have exactly 100 slashes total
            # temp_dir typically has 2-3 slashes (e.g., /tmp/tmpabc123 or C:\Users\...)
            base_slashes = temp_dir.count('/') + temp_dir.count('\\')
            remaining_slashes = 100 - base_slashes
            
            # Build path with remaining slashes
            extra_parts = [f"part{i}" for i in range(remaining_slashes)]
            path = os.path.join(temp_dir, *extra_parts)
            
            # Count total slashes
            total_slashes = path.count('/') + path.count('\\')
            self.assertEqual(total_slashes, 100, f"Expected 100 slashes, got {total_slashes}")
            
            # Create the parent directory structure so parent.exists() returns True
            parent_dir = os.path.dirname(path)
            os.makedirs(parent_dir, exist_ok=True)
            
            result = _validate_user_data_path(path)
            self.assertIsNotNone(result)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_101_slashes_rejected(self):
        """Test that 101 slashes is rejected."""
        from inference_worker import _validate_user_data_path
        
        path = "/" + "/a" * 100  # 1 + 100 = 101 slashes
        self.assertEqual(path.count('/'), 101)
        
        result = _validate_user_data_path(path)
        self.assertIsNone(result)


if __name__ == '__main__':
    # Run with verbose output
    unittest.main(verbosity=2)
