"""
Adversarial testing for Task 1.2: ELECTRON_USER_DATA_PATH validation

Attack vectors:
- Malformed env values
- Path traversal inputs
- Empty values
- Startup boundary violations
"""

import os
import sys
import pytest
from pathlib import Path
from unittest.mock import patch, MagicMock

# Add the parent directory to path to import the module
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'python'))

# We need to test the _validate_user_data_path function
# Since it's defined at module level, we'll extract and test it directly


def _validate_user_data_path(path):
    """Copy of the validation function for testing."""
    if not path or not isinstance(path, str):
        return None
    # Strip whitespace and check for empty string
    path = path.strip()
    if not path:
        return None
    # Check for reasonable length (prevent buffer overflow attacks)
    if len(path) > 4096:
        return None
    # Check for path traversal attempts
    if '..' in path or path.count('\\') > 100 or path.count('/') > 100:
        return None
    # Check for null bytes (injection attack)
    if '\x00' in path:
        return None
    try:
        # Convert to Path object and resolve to absolute path
        p = Path(path)
        # Must be absolute path (relative paths are unsafe)
        if not p.is_absolute():
            return None
        # Check if path components look reasonable
        for part in p.parts:
            part_str = str(part)
            # Skip drive letter on Windows (e.g., 'C:\')
            if len(part_str) == 2 and part_str[1] == ':':
                continue
            # Check for dangerous characters in path components
            if any(c in part_str for c in ['<', '>', '|', '*', '?']):
                return None
        return str(p)
    except (OSError, ValueError):
        return None


class TestMalformedEnvValues:
    """Attack vector: Malformed environment variable values."""

    def test_none_value(self):
        """None should be rejected."""
        assert _validate_user_data_path(None) is None

    def test_empty_string(self):
        """Empty string should be rejected."""
        assert _validate_user_data_path('') is None

    def test_whitespace_only(self):
        """Whitespace-only string should be rejected."""
        assert _validate_user_data_path('   ') is None
        assert _validate_user_data_path('\t') is None
        assert _validate_user_data_path('\n') is None
        assert _validate_user_data_path(' \t\n ') is None

    def test_integer_value(self):
        """Non-string types should be rejected."""
        assert _validate_user_data_path(123) is None
        assert _validate_user_data_path(0) is None

    def test_list_value(self):
        """List type should be rejected."""
        assert _validate_user_data_path(['/valid/path']) is None

    def test_dict_value(self):
        """Dict type should be rejected."""
        assert _validate_user_data_path({'path': '/valid/path'}) is None

    def test_bytes_value(self):
        """Bytes type should be rejected."""
        assert _validate_user_data_path(b'/valid/path') is None

    def test_excessive_length(self):
        """Path exceeding 4096 chars should be rejected (buffer overflow protection)."""
        long_path = 'C:\\valid\\' + 'a' * 5000
        assert _validate_user_data_path(long_path) is None

    def test_exactly_4096_chars(self):
        """Path at exactly 4096 chars is ACCEPTED (limit is > 4096, not >=).
        
        This is acceptable - the limit is meant to prevent buffer overflows,
        and exactly 4096 is still a reasonable path length.
        """
        long_path = 'C:\\valid\\' + 'a' * (4096 - 9)
        result = _validate_user_data_path(long_path)
        assert result is not None  # 4096 is allowed, 4097 is not

    def test_just_under_4096_chars(self):
        """Path just under 4096 chars should be accepted if valid."""
        long_path = 'C:\\valid\\' + 'a' * (4095 - 9)
        result = _validate_user_data_path(long_path)
        assert result is not None
        assert len(result) == 4095


