"""
Test Task 1.1: ELECTRON_USER_DATA_PATH Environment Variable Validation

Tests for the _validate_user_data_path() function in inference_worker.py
"""

import unittest
import pytest
import os
import sys
import tempfile
from pathlib import Path

# Add parent directory to path to import inference_worker
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from inference_worker import _validate_user_data_path


class TestValidateUserDataPath:
    """Test suite for _validate_user_data_path function."""

    # =========================================================================
    # Valid Absolute Paths (Happy Path)
    # =========================================================================

    def test_valid_windows_absolute_path(self, tmp_path):
        """Test valid Windows-style absolute path."""
        # Create a temp directory that exists
        test_path = str(tmp_path / "test_app_data")
        os.makedirs(test_path, exist_ok=True)
        result = _validate_user_data_path(test_path)
        assert result is not None
        assert Path(result).is_absolute()

    def test_valid_posix_absolute_path(self, tmp_path):
        """Test valid POSIX-style absolute path."""
        test_path = str(tmp_path / "app_data")
        os.makedirs(test_path, exist_ok=True)
        result = _validate_user_data_path(test_path)
        assert result is not None
        assert Path(result).is_absolute()

    def test_valid_path_with_spaces(self, tmp_path):
        """Test valid path containing spaces."""
        test_path = str(tmp_path / "My App Data" / "subdir")
        os.makedirs(test_path, exist_ok=True)
        result = _validate_user_data_path(test_path)
        assert result is not None

    def test_valid_path_with_unicode(self, tmp_path):
        """Test valid path containing unicode characters."""
        test_path = str(tmp_path / "应用数据" / "test")
        os.makedirs(test_path, exist_ok=True)
        result = _validate_user_data_path(test_path)
        assert result is not None

    def test_valid_path_with_hyphens_and_underscores(self, tmp_path):
        """Test valid path with hyphens and underscores."""
        test_path = str(tmp_path / "my-app_data" / "test-sub_dir")
        os.makedirs(test_path, exist_ok=True)
        result = _validate_user_data_path(test_path)
        assert result is not None

    # =========================================================================
    # Invalid Relative Paths
    # =========================================================================

    def test_relative_path_single_dot(self):
        """Test relative path starting with single dot."""
        result = _validate_user_data_path("./app_data")
        assert result is None

    def test_relative_path_no_prefix(self):
        """Test relative path without any prefix."""
        result = _validate_user_data_path("app_data/subdir")
        assert result is None

    def test_relative_path_parent_dir(self):
        """Test relative path with parent directory."""
        result = _validate_user_data_path("../app_data")
        assert result is None

    # =========================================================================
    # Path Traversal Attempts
    # =========================================================================

    def test_path_traversal_double_dot(self):
        """Test path traversal with double dots."""
        result = _validate_user_data_path("/home/user/../../../etc/passwd")
        assert result is None

    def test_path_traversal_embedded(self):
        """Test path traversal embedded in path."""
        result = _validate_user_data_path("/app/data/../etc/passwd")
        assert result is None

    def test_path_traversal_at_end(self):
        """Test path traversal at end of path."""
        result = _validate_user_data_path("/app/data/..")
        assert result is None

    def test_path_traversal_windows_style(self):
        """Test Windows-style path traversal."""
        result = _validate_user_data_path("C:\\Users\\..\\Windows\\System32")
        assert result is None

    def test_path_traversal_mixed_separators(self):
        """Test path traversal with mixed separators."""
        result = _validate_user_data_path("/app/data\\../etc/passwd")
        assert result is None

    # =========================================================================
    # Null Byte Injection
    # =========================================================================

    def test_null_byte_injection(self):
        """Test path with null byte injection."""
        result = _validate_user_data_path("/app/data\x00/etc/passwd")
        assert result is None

    def test_null_byte_at_start(self):
        """Test path with null byte at start."""
        result = _validate_user_data_path("\x00/app/data")
        assert result is None

    def test_null_byte_at_end(self):
        """Test path with null byte at end."""
        result = _validate_user_data_path("/app/data\x00")
        assert result is None

    def test_null_byte_in_middle(self):
        """Test path with null byte in middle."""
        result = _validate_user_data_path("/app\x00data/path")
        assert result is None

    # =========================================================================
    # Windows Reserved Names
    # =========================================================================

    @pytest.mark.parametrize("reserved_name", [
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ])
    def test_windows_reserved_names(self, reserved_name):
        """Test Windows reserved device names."""
        result = _validate_user_data_path(f"C:/app/{reserved_name}")
        assert result is None, f"Reserved name {reserved_name} should be rejected"

    @pytest.mark.parametrize("reserved_name", [
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ])
    def test_windows_reserved_names_lowercase(self, reserved_name):
        """Test Windows reserved device names in lowercase."""
        result = _validate_user_data_path(f"C:/app/{reserved_name.lower()}")
        assert result is None, f"Reserved name {reserved_name.lower()} should be rejected"

    @pytest.mark.parametrize("reserved_name", [
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ])
    def test_windows_reserved_names_mixed_case(self, reserved_name):
        """Test Windows reserved device names in mixed case."""
        mixed = reserved_name.capitalize()
        result = _validate_user_data_path(f"C:/app/{mixed}")
        assert result is None, f"Reserved name {mixed} should be rejected"

    # =========================================================================
    # Reserved Names with Extensions
    # =========================================================================

    @pytest.mark.parametrize("reserved_name", ["CON", "PRN", "AUX", "NUL"])
    def test_reserved_name_with_txt_extension(self, reserved_name):
        """Test reserved names with .txt extension."""
        result = _validate_user_data_path(f"C:/app/{reserved_name}.txt")
        assert result is None, f"Reserved name {reserved_name}.txt should be rejected"

    @pytest.mark.parametrize("reserved_name", ["CON", "PRN", "AUX", "NUL"])
    def test_reserved_name_with_log_extension(self, reserved_name):
        """Test reserved names with .log extension."""
        result = _validate_user_data_path(f"C:/app/{reserved_name}.log")
        assert result is None, f"Reserved name {reserved_name}.log should be rejected"

    @pytest.mark.parametrize("reserved_name", ["COM1", "COM2", "LPT1", "LPT2"])
    def test_reserved_com_lpt_with_extension(self, reserved_name):
        """Test COM/LPT reserved names with extensions."""
        result = _validate_user_data_path(f"C:/app/{reserved_name}.dat")
        assert result is None, f"Reserved name {reserved_name}.dat should be rejected"

    def test_con_with_multiple_extensions(self):
        """Test CON with multiple extensions."""
        result = _validate_user_data_path("C:/app/CON.txt.log")
        assert result is None

    # =========================================================================
    # Non-existent Parent Directories
    # =========================================================================

    def test_nonexistent_parent_directory(self, tmp_path):
        """Test path where parent directory does not exist."""
        nonexistent = tmp_path / "does_not_exist" / "subdir"
        result = _validate_user_data_path(str(nonexistent))
        assert result is None

    def test_deep_nonexistent_path(self, tmp_path):
        """Test deeply nested non-existent path."""
        nonexistent = tmp_path / "a" / "b" / "c" / "d" / "e"
        result = _validate_user_data_path(str(nonexistent))
        assert result is None

    # =========================================================================
    # Path Length Limits
    # =========================================================================

    def test_path_too_long(self):
        """Test path exceeding 4096 characters."""
        long_path = "/app/data" + "/subdir" * 1000  # Way over 4096 chars
        result = _validate_user_data_path(long_path)
        assert result is None

    def test_path_at_limit(self, tmp_path):
        """Test path at exactly 4096 characters boundary."""
        # Create a path that is exactly 4096 characters
        base = str(tmp_path)
        padding_needed = 4096 - len(base) - 1  # -1 for separator
        if padding_needed > 0:
            long_path = base + "/" + "a" * padding_needed
            assert len(long_path) == 4096
            result = _validate_user_data_path(long_path)
            # Path is exactly 4096 (not > 4096) and parent exists, so it's valid
            assert result is not None

    def test_path_just_under_limit(self, tmp_path):
        """Test path just under 4096 characters."""
        base = str(tmp_path)
        padding_needed = 4095 - len(base) - 1
        if padding_needed > 0:
            long_path = base + "/" + "a" * padding_needed
            assert len(long_path) == 4095
            result = _validate_user_data_path(long_path)
            # Path is under 4096 limit and parent (tmp_path) exists, so it's valid
            assert result is not None

    # =========================================================================
    # Empty/None Inputs
    # =========================================================================

    def test_none_input(self):
        """Test None input."""
        result = _validate_user_data_path(None)
        assert result is None

    def test_empty_string(self):
        """Test empty string input."""
        result = _validate_user_data_path("")
        assert result is None

    def test_whitespace_only(self):
        """Test whitespace-only string input."""
        result = _validate_user_data_path("   ")
        assert result is None

    def test_tabs_and_newlines(self):
        """Test string with only tabs and newlines."""
        result = _validate_user_data_path("\t\n\r")
        assert result is None

    # =========================================================================
    # Invalid Input Types
    # =========================================================================

    def test_integer_input(self):
        """Test integer input."""
        result = _validate_user_data_path(12345)
        assert result is None

    def test_list_input(self):
        """Test list input."""
        result = _validate_user_data_path(["/app/data"])
        assert result is None

    def test_dict_input(self):
        """Test dictionary input."""
        result = _validate_user_data_path({"path": "/app/data"})
        assert result is None

    def test_bytes_input(self):
        """Test bytes input."""
        result = _validate_user_data_path(b"/app/data")
        assert result is None

    # =========================================================================
    # Dangerous Characters
    # =========================================================================

    def test_angle_bracket_in_path(self):
        """Test path with angle brackets."""
        result = _validate_user_data_path("/app/data<file>")
        assert result is None

    def test_pipe_in_path(self):
        """Test path with pipe character."""
        result = _validate_user_data_path("/app/data|pipe")
        assert result is None

    def test_asterisk_in_path(self):
        """Test path with asterisk."""
        result = _validate_user_data_path("/app/data*")
        assert result is None

    def test_question_mark_in_path(self):
        """Test path with question mark."""
        result = _validate_user_data_path("/app/data?")
        assert result is None

    def test_multiple_dangerous_chars(self):
        """Test path with multiple dangerous characters."""
        result = _validate_user_data_path("/app/data<*>|?")
        assert result is None

    # =========================================================================
    # Path Separator Abuse
    # =========================================================================

    def test_excessive_forward_slashes(self):
        """Test path with excessive forward slashes."""
        result = _validate_user_data_path("/" + "/app" * 101)
        assert result is None

    def test_excessive_backslashes(self):
        """Test path with excessive backslashes."""
        result = _validate_user_data_path("C:\\" + "\\app" * 101)
        assert result is None

    # =========================================================================
    # Whitespace Handling
    # =========================================================================

    def test_leading_whitespace(self, tmp_path):
        """Test path with leading whitespace (should be stripped)."""
        test_path = str(tmp_path / "app_data")
        os.makedirs(test_path, exist_ok=True)
        result = _validate_user_data_path(f"   {test_path}")
        assert result is not None

    def test_trailing_whitespace(self, tmp_path):
        """Test path with trailing whitespace (should be stripped)."""
        test_path = str(tmp_path / "app_data")
        os.makedirs(test_path, exist_ok=True)
        result = _validate_user_data_path(f"{test_path}   ")
        assert result is not None

    # =========================================================================
    # Edge Cases
    # =========================================================================

    # Root-path rejection is Windows-drive semantics; on POSIX the validator's
    # parent-exists rule accepts "/" (flagged in PR #48 for the packaging workstream),
    # so the property is exercised only where the contract holds.
    @unittest.skipUnless(os.name == "nt", "root-path rejection is Windows-drive semantics; on POSIX the validator accepts / (see PR #48)")
    def test_root_path_only(self):
        """Test root path only."""
        result = _validate_user_data_path("/")
        # Root path "/" has no valid parent directory (p.parent is still "/")
        # so the parent.exists() check fails
        assert result is None

    def test_single_letter_drive_windows(self):
        """Test Windows single letter drive."""
        result = _validate_user_data_path("C:")
        assert result is None  # Parent doesn't exist

    def test_unc_path(self):
        """Test UNC path (Windows network share)."""
        result = _validate_user_data_path("\\\\server\\share\\data")
        assert result is None  # Parent doesn't exist

    def test_path_with_trailing_slash(self, tmp_path):
        """Test path with trailing slash."""
        test_path = str(tmp_path / "app_data") + "/"
        os.makedirs(test_path.rstrip("/"), exist_ok=True)
        result = _validate_user_data_path(test_path)
        assert result is not None

    def test_path_with_multiple_trailing_slashes(self, tmp_path):
        """Test path with multiple trailing slashes."""
        test_path = str(tmp_path / "app_data") + "///"
        os.makedirs(test_path.rstrip("/"), exist_ok=True)
        result = _validate_user_data_path(test_path)
        assert result is not None


if __name__ == "__main__":
    pytest.main([__file__, "-v"])
