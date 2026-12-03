"""Adversarial testing for Task 1.2: ELECTRON_USER_DATA_PATH validation.

These tests import the REAL production validator
(inference_worker._validate_user_data_path) and attack it directly. The
production contract (inference_worker.py:641-713):

- Returns None for falsy/non-str input, empty-after-strip, length > 4096,
  a '..' path component, more than 100 slashes/backslashes, NUL bytes, non-absolute
  paths, dangerous characters (< > | * ?) in components, Windows reserved
  device names (CON/PRN/AUX/NUL/COM1-9/LPT1-9 as an exact whole component,
  case-insensitive), and paths whose parent directory does not exist.
- Returns str(p.resolve()) for accepted paths.

Because the parent directory must exist, acceptance cases build their
parents with pytest's tmp_path; rejection cases that use Windows-style
literal paths produce the same None verdict on every platform (on POSIX a
drive-letter path is simply not absolute).

Attack vectors:
- Malformed env values
- Path traversal inputs
- Null byte injection
- Dangerous shell/meta characters
- Windows reserved device names
- Missing parent directories
- Startup boundary violations
"""

import os
import sys
from pathlib import Path

import pytest

from inference_worker import _validate_user_data_path


class TestMalformedEnvValues:
    """Attack vector: Malformed environment variable values."""

    def test_none_value(self):
        """None should be rejected."""
        assert _validate_user_data_path(None) is None

    def test_empty_string(self):
        """Empty string should be rejected."""
        assert _validate_user_data_path("") is None

    def test_whitespace_only(self):
        """Whitespace-only string should be rejected after stripping."""
        assert _validate_user_data_path("   ") is None
        assert _validate_user_data_path("\t") is None
        assert _validate_user_data_path("\n") is None
        assert _validate_user_data_path(" \t\n ") is None

    def test_integer_value(self):
        """Non-string types should be rejected."""
        assert _validate_user_data_path(123) is None
        assert _validate_user_data_path(0) is None

    def test_list_value(self):
        """List type should be rejected."""
        assert _validate_user_data_path(["/valid/path"]) is None

    def test_dict_value(self):
        """Dict type should be rejected."""
        assert _validate_user_data_path({"path": "/valid/path"}) is None

    def test_bytes_value(self):
        """Bytes type should be rejected."""
        assert _validate_user_data_path(b"/valid/path") is None


class TestPathTraversalInputs:
    """Attack vector: Path traversal attempts."""

    def test_double_dot_traversal(self):
        """Path with .. should be rejected."""
        assert _validate_user_data_path("C:\\valid\\..\\traversal") is None
        assert _validate_user_data_path("C:\\..\\traversal") is None
        assert _validate_user_data_path("..\\traversal") is None
        assert _validate_user_data_path("C:\\valid\\..") is None

    def test_mixed_slash_traversal(self):
        """Mixed forward/backward slashes with traversal."""
        assert _validate_user_data_path("C:/valid/../traversal") is None
        assert _validate_user_data_path("C:\\valid/../traversal") is None

    def test_consecutive_dots_in_filename(self, tmp_path):
        """'..' is rejected only as a WHOLE path component (#71): a component
        that merely contains two dots, like 'file..name', is a legal name."""
        assert _validate_user_data_path(str(tmp_path / "file..name")) is not None
        assert _validate_user_data_path(str(tmp_path / "x..y")) is not None
        assert _validate_user_data_path(str(tmp_path / "a" / ".." / "b")) is None

    def test_triple_dot(self, tmp_path):
        """'...' is an ordinary component name, not a traversal."""
        assert _validate_user_data_path(str(tmp_path / "...")) is not None


class TestNullByteInjection:
    """Attack vector: Null byte injection."""

    def test_null_byte_in_path(self):
        """Path with null byte should be rejected."""
        assert _validate_user_data_path("C:\\valid\x00\\path") is None

    def test_null_byte_at_start(self):
        """Path starting with null byte should be rejected."""
        assert _validate_user_data_path("\x00C:\\valid") is None

    def test_null_byte_at_end(self):
        """Path ending with null byte should be rejected."""
        assert _validate_user_data_path("C:\\valid\x00") is None

    def test_multiple_null_bytes(self):
        """Path with multiple null bytes should be rejected."""
        assert _validate_user_data_path("C:\\va\x00lid\x00path") is None


