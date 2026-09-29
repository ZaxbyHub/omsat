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
            # The validator realpath-normalizes its result; runners hand out
            # 8.3 short TEMP paths (RUNNER~1), so normalize the expectation too.
            self.assertEqual(result, os.path.realpath(valid_path))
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
            self.assertEqual(result, os.path.realpath(base_path))
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)


class TestAppDataDirFallback(unittest.TestCase):
    """Test cases for app_data_dir fallback logic.

    Tests call _resolve_app_data_dir() directly so there are no module-level
    reload side-effects (os.makedirs, logging.basicConfig, migration) and the
    tests are platform-independent.
    """

    def test_uses_electron_path_when_valid(self):
        """Test that a valid ELECTRON_USER_DATA_PATH is used."""
        from inference_worker import _resolve_app_data_dir

        valid_dir = tempfile.mkdtemp()
        try:
            result = _resolve_app_data_dir(electron_path=valid_dir)
            self.assertEqual(result, os.path.realpath(valid_dir))
        finally:
            shutil.rmtree(valid_dir, ignore_errors=True)

    def test_fallback_to_appdata_when_electron_invalid(self):
        """Test fallback to appdata when ELECTRON_USER_DATA_PATH is invalid."""
        from inference_worker import _resolve_app_data_dir

        fake_appdata = '/fake/appdata'
        result = _resolve_app_data_dir(
            electron_path='../relative/invalid',
            appdata=fake_appdata,
        )
        expected = os.path.join(fake_appdata, 'radiology-electron')
        self.assertEqual(result, expected)

    def test_fallback_to_appdata_when_electron_not_set(self):
        """Test fallback to appdata when ELECTRON_USER_DATA_PATH is not set."""
        from inference_worker import _resolve_app_data_dir

        fake_appdata = '/fake/appdata'
        result = _resolve_app_data_dir(electron_path=None, appdata=fake_appdata)
        expected = os.path.join(fake_appdata, 'radiology-electron')
        self.assertEqual(result, expected)

    def test_fallback_to_home_config(self):
        """POSIX: with no APPDATA, resolution falls back to ~/.config/radiology-electron."""
        from inference_worker import _resolve_app_data_dir

        with patch('inference_worker.os.name', 'posix'):
            result = _resolve_app_data_dir(
                electron_path=None,
                appdata=None,
                home='/home/testuser',
            )
        expected = os.path.join('/home/testuser', '.config', 'radiology-electron')
        self.assertEqual(result, expected)

    def test_windows_fallback_prefers_localappdata_over_home(self):
        """Windows: with APPDATA unset, LOCALAPPDATA\\radiology-electron wins
        over the home-based fallback in the current chain."""
        from inference_worker import _resolve_app_data_dir

        fake_local = os.path.join(os.sep, 'fake', 'localappdata')
        real_getenv = os.getenv

        def getenv_with_fake_localappdata(name, default=None):
            if name == 'LOCALAPPDATA':
                return fake_local
            return real_getenv(name, default)

        with patch('inference_worker.os.name', 'nt'), \
             patch('inference_worker.os.getenv',
                   side_effect=getenv_with_fake_localappdata):
            result = _resolve_app_data_dir(
                electron_path=None,
                appdata=None,
                home='/home/testuser',
            )
        expected = os.path.join(fake_local, 'radiology-electron')
        self.assertEqual(result, expected)

    def test_windows_fallback_to_home_when_localappdata_unset(self):
        """Windows: with both APPDATA and LOCALAPPDATA unset, the home fallback
        is used directly (no .config segment on the Windows branch)."""
        from inference_worker import _resolve_app_data_dir

        real_getenv = os.getenv

        def getenv_without_localappdata(name, default=None):
            if name == 'LOCALAPPDATA':
                return None
            return real_getenv(name, default)

        with patch('inference_worker.os.name', 'nt'), \
             patch('inference_worker.os.getenv',
                   side_effect=getenv_without_localappdata):
            result = _resolve_app_data_dir(
                electron_path=None,
                appdata=None,
                home='/home/testuser',
            )
        expected = os.path.join('/home/testuser', 'radiology-electron')
        self.assertEqual(result, expected)


class TestSecurityBoundaries(unittest.TestCase):
    """Test security boundary conditions."""

    def test_exactly_4096_chars_is_accepted(self):
        """Test that exactly 4096 character path is accepted."""
        from inference_worker import _validate_user_data_path

        temp_dir = tempfile.mkdtemp()
        try:
            # Build a platform-native absolute path whose total length is exactly
            # 4096 chars.  temp_dir is guaranteed to exist so parent.exists() passes.
            prefix = temp_dir + os.sep
            pad = 4096 - len(prefix)
            if pad <= 0:
                self.skipTest("temp_dir path too long to construct a 4096-char test path")
            path_4096 = prefix + "a" * pad
            self.assertEqual(len(path_4096), 4096)

            result = _validate_user_data_path(path_4096)
            self.assertIsNotNone(result)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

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