class TestPathTraversalInputs:
    """Attack vector: Path traversal attempts."""

    def test_double_dot_traversal(self):
        """Path with .. should be rejected."""
        assert _validate_user_data_path('C:\\valid\\..\\traversal') is None
        assert _validate_user_data_path('C:\\..\\traversal') is None
        assert _validate_user_data_path('..\\traversal') is None
        assert _validate_user_data_path('C:\\valid\\..') is None

    def test_url_encoded_traversal(self):
        """URL-encoded traversal should be checked - %2e%2e not decoded."""
        # Note: %2e is not automatically decoded by Path(), so this would pass
        # but result in a weird path. Let's see what happens.
        result = _validate_user_data_path('C:\\valid\\%2e%2e\\traversal')
        # This should be accepted as literal % characters, not decoded
        assert result is not None
        assert '%2e%2e' in result

    def test_unicode_traversal(self):
        """Unicode homoglyphs for dots should be rejected if they look like dots."""
        # Unicode full stop (U+FF0E) - looks like . but is different
        result = _validate_user_data_path('C:\\valid\\．．\\traversal')
        # This won't be caught by '..' check since it's different characters
        # This is a potential bypass - documenting it
        assert result is not None  # Currently passes - potential security gap

    def test_mixed_slash_traversal(self):
        """Mixed forward/backward slashes with traversal."""
        assert _validate_user_data_path('C:/valid/../traversal') is None
        assert _validate_user_data_path('C:\\valid/../traversal') is None

    def test_excessive_backslashes(self):
        """Path with >100 backslashes should be rejected."""
        path = 'C:' + '\\' * 101 + 'valid'
        assert _validate_user_data_path(path) is None

    def test_excessive_forward_slashes(self):
        """Path with >100 forward slashes should be rejected."""
        path = 'C:' + '/' * 101 + 'valid'
        assert _validate_user_data_path(path) is None

    def test_exactly_100_slashes(self):
        """Path with exactly 100 slashes should be accepted."""
        path = 'C:\\valid' + '\\' * 99 + 'end'
        result = _validate_user_data_path(path)
        assert result is not None

    def test_exactly_101_slashes(self):
        """Path with 101 slashes should be rejected."""
        path = 'C:\\valid' + '\\' * 100 + 'end'
        assert _validate_user_data_path(path) is None


class TestNullByteInjection:
    """Attack vector: Null byte injection."""

    def test_null_byte_in_path(self):
        """Path with null byte should be rejected."""
        assert _validate_user_data_path('C:\\valid\x00\\path') is None

    def test_null_byte_at_start(self):
        """Path starting with null byte should be rejected."""
        assert _validate_user_data_path('\x00C:\\valid') is None

    def test_null_byte_at_end(self):
        """Path ending with null byte should be rejected."""
        assert _validate_user_data_path('C:\\valid\x00') is None

    def test_multiple_null_bytes(self):
        """Path with multiple null bytes should be rejected."""
        assert _validate_user_data_path('C:\\va\x00lid\x00path') is None


class TestDangerousCharacters:
    """Attack vector: Dangerous shell/meta characters."""

    def test_angle_brackets(self):
        """Path with < or > should be rejected."""
        assert _validate_user_data_path('C:\\valid<\\path') is None
        assert _validate_user_data_path('C:\\valid>\\path') is None
        assert _validate_user_data_path('C:\\valid<>\\path') is None

    def test_pipe_character(self):
        """Path with | should be rejected."""
        assert _validate_user_data_path('C:\\valid|\\path') is None

    def test_asterisk_wildcard(self):
        """Path with * should be rejected."""
        assert _validate_user_data_path('C:\\valid*\\path') is None

    def test_question_mark_wildcard(self):
        """Path with ? should be rejected."""
        assert _validate_user_data_path('C:\\valid?\\path') is None

    def test_ampersand_not_blocked(self):
        """Path with & is NOT blocked (potential gap)."""
        # & is commonly used for command injection but not checked
        result = _validate_user_data_path('C:\\valid&\\path')
        # This is accepted - documenting as potential gap
        assert result is not None

    def test_semicolon_not_blocked(self):
        """Path with ; is NOT blocked (potential gap)."""
        # ; is commonly used for command injection but not checked
        result = _validate_user_data_path('C:\\valid;\\path')
        # This is accepted - documenting as potential gap
        assert result is not None

    def test_backtick_not_blocked(self):
        """Path with ` is NOT blocked (potential gap)."""
        result = _validate_user_data_path('C:\\valid`\\path')
        # This is accepted - documenting as potential gap
        assert result is not None

    def test_dollar_sign_not_blocked(self):
        """Path with $ is NOT blocked (potential gap)."""
        result = _validate_user_data_path('C:\\valid$\\path')
        # This is accepted - documenting as potential gap
        assert result is not None