class TestDangerousCharacters:
    """Attack vector: Dangerous shell/meta characters (rejected set)."""

    def test_angle_brackets(self):
        """Path with < or > should be rejected."""
        assert _validate_user_data_path("C:\\valid<\\path") is None
        assert _validate_user_data_path("C:\\valid>\\path") is None
        assert _validate_user_data_path("C:\\valid<>\\path") is None

    def test_pipe_character(self):
        """Path with | should be rejected."""
        assert _validate_user_data_path("C:\\valid|\\path") is None

    def test_asterisk_wildcard(self):
        """Path with * should be rejected."""
        assert _validate_user_data_path("C:\\valid*\\path") is None

    def test_question_mark_wildcard(self):
        """Path with ? should be rejected."""
        assert _validate_user_data_path("C:\\valid?\\path") is None


class TestWindowsReservedNames:
    """Attack vector: Windows reserved device names (:678-706 in production).

    The production validator rejects CON/PRN/AUX/NUL/COM1-9/LPT1-9 as whole
    path components, case-insensitively, and on every platform. A component
    that only starts with such a name before a dot ("Con.Smith") is a legal
    profile/directory name and is accepted (#71).
    """

    @pytest.mark.parametrize(
        "reserved",
        ["CON", "PRN", "AUX", "NUL", "COM1", "COM9", "LPT1", "LPT9"],
    )
    def test_reserved_name_rejected(self, tmp_path, reserved):
        """A reserved device name as final component is rejected even though
        its parent directory exists."""
        assert _validate_user_data_path(str(tmp_path / reserved)) is None

    @pytest.mark.parametrize(
        "reserved_with_ext",
        ["CON.txt", "con.json", "PRN.dat", "AUX.log", "NUL.bin", "com3.doc"],
    )
    def test_reserved_name_with_extension_accepted(self, tmp_path, reserved_with_ext):
        """Only the exact reserved name is refused; a dotted component whose
        stem happens to match (a profile like Con.Smith) is accepted (#71)."""
        assert _validate_user_data_path(str(tmp_path / reserved_with_ext)) is not None

    def test_reserved_name_in_middle_component_rejected(self, tmp_path):
        """A reserved name in ANY component is rejected (per-component check)."""
        middle = tmp_path / "LPT2"
        assert _validate_user_data_path(str(middle / "child")) is None

    def test_similar_but_unreserved_names_accepted(self, tmp_path):
        """Names that merely resemble reserved names are accepted."""
        assert _validate_user_data_path(str(tmp_path / "CONSOLE")) is not None
        assert _validate_user_data_path(str(tmp_path / "control")) is not None
        assert _validate_user_data_path(str(tmp_path / "COM10")) is not None


class TestParentDirectoryRequirement:
    """Production requires the parent directory to exist (:707-710)."""

    def test_missing_parent_rejected(self, tmp_path):
        """A well-formed path whose parent does not exist is rejected."""
        missing_parent = tmp_path / "does" / "not" / "exist"
        assert _validate_user_data_path(str(missing_parent / "child")) is None

    def test_existing_parent_accepted(self, tmp_path):
        """The same shape with an existing parent is accepted."""
        existing_parent = tmp_path / "exists"
        existing_parent.mkdir()
        result = _validate_user_data_path(str(existing_parent / "child"))
        assert result is not None
        assert result == str((existing_parent / "child").resolve())

    def test_unc_share_parent_missing_rejected(self):
        """UNC path is rejected: '\\\\server\\share' is not an existing parent
        (and on POSIX a UNC path is not absolute either)."""
        assert _validate_user_data_path("\\\\server\\share\\radiology") is None

    def test_unrelated_missing_system_path_rejected(self):
        """A syntactically valid Windows path with no existing parent is
        rejected (C:\\Users\\AppData does not exist on a standard system)."""
        assert _validate_user_data_path("C:\\Users\\AppData\\radiology-electron") is None


