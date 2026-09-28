#!/usr/bin/env python3
"""
Adversarial Test Suite for Task 1.2: Python Startup-State Path Resolution

Tests the security and stability of the ELECTRON_USER_DATA_PATH environment
variable handling in inference_worker.py.

Attack Vectors:
- Malformed env values
- Path traversal inputs  
- Empty/null values
- Startup boundary violations
"""

# Dev-only adversarial-scenario utility (moved from python/test_adversarial_startup_path.py, issue #21): not a test module, never collected by pytest; self-contained (simulates startup path logic in subprocesses, does not import inference_worker).
import os
import sys
import tempfile
import subprocess
import json


class StartupPathAdversarialTests:
    """Adversarial test cases for startup path resolution."""
    
    def __init__(self):
        self.results = []
        self.passed = 0
        self.failed = 0
        
    def run_all_tests(self):
        """Execute all adversarial test cases."""
        print("=" * 70)
        print("ADVERSARIAL TEST SUITE: Task 1.2 Startup-State Path Resolution")
        print("=" * 70)
        
        # Path Traversal Attack Vectors
        self.test_path_traversal_parent_directory()
        self.test_path_traversal_absolute_injection()
        self.test_path_traversal_null_byte()
        self.test_path_traversal_unicode_normalization()
        
        # Malformed Environment Values
        self.test_empty_string_path()
        self.test_whitespace_only_path()
        self.test_newline_in_path()
        self.test_tab_in_path()
        self.test_carriage_return_in_path()
        
        # Dangerous Path Values
        self.test_root_directory_path()
        self.test_system_directory_path()
        self.test_very_long_path()
        self.test_special_device_paths()
        
        # Startup Boundary Violations
        self.test_path_with_shell_metacharacters()
        self.test_path_with_environment_variables()
        
        # Permission/Security Edge Cases
        self.test_readonly_directory_path()
        self.test_nonexistent_parent_path()
        self.test_relative_path_traversal()
        
        # Summary
        return self.print_summary()
        
    def _test_env_path(self, test_name, env_value, expect_failure=False):
        """Test a specific environment value for ELECTRON_USER_DATA_PATH."""
        env = os.environ.copy()
        env['ELECTRON_USER_DATA_PATH'] = env_value
        
        # Create a minimal test script that mimics the worker startup logic
        test_code = '''
import os
import sys
import json
import pathlib

# Get the environment value (same logic as worker)
electron_user_data = os.getenv('ELECTRON_USER_DATA_PATH')
if electron_user_data:
    app_data_dir = electron_user_data
else:
    appdata = os.getenv('APPDATA')
    if appdata:
        app_data_dir = os.path.join(appdata, 'radiology-electron')
    else:
        app_data_dir = os.path.join(os.path.expanduser('~'), '.config', 'radiology-electron')

# Security analysis
path_obj = pathlib.Path(app_data_dir)
result = {
    "app_data_dir": app_data_dir,
    "is_absolute": path_obj.is_absolute() if str(path_obj) else False,
    "contains_traversal": '..' in app_data_dir,
    "has_null_byte": '\\x00' in app_data_dir,
    "path_length": len(app_data_dir),
}

# Check for dangerous patterns
dangerous_patterns = ['/etc/', 'C:/Windows', 'C:/Program Files', '/sys/', '/proc/', '/dev/']
result["has_dangerous_pattern"] = any(p in app_data_dir.replace('\\\\', '/') for p in dangerous_patterns)

print(json.dumps(result))
'''
        
        try:
            result = subprocess.run(
                [sys.executable, '-c', test_code],
                env=env,
                capture_output=True,
                text=True,
                timeout=10
            )
            
            output = result.stdout.strip()
            
            try:
                parsed = json.loads(output) if output else {}
            except json.JSONDecodeError:
                parsed = {"raw_output": output, "stderr": result.stderr}
            
            success = result.returncode == 0
            
            self.results.append({
                "test": test_name,
                "input": env_value[:80] + "..." if len(env_value) > 80 else env_value,
                "success": success,
                "output": parsed,
                "returncode": result.returncode
            })
            
            if success != expect_failure:
                self.passed += 1
                status = "PASS"
            else:
                self.failed += 1
                status = "FAIL"
                
            print("  [{}] {}".format(status, test_name))
            return parsed
            
        except subprocess.TimeoutExpired:
            self.failed += 1
            self.results.append({
                "test": test_name,
                "input": env_value[:80],
                "success": False,
                "error": "Timeout"
            })
            print("  [FAIL] {} - Timeout".format(test_name))
            return {"error": "timeout"}
        except Exception as e:
            self.failed += 1
            self.results.append({
                "test": test_name,
                "input": env_value[:80],
                "success": False,
                "error": str(e)
            })
            print("  [FAIL] {} - {}".format(test_name, e))
            return {"error": str(e)}
    
    # ============ Path Traversal Attack Vectors ============
    
    def test_path_traversal_parent_directory(self):
        """Test path traversal using ../ sequences."""
        result = self._test_env_path(
            "Path Traversal: Parent Directory (../)",
            "../../../etc/passwd",
            expect_failure=False
        )
        if result.get("contains_traversal"):
            print("    WARNING: Path contains traversal sequence")
    
    def test_path_traversal_absolute_injection(self):
        """Test absolute path injection attempts."""
        if os.name == 'nt':
            self._test_env_path(
                "Path Traversal: Absolute Windows Path",
                "C:/Windows/System32/malicious",
                expect_failure=False
            )
        else:
            self._test_env_path(
                "Path Traversal: Absolute Unix Path",
                "/etc/passwd",
                expect_failure=False
            )
    
    def test_path_traversal_null_byte(self):
        """Test null byte injection (path truncation attack)."""
        result = self._test_env_path(
            "Path Traversal: Null Byte Injection",
            "/safe/path\x00/malicious",
            expect_failure=False
        )
        if result.get("has_null_byte"):
            print("    CRITICAL: Null byte in path - potential injection attack!")
    
    def test_path_traversal_unicode_normalization(self):
        """Test unicode normalization attacks."""
        result = self._test_env_path(
            "Path Traversal: Unicode Normalization",
            "..\u2215..\u2215etc\u2215passwd",
            expect_failure=False
        )
    
    # ============ Malformed Environment Values ============
    
    def test_empty_string_path(self):
        """Test empty string as path."""
        self._test_env_path("Malformed: Empty String", "", expect_failure=False)
    
    def test_whitespace_only_path(self):
        """Test whitespace-only path."""
        self._test_env_path("Malformed: Whitespace Only", "   \t\n  ", expect_failure=False)
    
    def test_newline_in_path(self):
        """Test newline character in path."""
        self._test_env_path("Malformed: Newline Injection", "/safe/path\n/malicious", expect_failure=False)
    
    def test_tab_in_path(self):
        """Test tab character in path."""
        self._test_env_path("Malformed: Tab Injection", "/safe/path\t/malicious", expect_failure=False)
    
    def test_carriage_return_in_path(self):
        """Test carriage return in path."""
        self._test_env_path("Malformed: CR Injection", "/safe/path\r/malicious", expect_failure=False)
    
    # ============ Dangerous Path Values ============
    
    def test_root_directory_path(self):
        """Test root directory as path."""
        self._test_env_path("Dangerous: Root Directory", "/" if os.name != 'nt' else "C:/", expect_failure=False)
    
    def test_system_directory_path(self):
        """Test system directory paths."""
        if os.name == 'nt':
            paths = ["C:/Windows", "C:/Program Files"]
        else:
            paths = ["/etc", "/sys", "/proc", "/dev"]
        
        for path in paths:
            self._test_env_path("Dangerous: System Dir ({})".format(path), path, expect_failure=False)
    
    def test_very_long_path(self):
        """Test extremely long path (DoS)."""
        long_path = "/tmp/" + "a" * 4000
        self._test_env_path("Dangerous: Very Long Path (DoS)", long_path, expect_failure=False)
    
    def test_special_device_paths(self):
        """Test special device paths."""
        device_paths = ["/dev/null", "/dev/zero", "CON", "NUL", "AUX"]
        for path in device_paths:
            self._test_env_path("Dangerous: Device Path ({})".format(path), path, expect_failure=False)
    
    # ============ Startup Boundary Violations ============
    
    def test_path_with_shell_metacharacters(self):
        """Test shell metacharacters in path."""
        metachar_paths = ["/tmp/test; rm -rf /", "/tmp/test|whoami", "/tmp/test`whoami`"]
        for path in metachar_paths:
            self._test_env_path("Boundary: Shell Metachar ({})".format(path[:25]), path, expect_failure=False)
    
    def test_path_with_environment_variables(self):
        """Test environment variable expansion in path."""
        env_paths = ["$HOME/malicious", "${HOME}/malicious", "%USERPROFILE%/malicious"]
        for path in env_paths:
            self._test_env_path("Boundary: Env Var ({})".format(path[:35]), path, expect_failure=False)
    
    # ============ Permission/Security Edge Cases ============
    
    def test_readonly_directory_path(self):
        """Test readonly directory path."""
        with tempfile.TemporaryDirectory() as tmpdir:
            readonly_dir = os.path.join(tmpdir, "readonly")
            os.makedirs(readonly_dir)
            os.chmod(readonly_dir, 0o555)
            try:
                self._test_env_path("Permission: Readonly Directory", readonly_dir, expect_failure=False)
            finally:
                os.chmod(readonly_dir, 0o755)
    
    def test_nonexistent_parent_path(self):
        """Test path where parent doesn't exist."""
        self._test_env_path("Permission: Nonexistent Parent", "/nonexistent_parent_12345/test", expect_failure=False)
    
    def test_relative_path_traversal(self):
        """Test relative path that traverses out of intended directory."""
        self._test_env_path("Permission: Relative Path Traversal", "./../../etc/passwd", expect_failure=False)
    
    def print_summary(self):
        """Print test summary."""
        print("\n" + "=" * 70)
        print("TEST SUMMARY")
        print("=" * 70)
        print("Total Tests: {}".format(self.passed + self.failed))
        print("Passed: {}".format(self.passed))
        print("Failed: {}".format(self.failed))
        
        if self.failed > 0:
            print("\nFailed Tests:")
            for r in self.results:
                if not r.get("success", True):
                    print("  - {}: {}".format(r['test'], r.get('error', 'Unknown error')))
        
        # Security assessment
        print("\n" + "=" * 70)
        print("SECURITY ASSESSMENT")
        print("=" * 70)
        
        critical_issues = []
        warnings = []
        
        for r in self.results:
            output = r.get("output", {})
            if isinstance(output, dict):
                if output.get("has_null_byte"):
                    critical_issues.append("{}: Null byte injection possible".format(r['test']))
                if output.get("contains_traversal"):
                    warnings.append("{}: Path traversal sequence detected".format(r['test']))
                if output.get("has_dangerous_pattern"):
                    warnings.append("{}: Dangerous system path detected".format(r['test']))
        
        if critical_issues:
            print("CRITICAL ISSUES (Require immediate attention):")
            for issue in critical_issues:
                print("  ! {}".format(issue))
        
        if warnings:
            print("\nWARNINGS (Review recommended):")
            for warning in warnings:
                print("  * {}".format(warning))
        
        if not critical_issues and not warnings:
            print("No critical security issues detected in path handling.")
            print("The path resolution logic handles adversarial inputs appropriately.")
        
        # Return True if passed all tests and no critical issues
        return self.failed == 0 and len(critical_issues) == 0


def main():
    """Run the adversarial test suite."""
    tests = StartupPathAdversarialTests()
    success = tests.run_all_tests()
    sys.exit(0 if success else 1)


if __name__ == "__main__":
    main()