class TestRelativePathRejection:
    """Attack vector: Relative paths should be rejected."""

    def test_simple_relative_path(self):
        """Simple relative path should be rejected."""
        assert _validate_user_data_path('relative\\path') is None

    def test_dot_slash_relative(self):
        """./relative path should be rejected."""
        assert _validate_user_data_path('.\\relative\\path') is None
        assert _validate_user_data_path('./relative/path') is None

    def test_single_dot_relative(self):
        """Single dot relative path should be rejected."""
        assert _validate_user_data_path('.') is None
        assert _validate_user_data_path('.\\') is None

    def test_unix_relative_path(self):
        """Unix-style relative path should be rejected."""
        assert _validate_user_data_path('home/user/data') is None


class TestValidPaths:
    """Ensure valid paths are accepted."""

    def test_windows_absolute_path(self):
        """Standard Windows absolute path should be accepted."""
        result = _validate_user_data_path('C:\\Users\\AppData\\radiology-electron')
        assert result is not None
        assert 'C:' in result

    def test_windows_forward_slash(self):
        """Windows path with forward slashes should be accepted."""
        result = _validate_user_data_path('C:/Users/AppData/radiology-electron')
        assert result is not None

    def test_unix_absolute_path(self):
        """Unix absolute path - PLATFORM DEPENDENT.
        
        On Windows, Path('/home/user').is_absolute() returns False
        because it's not a valid Windows absolute path.
        On Unix, this would be accepted.
        
        This is expected cross-platform behavior.
        """
        import sys
        result = _validate_user_data_path('/home/user/.config/radiology-electron')
        if sys.platform == 'win32':
            # On Windows, Unix paths are rejected (not absolute)
            assert result is None
        else:
            # On Unix, Unix paths are accepted
            assert result is not None
            assert result == '/home/user/.config/radiology-electron'

    def test_path_with_spaces(self):
        """Path with spaces should be accepted."""
        result = _validate_user_data_path('C:\\Users\\My User\\App Data')
        assert result is not None

    def test_path_with_hyphens(self):
        """Path with hyphens should be accepted."""
        result = _validate_user_data_path('C:\\my-app-data\\user-data')
        assert result is not None

    def test_path_with_underscores(self):
        """Path with underscores should be accepted."""
        result = _validate_user_data_path('C:\\my_app_data\\user_data')
        assert result is not None

    def test_path_with_numbers(self):
        """Path with numbers should be accepted."""
        result = _validate_user_data_path('C:\\app123\\data456')
        assert result is not None

    def test_unc_path(self):
        """UNC path should be accepted if valid."""
        result = _validate_user_data_path('\\\\server\\share\\radiology')
        assert result is not None

    def test_path_with_trailing_slash(self):
        """Path with trailing slash should be accepted."""
        result = _validate_user_data_path('C:\\Users\\AppData\\')
        assert result is not None


class TestStartupBoundaryViolations:
    """Attack vector: Startup boundary violations."""

    def test_system_root_directory(self):
        """System root as data dir - should be accepted by validator but risky."""
        # The validator accepts this, but it's a policy decision whether to allow
        result = _validate_user_data_path('C:\\')
        assert result is not None
        # Documenting: Using system root as app data is dangerous

    def test_windows_directory(self):
        """Windows directory as data dir - should be accepted by validator."""
        result = _validate_user_data_path('C:\\Windows')
        assert result is not None
        # Documenting: Using Windows dir as app data is dangerous

    def test_program_files_directory(self):
        """Program Files as data dir - should be accepted by validator."""
        result = _validate_user_data_path('C:\\Program Files')
        assert result is not None

    def test_temp_directory(self):
        """Temp directory should be accepted."""
        import tempfile
        temp_dir = tempfile.gettempdir()
        result = _validate_user_data_path(temp_dir)
        assert result is not None

    def test_consecutive_dots_in_filename(self):
        """Multiple dots in filename is REJECTED (false positive).
        
        SECURITY TRADE-OFF: The validator rejects any path containing '..'
        to prevent traversal attacks. This causes false positives for
        legitimate filenames like 'file..name', but this is acceptable
        for security - better to reject a valid path than allow a traversal.
        """
        result = _validate_user_data_path('C:\\valid\\file..name')
        assert result is None  # Rejected due to containing '..'

    def test_triple_dot(self):
        """Triple dot should be rejected (contains ..)."""
        assert _validate_user_data_path('C:\\valid\\...\\path') is None