class TestRelativePathRejection:
    """Attack vector: Relative paths should be rejected."""

    def test_simple_relative_path(self):
        """Simple relative path should be rejected."""
        assert _validate_user_data_path("relative\\path") is None

    def test_dot_slash_relative(self):
        """./relative path should be rejected."""
        assert _validate_user_data_path(".\\relative\\path") is None
        assert _validate_user_data_path("./relative/path") is None

    def test_single_dot_relative(self):
        """Single dot relative path should be rejected."""
        assert _validate_user_data_path(".") is None
        assert _validate_user_data_path(".\\") is None

    def test_unix_relative_path(self):
        """Unix-style relative path should be rejected."""
        assert _validate_user_data_path("home/user/data") is None

    def test_bare_drive_letter_not_absolute(self):
        """Just 'C:' refers to the current directory on drive C and is not
        absolute, so it is rejected on Windows (and relative on POSIX)."""
        assert _validate_user_data_path("C:") is None


class TestValidPaths:
    """Ensure valid paths are accepted (parents built with tmp_path)."""

    def test_tmp_path_child_accepted(self, tmp_path):
        """An existing-parent absolute path is accepted and returned in
        resolved form."""
        result = _validate_user_data_path(str(tmp_path / "radiology-electron"))
        assert result is not None
        assert result == str((tmp_path / "radiology-electron").resolve())

    def test_whitespace_stripped_around_valid_path(self, tmp_path):
        """Leading/trailing whitespace is stripped before validation."""
        result = _validate_user_data_path(f"   {tmp_path}   ")
        assert result is not None
        assert result == str(Path(tmp_path).resolve())

    def test_forward_slashes_normalized_by_resolve(self, tmp_path):
        """Forward-slash separators are accepted; the return value is the
        resolved (OS-native) form."""
        candidate = str(tmp_path).replace(os.sep, "/") + "/radiology-electron"
        result = _validate_user_data_path(candidate)
        assert result is not None
        assert result == str((tmp_path / "radiology-electron").resolve())

    def test_path_with_spaces(self, tmp_path):
        parent = tmp_path / "My User" / "App Data"
        parent.mkdir(parents=True)
        assert _validate_user_data_path(str(parent / "store")) is not None

    def test_path_with_hyphens(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "my-app-data")) is not None

    def test_path_with_underscores(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "my_app_data")) is not None

    def test_path_with_numbers(self, tmp_path):
        # The immediate parent (tmp_path/app123) must exist.
        parent = tmp_path / "app123"
        parent.mkdir()
        assert _validate_user_data_path(str(parent / "data456")) is not None

    def test_trailing_separator_accepted(self, tmp_path):
        """A trailing separator is accepted; the parent (tmp_path) exists."""
        assert _validate_user_data_path(str(tmp_path) + os.sep) is not None

    def test_unicode_in_path(self, tmp_path):
        parent = tmp_path / "用户"
        parent.mkdir()
        assert _validate_user_data_path(str(parent / "数据")) is not None

    def test_emoji_in_path(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "📁folder")) is not None

    def test_very_long_single_directory(self, tmp_path):
        """A single component of 200 chars is fine when the parent exists."""
        assert _validate_user_data_path(str(tmp_path / ("a" * 200))) is not None

    def test_deeply_nested_valid_path(self, tmp_path):
        """A 50-level path is accepted when its immediate parent exists
        (production only requires p.parent to exist, not every level)."""
        deep = tmp_path
        for i in range(49):
            deep = deep / f"level{i}"
        deep.mkdir(parents=True)
        candidate = deep / "level50"
        assert _validate_user_data_path(str(candidate)) is not None

    def test_windows_drive_root_accepted(self):
        """'C:\\' is accepted on Windows (its parent, C:\\, exists); on POSIX
        it is not absolute and is rejected."""
        result = _validate_user_data_path("C:\\")
        if os.name == "nt":
            assert result is not None
        else:
            assert result is None

    def test_windows_directory_accepted(self):
        """C:\\Windows is accepted on Windows (parent C:\\ exists)."""
        result = _validate_user_data_path("C:\\Windows")
        if os.name == "nt":
            assert result is not None
        else:
            assert result is None

    def test_temp_directory_accepted(self):
        """The platform temp directory is accepted."""
        import tempfile

        assert _validate_user_data_path(tempfile.gettempdir()) is not None