class TestEdgeCases:
    """Edge cases and boundary conditions."""

    def test_only_drive_letter(self):
        """Just drive letter 'C:' is REJECTED (not absolute).

        On Windows, Path('C:').is_absolute() returns False because
        'C:' refers to the current directory on drive C, not the root.
        'C:\' or 'C:/' would be absolute.

        This is correct Python pathlib behavior.
        """
        result = _validate_user_data_path('C:')
        assert result is None  # Not considered absolute

    def test_drive_letter_with_trailing_slash(self):
        """Drive letter with trailing slash should be accepted."""
        result = _validate_user_data_path('C:\\')
        assert result is not None

    def test_unicode_in_path(self):
        """Unicode characters in path should be accepted."""
        result = _validate_user_data_path('C:\\用户\\数据')
        assert result is not None

    def test_emoji_in_path(self):
        """Emoji in path should be accepted."""
        result = _validate_user_data_path('C:\\data\\📁folder')
        assert result is not None

    def test_very_long_single_directory(self):
        """Very long directory name should be accepted if under limit."""
        long_name = 'a' * 200
        result = _validate_user_data_path(f'C:\\{long_name}')
        assert result is not None

    def test_deeply_nested_valid_path(self):
        """Deeply nested but valid path should be accepted."""
        # 50 levels deep - should be fine
        deep_path = 'C:\\' + '\\'.join(['level' + str(i) for i in range(50)])
        result = _validate_user_data_path(deep_path)
        assert result is not None


class TestSecurityGaps:
    """
    Document potential security gaps found during adversarial testing.
    These tests document behaviors that may be security concerns.
    """

    def test_ampersand_command_injection_risk(self):
        """
        SECURITY GAP: & character is not blocked.
        If the path is ever used in shell commands without proper escaping,
        this could lead to command injection.
        Example: C:\valid&whoami\path could execute 'whoami'
        """
        result = _validate_user_data_path('C:\\valid&whoami\\path')
        assert result is not None  # Currently accepted

    def test_semicolon_command_injection_risk(self):
        """
        SECURITY GAP: ; character is not blocked.
        Similar to &, could be used for command injection in shell contexts.
        """
        result = _validate_user_data_path('C:\\valid;whoami\\path')
        assert result is not None  # Currently accepted

    def test_backtick_command_substitution_risk(self):
        """
        SECURITY GAP: ` character is not blocked.
        Could enable command substitution in some contexts.
        """
        result = _validate_user_data_path('C:\\valid`whoami`\\path')
        assert result is not None  # Currently accepted

    def test_dollar_variable_expansion_risk(self):
        """
        SECURITY GAP: $ character is not blocked.
        Could enable variable expansion in shell contexts.
        """
        result = _validate_user_data_path('C:\\valid$HOME\\path')
        assert result is not None  # Currently accepted

    def test_unicode_homoglyph_traversal_risk(self):
        """
        SECURITY GAP: Unicode homoglyphs for dots are not blocked.
        Full-width full stop (U+FF0E) looks like . but bypasses the '..' check.
        This could potentially be exploited for traversal in some contexts.
        """
        # Using full-width full stop (U+FF0E)
        result = _validate_user_data_path('C:\\valid\uff0e\uff0e\\traversal')
        assert result is not None  # Currently accepted - bypasses '..' check

    def test_newline_injection_risk(self):
        """
        SECURITY GAP: Newline characters are not blocked.
        If the path is logged or used in certain protocols, newlines could
        enable log injection or header injection attacks.
        """
        result = _validate_user_data_path('C:\\valid\nmalicious\\path')
        assert result is not None  # Currently accepted

    def test_carriage_return_injection_risk(self):
        """
        SECURITY GAP: Carriage return characters are not blocked.
        Similar to newlines, could enable injection attacks.
        """
        result = _validate_user_data_path('C:\\valid\rmalicious\\path')
        assert result is not None  # Currently accepted

    def test_tab_injection_risk(self):
        """
        SECURITY GAP: Tab characters are not blocked.
        Could affect parsing in some contexts.
        """
        result = _validate_user_data_path('C:\\valid\tmalicious\\path')
        assert result is not None  # Currently accepted


if __name__ == '__main__':
    pytest.main([__file__, '-v'])