class TestLengthAndSeparatorBoundaries:
    """Boundary conditions for the 4096-char and 100-separator limits."""

    def test_excessive_length_rejected(self):
        """Path exceeding 4096 chars is rejected (buffer overflow guard)."""
        long_path = "C:\\valid\\" + "a" * 5000
        assert _validate_user_data_path(long_path) is None

    def test_exactly_4096_chars_accepted(self, tmp_path):
        """Exactly 4096 chars is at the limit and accepted (the check is
        > 4096, not >=), provided the parent exists."""
        base = str(tmp_path)
        candidate = base + os.sep + "a" * (4096 - len(base) - 1)
        assert len(candidate) == 4096
        assert _validate_user_data_path(candidate) is not None

    def test_4097_chars_rejected(self, tmp_path):
        """One char over the limit is rejected."""
        base = str(tmp_path)
        candidate = base + os.sep + "a" * (4097 - len(base) - 1)
        assert len(candidate) == 4097
        assert _validate_user_data_path(candidate) is None

    def test_just_under_limit_accepted(self, tmp_path):
        base = str(tmp_path)
        candidate = base + os.sep + "a" * (4095 - len(base) - 1)
        result = _validate_user_data_path(candidate)
        assert result is not None
        assert len(result) == 4095

    def test_excessive_backslashes_rejected(self):
        """More than 100 backslashes is rejected."""
        path = "C:" + "\\" * 101 + "valid"
        assert _validate_user_data_path(path) is None

    def test_excessive_forward_slashes_rejected(self):
        """More than 100 forward slashes is rejected."""
        path = "C:" + "/" * 101 + "valid"
        assert _validate_user_data_path(path) is None

    def test_exactly_100_separators_accepted(self, tmp_path):
        """Exactly 100 separators is at the limit and accepted when the
        parent exists (repeated separators collapse in pathlib)."""
        base = str(tmp_path)
        current = base.count("\\") + base.count("/")
        candidate = base + os.sep * (100 - current) + "end"
        total = candidate.count("\\") + candidate.count("/")
        assert total == 100
        assert _validate_user_data_path(candidate) is not None

    def test_exactly_101_separators_rejected(self, tmp_path):
        base = str(tmp_path)
        current = base.count("\\") + base.count("/")
        candidate = base + os.sep * (101 - current) + "end"
        total = candidate.count("\\") + candidate.count("/")
        assert total == 101
        assert _validate_user_data_path(candidate) is None


class TestStartupBoundaryViolations:
    """Attack vector: Startup boundary violations (documented risky inputs
    that the validator itself accepts)."""

    def test_system_root_directory(self, tmp_path):
        """Using a deep subdirectory of an existing system-ish tree is
        accepted; the validator is a syntax/existence check, not policy."""
        assert _validate_user_data_path(str(tmp_path / "system-critical")) is not None


class TestSecurityGaps:
    """Document potential security gaps found during adversarial testing.

    These characters are NOT in the rejected set (<>|*?); the tests pin the
    current production behavior of accepting them when the parent exists,
    which matters if these paths ever reach a shell or log unescaped.
    """

    def test_ampersand_not_blocked(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "valid&whoami")) is not None

    def test_semicolon_not_blocked(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "valid;whoami")) is not None

    def test_backtick_not_blocked(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "valid`whoami`")) is not None

    def test_dollar_sign_not_blocked(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "valid$HOME")) is not None

    def test_url_encoded_traversal_not_decoded(self, tmp_path):
        """'%2e%2e' stays literal (no URL decoding), so it passes the '..'
        check; the component is accepted as a literal name."""
        result = _validate_user_data_path(str(tmp_path / "a%2eb"))
        assert result is not None

    def test_unicode_homoglyph_dots_not_blocked(self, tmp_path):
        """Full-width full stop (U+FF0E) is not the ASCII dot and bypasses
        the '..' check; accepted as a literal component name."""
        result = _validate_user_data_path(str(tmp_path / "．．"))
        assert result is not None

    def test_newline_not_blocked(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "valid\nmalicious")) is not None

    def test_carriage_return_not_blocked(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "valid\rmalicious")) is not None

    def test_tab_not_blocked(self, tmp_path):
        assert _validate_user_data_path(str(tmp_path / "valid\tmalicious")) is not None


if __name__ == "__main__":
    # pytest is the supported runner (see python/conftest.py); this hook only
    # forwards to it for convenience.
    sys.exit(pytest.main([__file__, "-v"]))
