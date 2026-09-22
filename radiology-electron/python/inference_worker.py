# ── Early diagnostic output ───────────────────────────────────────────────────
# Written before any import so a DLL-load hang in numpy/scipy is visible in
# the Electron stderr handler even before logging is initialised.
import sys as _sys

_sys.stderr.write("DIAG: Python worker process started (pre-import)\n")
_sys.stderr.flush()
# ─────────────────────────────────────────────────────────────────────────────
import atexit
import io
import os
import sys
import ntpath
import json
import time
import logging
import re
import hashlib
import shutil
import gc
from pathlib import Path
from typing import Dict, Any, List, Tuple, Optional, Callable
from functools import wraps
import platform

# ── Thread pool limits ────────────────────────────────────────────────────────
# MUST be set before importing numpy, torch, openvino, or transformers.
# Libraries read these at import time to size their thread pools.
os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("MKL_NUM_THREADS", "2")
os.environ.setdefault("TBB_NUM_THREADS", "2")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
os.environ.setdefault("INTRA_OP_NUM_THREADS", "2")
os.environ.setdefault("INTER_OP_NUM_THREADS", "1")
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
# ── Backend selection ─────────────────────────────────────────────────────────
# "sherpa"   (default) uses the sherpa-onnx MedASR INT8 CTC path (backend B).
# "openvino"            uses the OpenVINO LASR-CTC path (backend A).
# Set INFERENCE_BACKEND=openvino in the environment to revert to backend A.
# Passed from Electron main process via the worker spawn env.
INFERENCE_BACKEND = os.getenv("INFERENCE_BACKEND", "sherpa").lower()
# ── Heavy ML imports (after thread pool caps are applied) ─────────────────────
import numpy as np

_sys.stderr.write("DIAG: numpy imported\n")
_sys.stderr.flush()
import scipy.signal as _sps

_sys.stderr.write("DIAG: scipy imported\n")
_sys.stderr.flush()


# ─────────────────────────────────────────────────────────────────────────────
# ── Task 3.2: SHA256 Verification Utility ────────────────────────────────────
def compute_file_sha256(file_path: Path, chunk_size: int = 8192) -> str:
    """Compute SHA256 hash of a file.
    Args:
        file_path: Path to file to hash
        chunk_size: Size of chunks to read (default 8KB)
    Returns:
        Hex string of SHA256 hash
    Raises:
        FileNotFoundError: If file doesn't exist
        OSError: If file cannot be read
    """
    sha256_hash = hashlib.sha256()
    try:
        with open(file_path, "rb") as f:
            for chunk in iter(lambda: f.read(chunk_size), b""):
                sha256_hash.update(chunk)
        return sha256_hash.hexdigest()
    except (FileNotFoundError, OSError) as e:
        logger.error(f"Failed to compute SHA256 for {file_path}: {e}")
        raise


def verify_file_integrity(
    file_path: Path, expected_hash: Optional[str] = None, min_size: Optional[int] = None
) -> Tuple[bool, Optional[str]]:
    """Verify file exists and has expected hash/size.
    Args:
        file_path: Path to file to verify
        expected_hash: Expected SHA256 hash (optional)
        min_size: Minimum file size in bytes (optional)
    Returns:
        Tuple of (is_valid, error_message)
    """
    if not file_path.exists():
        return False, f"File not found: {file_path}"
    if min_size is not None and file_path.stat().st_size < min_size:
        file_size = file_path.stat().st_size
        return False, (
            f"File too small: {file_path} ({file_size} bytes < {min_size} bytes)"
        )
    if expected_hash:
        try:
            actual_hash = compute_file_sha256(file_path)
            if actual_hash != expected_hash:
                return False, (
                    f"Hash mismatch for {file_path}: "
                    f"expected {expected_hash}, got {actual_hash}"
                )
        except Exception as e:
            return False, f"Failed to verify hash for {file_path}: {e}"
    return True, None


# ── Task 3.3: File I/O Utility Module ─────────────────────────────────────────
class FileIOHelper:
    """Helper utilities for safe file I/O operations.
    Provides error handling, atomic writes, and safe path operations
    to prevent race conditions and path traversal attacks.
    """

    @staticmethod
    def safe_read_file(
        file_path: Path, encoding: str = "utf-8", max_size: Optional[int] = None
    ) -> Optional[str]:
        """Safely read a file with size limits and error handling.
        Args:
            file_path: Path to file to read
            encoding: File encoding (default utf-8)
            max_size: Maximum file size in bytes (optional, prevents DoS)
        Returns:
            File contents as string, or None if read fails
        """
        if not file_path.exists():
            logger.warning(f"File not found: {file_path}")
            return None
        try:
            file_size = file_path.stat().st_size
            if max_size is not None and file_size > max_size:
                logger.warning(
                    f"File too large: {file_path} "
                    f"({file_size} bytes > {max_size} bytes)"
                )
                return None
            with open(file_path, "r", encoding=encoding) as f:
                return f.read()
        except UnicodeDecodeError:
            logger.error(f"Failed to decode file with encoding {encoding}: {file_path}")
            return None
        except OSError as e:
            logger.error(f"Failed to read file {file_path}: {e}")
            return None

    @staticmethod
    def safe_write_file(
        file_path: Path, content: str, encoding: str = "utf-8", atomic: bool = True
    ) -> bool:
        """Safely write to a file with atomic writes and error handling.
        Args:
            file_path: Path to write to
            content: Content to write
            encoding: File encoding (default utf-8)
            atomic: Use atomic write (temp file + rename) if True
        Returns:
            True if write succeeded, False otherwise
        """
        try:
            # Ensure parent directory exists
            file_path.parent.mkdir(parents=True, exist_ok=True)
            if atomic:
                # Atomic write using temp file + rename
                temp_path = file_path.with_suffix(file_path.suffix + ".tmp")
                try:
                    with open(temp_path, "w", encoding=encoding) as f:
                        f.write(content)
                    temp_path.replace(file_path)
                    return True
                except (OSError, IOError) as e:
                    logger.error(f"Atomic write failed for {file_path}: {e}")
                    if temp_path.exists():
                        try:
                            temp_path.unlink()
                        except (OSError, IOError):
                            pass
                    return False
            else:
                # Non-atomic write
                with open(file_path, "w", encoding=encoding) as f:
                    f.write(content)
                return True
        except Exception as e:
            logger.error(f"Failed to write file {file_path}: {e}")
            return False

    @staticmethod
    def safe_delete(file_path: Path) -> bool:
        """Safely delete a file or directory with error handling.
        Args:
            file_path: Path to delete
        Returns:
            True if deletion succeeded or file didn't exist, False otherwise
        """
        if not file_path.exists():
            return True
        try:
            if file_path.is_file():
                file_path.unlink()
            elif file_path.is_dir():
                shutil.rmtree(file_path, ignore_errors=True)
            return True
        except OSError as e:
            logger.error(f"Failed to delete {file_path}: {e}")
            return False


# ── Task 3.1: Error Handling Decorator ───────────────────────────────────────
def handle_io_errors(default_return: Any = None):
    """Decorator to wrap I/O operations with error handling.
    Args:
        default_return: Value to return on error (default: None)
    Example:
        @handle_io_errors(default_return={})
        def load_config():
            with open('config.json') as f:
                return json.load(f)
    """

    def decorator(func):
        @wraps(func)
        def wrapper(*args, **kwargs):
            try:
                return func(*args, **kwargs)
            except FileNotFoundError as e:
                logger.error(f"File not found in {func.__name__}: {e}")
                return default_return
            except PermissionError as e:
                logger.error(f"Permission denied in {func.__name__}: {e}")
                return default_return
            except OSError as e:
                logger.error(f"OS error in {func.__name__}: {e}")
                return default_return
            except json.JSONDecodeError as e:
                logger.error(f"JSON decode error in {func.__name__}: {e}")
                return default_return
            except Exception as e:
                logger.exception(f"Unexpected error in {func.__name__}: {e}")
                return default_return

        return wrapper

    return decorator


# Task 3.1: Load configuration file with comprehensive error handling
def load_config(config_path: Optional[Path] = None) -> Dict[str, Any]:
    """Load configuration from JSON file with error handling.
    Args:
        config_path: Path to config file (defaults to resources/config.json)
    Returns:
        Configuration dictionary, or empty dict on error.
    Raises:
        None - always returns dict (empty on error).
    """
    if config_path is None:
        # Default config path relative to Python executable
        try:
            # Get the directory where this script is located
            script_dir = Path(__file__).parent
            config_path = script_dir / "resources" / "config.json"
        except Exception as e:
            logger.warning(f"Could not determine config path, using default: {e}")
            config_path = Path("resources/config.json")

    # Check if file exists
    if not config_path.exists():
        logger.warning(
            f"Configuration file not found: {config_path}, using default config"
        )
        return {}

    try:
        with open(config_path, "r", encoding="utf-8") as f:
            config = json.load(f)
        logger.info(f"Configuration loaded successfully from {config_path}")
        return config
    except FileNotFoundError as e:
        logger.warning(f"Config file not found: {config_path}, using defaults: {e}")
        return {}
    except PermissionError as e:
        logger.error(f"Permission denied accessing config file: {config_path}: {e}")
        return {}
    except json.JSONDecodeError as e:
        logger.error(f"Invalid JSON in config file {config_path}: {e}")
        return {}
    except Exception as e:
        logger.error(f"Unexpected error loading config from {config_path}: {e}")
        return {}


# ── Task 3.19: Standardized Error Handling Pattern ──────────────────────────────
class ErrorHandler:
    """Standardized error handling pattern.
    Provides consistent error handling across the codebase with
    proper error codes, messages, and remediation guidance.
    """

    # Define error codes
    ERROR_CODES = {
        "SUCCESS": (0, "Operation successful"),
        "INVALID_INPUT": (1001, "Invalid input provided"),
        "IO_ERROR": (1002, "Input/output error"),
        "FILE_NOT_FOUND": (1003, "Required file not found"),
        "INVALID_JSON": (1004, "Invalid JSON data"),
        "PATH_OUTSIDE_SANDBOX": (1005, "Audio path is outside the permitted sandbox"),
        "MODEL_LOAD_FAILED": (2001, "Failed to load model"),
        "MODEL_NOT_READY": (2002, "Model not loaded or ready"),
        "MODEL_INVALID": (2003, "Model file is corrupted or invalid"),
        "AUDIO_PROCESSING_FAILED": (3001, "Audio processing failed"),
        "AUDIO_INVALID": (3002, "Invalid audio format or data"),
        "AUDIO_TOO_LARGE": (3003, "Audio data exceeds maximum size"),
        "TRANSCRIPTION_FAILED": (4001, "Transcription failed"),
        "TRANSCRIPTION_TIMEOUT": (4002, "Transcription timeout"),
        "WORKER_ERROR": (5001, "Worker process error"),
        "WORKER_NOT_RUNNING": (5002, "Worker process not running"),
        "CACHE_FULL": (6001, "Cache is full, cannot add item"),
        "CACHE_ERROR": (6002, "Cache operation failed"),
        "INTERNAL_ERROR": (9999, "Internal server error"),
        "UNKNOWN_ERROR": (9998, "Unknown error occurred"),
    }

    @classmethod
    def get_error_info(cls, code: str) -> Tuple[int, str]:
        """Get error code and message from code string.
        Args:
            code: Error code string (e.g., "INVALID_INPUT")
        Returns:
            Tuple of (error_code_int, error_message)
        """
        return cls.ERROR_CODES.get(code, cls.ERROR_CODES["UNKNOWN_ERROR"])

    @staticmethod
    def handle_request_processing(action: str, error: Exception) -> Dict[str, Any]:
        """Handle errors in request processing with standardized format.
        Args:
            action: The action being processed
            error: The exception that occurred
        Returns:
            Standardized error response dict
        """
        error_code = "UNKNOWN_ERROR"
        error_message = str(error)

        # Map common exceptions to error codes
        if isinstance(error, ValueError):
            error_code = "INVALID_INPUT"
        elif isinstance(error, (FileNotFoundError, OSError)):
            error_code = "IO_ERROR"
        elif isinstance(error, json.JSONDecodeError):
            error_code = "INVALID_JSON"
        elif isinstance(error, RuntimeError):
            if "model" in str(error).lower():
                error_code = "MODEL_LOAD_FAILED"
            elif "audio" in str(error).lower():
                error_code = "AUDIO_PROCESSING_FAILED"
        elif isinstance(error, TimeoutError):
            error_code = "TRANSCRIPTION_TIMEOUT"

        # Get detailed error info
        error_num, error_desc = ErrorHandler.get_error_info(error_code)

        MetricsCollector.record_inference(0, success=False)

        logger.error(
            f"Request processing error for {action}: {error_code} - {error_message}"
        )

        return {
            "error": error_message,
            "code": error_code,
            "code_num": error_num,
            "action": action,
            "remediation": ErrorHandler.get_error_info(error_code)[1],
        }

    @staticmethod
    def create_error_response(
        code: str, message: Optional[str] = None
    ) -> Dict[str, Any]:
        """Create standardized error response.
        Args:
            code: Error code string
            message: Optional custom error message
        Returns:
            Standardized error response dict
        """
        error_num, error_desc = ErrorHandler.get_error_info(code)
        return {
            "error": message or error_desc,
            "code": code,
            "code_num": error_num,
        }

    @staticmethod
    def create_success_response(data: Optional[Any] = None) -> Dict[str, Any]:
        """Create standardized success response.
        Args:
            data: Optional data to include in response
        Returns:
            Standardized success response dict
        """
        response = {
            "success": True,
            "code": "SUCCESS",
            "code_num": ErrorHandler.ERROR_CODES["SUCCESS"][0],
        }
        if data is not None:
            response["data"] = data
        return response

    @staticmethod
    def wrap_function_return(result: Any, error_code: str) -> Dict[str, Any]:
        """Wrap function return with error handling.
        Args:
            result: Function return value (if successful)
            error_code: Error code if failed
        Returns:
            Standardized response dict
        """
        if error_code == "SUCCESS":
            return ErrorHandler.create_success_response(result)
        else:
            return ErrorHandler.create_error_response(error_code)


# ── Task 3.20: Standardized Logging Pattern ─────────────────────────────────────
class LoggerHelper:
    """Helper utilities for standardized logging.
    Provides consistent logging patterns across the codebase with
    structured messages and performance markers.
    """

    @staticmethod
    def log_performance(marker: str, duration_ms: float, level: str = "INFO") -> None:
        """Log performance metric with standardized format.
        Args:
            marker: Name of the operation being measured
            duration_ms: Duration in milliseconds
            level: Log level (default: "INFO")
        """
        logger.log(getattr(logging, level), f"[PERF] {marker}: {duration_ms:.2f}ms")

    @staticmethod
    def log_cache_operation(operation: str, cache_name: str, hit: bool) -> None:
        """Log cache operation with standardized format.
        Args:
            operation: Operation type (e.g., "GET", "SET", "INVALIDATE")
            cache_name: Name of the cache
            hit: Whether the operation was a cache hit
        """
        result = "HIT" if hit else "MISS"
        MetricsCollector.record_cache_hit() if hit else MetricsCollector.record_cache_miss()
        logger.debug(f"[CACHE] {cache_name} {operation} {result}")

    @staticmethod
    def log_startup_stage(stage: str, message: str = "") -> None:
        """Log startup stage with standardized format.
        Args:
            stage: Startup stage name
            message: Additional message
        """
        logger.info(f"[STARTUP] {stage}" + (f" - {message}" if message else ""))


# ── Task 3.17: Log Rotation Optimization ────────────────────────────────────────
class LogRotator:
    """Rotates and manages log files to prevent unbounded growth.
    Handles log file rotation based on size and date with safe rolling.
    """

    _log_file_path: Optional[Path] = None
    _log_file_size_limit = 10 * 1024 * 1024  # 10MB default
    _backup_count = 5
    _max_log_size_mb = 50  # Max total log size before hard rotation

    @classmethod
    def set_log_path(cls, log_path: str) -> None:
        """Set the log file path and start tracking.
        Args:
            log_path: Path to log file
        """
        cls._log_file_path = Path(log_path)
        cls._log_file_size_limit = max(
            cls._log_file_size_limit, 1 * 1024 * 1024
        )  # At least 1MB

    @classmethod
    def rotate_if_needed(cls) -> None:
        """Check and rotate log file if needed based on size or date.
        Uses time-based rotation daily and size-based rotation periodically.
        """
        if not cls._log_file_path or not cls._log_file_path.exists():
            return

        try:
            log_file = cls._log_file_path
            log_size = log_file.stat().st_size

            # Check if we need to rotate
            should_rotate = False
            reason = ""

            # Size-based rotation (every 10MB)
            if log_size > cls._log_file_size_limit:
                should_rotate = True
                reason = (
                    f"Log file exceeds size limit ({log_size / (1024 * 1024):.1f}MB)"
                )

            # Check backup count
            backup_files = cls._get_backup_files()
            if len(backup_files) >= cls._backup_count:
                # Keep only latest backup_count files
                cls._rotate_old_backups(backup_files)
                should_rotate = True
                reason = "Reached backup rotation limit"

            if should_rotate:
                cls._do_rotation(reason)

        except Exception as e:
            logger.warning(f"Log rotation check failed: {e}")

    @classmethod
    def _get_backup_files(cls) -> List[Path]:
        """Get list of existing backup log files.
        Returns:
            List of Path objects for backup files
        """
        if not cls._log_file_path:
            return []

        # Get files with same name and .log extension in same directory
        log_dir = cls._log_file_path.parent
        if not log_dir.exists():
            return []

        backup_pattern = f"{cls._log_file_path.stem}.*.log"
        return sorted(log_dir.glob(backup_pattern), key=lambda p: p.stat().st_mtime)

    @classmethod
    def _rotate_old_backups(cls, backup_files: List[Path]) -> None:
        """Remove old backup files, keeping only the most recent ones.
        Args:
            backup_files: List of existing backup files
        """
        # Keep backup_count - 1 files (we'll create a new one on rotation)
        files_to_delete = backup_files[:-1]
        for old_file in files_to_delete:
            try:
                old_file.unlink()
                logger.debug(f"[LOGROTATE] Removed old backup: {old_file.name}")
            except OSError as e:
                logger.warning(f"[LOGROTATE] Failed to remove {old_file}: {e}")

    @classmethod
    def _do_rotation(cls, reason: str) -> None:
        """Perform the actual log rotation.
        Args:
            reason: Reason for rotation (for logging)
        """
        if not cls._log_file_path:
            return

        try:
            # Create backup with timestamp
            timestamp = time.strftime("%Y%m%d_%H%M%S")
            backup_name = f"{cls._log_file_path.stem}.{timestamp}.log"
            backup_path = cls._log_file_path.parent / backup_name

            # Rename current log to backup
            cls._log_file_path.rename(backup_path)

            # Create new empty log file
            cls._log_file_path.parent.mkdir(parents=True, exist_ok=True)
            open(cls._log_file_path, "w").close()

            logger.info(f"[LOGROTATE] Rotated log file: {reason}")
            logger.info(f"[LOGROTATE] Backup created: {backup_name}")

            # Cleanup old backups if we have too many
            backup_files = cls._get_backup_files()
            if len(backup_files) > cls._backup_count:
                cls._rotate_old_backups(backup_files)

        except Exception as e:
            # Issue #15 review (PRR-008): on Windows the rename fails while the
            # logging FileHandler holds the file open. Fall back to truncating
            # the live log in place so the size bound still holds; the next
            # append starts from the (now empty) end of file.
            try:
                if cls._log_file_path and cls._log_file_path.exists():
                    with open(cls._log_file_path, "w"):
                        pass
                    logger.warning(
                        f"[LOGROTATE] Rename failed ({e}); truncated live log in place"
                    )
                else:
                    logger.error(f"[LOGROTATE] Failed to rotate log file: {e}")
            except OSError as truncate_error:
                logger.error(
                    f"[LOGROTATE] Rotation and truncation both failed: {truncate_error}"
                )

    @classmethod
    def set_max_log_size_mb(cls, size_mb: float) -> None:
        """Set maximum log file size in MB.
        Args:
            size_mb: Maximum log file size in MB
        """
        cls._log_file_size_limit = int(size_mb * 1024 * 1024)
        logger.info(f"[LOGROTATE] Log size limit set to {size_mb}MB")

    @classmethod
    def get_stats(cls) -> Dict[str, Any]:
        """Get log rotation statistics.
        Returns:
            Dictionary with rotation stats
        """
        if not cls._log_file_path or not cls._log_file_path.exists():
            return {"enabled": False, "log_file": None, "size_mb": 0, "backup_count": 0}

        backup_files = cls._get_backup_files()
        return {
            "enabled": True,
            "log_file": str(cls._log_file_path),
            "size_mb": round(cls._log_file_path.stat().st_size / (1024 * 1024), 2),
            "backup_count": len(backup_files),
            "backup_files": [f.name for f in backup_files],
            "size_limit_mb": round(cls._log_file_size_limit / (1024 * 1024), 2),
        }


# Memory logging will happen after logger is initialized (see load_model function)
# Determine user-writable application data directory
# Prefer Electron-provided userData path when available (Phase 1)
def _validate_user_data_path(path: Optional[str]) -> Optional[str]:
    """Validate ELECTRON_USER_DATA_PATH for safety.
    Args:
        path: The path from environment variable
    Returns:
        Validated absolute path, or None if invalid/unsafe
    """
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
    if ".." in path or path.count("\\") > 100 or path.count("/") > 100:
        return None
    # Check for null bytes (injection attack)
    if "\x00" in path:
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
            # Skip drive letter on Windows (e.g., 'C:\\')
            if len(part_str) == 2 and part_str[1] == ":":
                continue
            # Check for dangerous characters in path components
            if any(c in part_str for c in ["<", ">", "|", "*", "?"]):
                return None
            # Check for Windows reserved names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)
            reserved_names = {
                "CON",
                "PRN",
                "AUX",
                "NUL",
                "COM1",
                "COM2",
                "COM3",
                "COM4",
                "COM5",
                "COM6",
                "COM7",
                "COM8",
                "COM9",
                "LPT1",
                "LPT2",
                "LPT3",
                "LPT4",
                "LPT5",
                "LPT6",
                "LPT7",
                "LPT8",
                "LPT9",
            }
            # Check base name without extension (e.g., "CON.txt" is also reserved)
            base_name = part_str.split(".")[0].upper()
            if base_name in reserved_names:
                return None
        # Verify parent directory exists or is creatable
        parent = p.parent
        if not parent.exists():
            return None
        return str(p.resolve())
    except (OSError, ValueError):
        return None


def _resolve_app_data_dir(
    electron_path: Optional[str] = None,
    appdata: Optional[str] = None,
    home: Optional[str] = None,
) -> str:
    """Resolve the application data directory using the same priority chain
    as the module-level code, but as a pure function for testability.

    Priority:
    1. Validated ELECTRON_USER_DATA_PATH (unified userData from Electron)
    2. APPDATA\\radiology-electron (Windows fallback)
    3. ~/.config/radiology-electron (POSIX fallback)

    Args:
        electron_path: Value of ELECTRON_USER_DATA_PATH env var (or override).
        appdata: Value of APPDATA env var (or override).
        home: Override for os.path.expanduser('~') expansion.

    Returns:
        Resolved absolute directory path string.
    """
    validated = _validate_user_data_path(electron_path)
    if validated:
        return validated
    if appdata:
        return os.path.join(appdata, "radiology-electron")
    # Cross-platform fallback: Windows uses LOCALAPPDATA, Unix uses ~/.config
    if os.name == "nt":  # Windows
        localappdata = os.getenv("LOCALAPPDATA")
        if localappdata:
            return os.path.join(localappdata, "radiology-electron")
        base = home if home is not None else os.path.expanduser("~")
        return os.path.join(base, "radiology-electron")
    else:  # Unix/POSIX
        base = home if home is not None else os.path.expanduser("~")
        return os.path.join(base, ".config", "radiology-electron")


# Validate Electron-provided path before use
electron_user_data = os.getenv("ELECTRON_USER_DATA_PATH")
app_data_dir = _resolve_app_data_dir(
    electron_path=electron_user_data,
    appdata=os.getenv("APPDATA"),
)
# Set up HF_HOME to prevent permission errors when installed in C:\Program Files
hf_home = os.path.join(app_data_dir, "hf_cache")
try:
    os.makedirs(hf_home, mode=0o700, exist_ok=True)
    os.environ["HF_HOME"] = hf_home
except Exception:
    # Fallback to temp directory if we can't write to app data
    import tempfile

    temp_base = os.path.join(tempfile.gettempdir(), "radiology-electron")
    hf_home = os.path.join(temp_base, "hf_cache")
    try:
        os.makedirs(hf_home, mode=0o700, exist_ok=True)
        os.environ["HF_HOME"] = hf_home
    except Exception:
        hf_home = None  # Disable cache if all else fails
# Configure logging
log_level = os.getenv("LOG_LEVEL", "INFO").upper()
log_handlers = [logging.StreamHandler(sys.stderr)]
try:
    log_file = os.path.join(app_data_dir, "worker.log")
    os.makedirs(app_data_dir, mode=0o700, exist_ok=True)
    log_handlers.append(logging.FileHandler(log_file, mode="a"))
except Exception as e:
    # Explicitly log warning to stderr if file logging fails
    sys.stderr.write(
        f"Warning: Failed to create log file in {app_data_dir}: {e}. File logging will be disabled.\n"
    )
    pass  # Fallback to stderr only if file logging fails
logging.basicConfig(
    level=getattr(logging, log_level, logging.INFO),
    format="%(asctime)s [%(levelname)s] %(message)s",
    handlers=log_handlers,
)
logger = logging.getLogger("inference_worker")
logger.info("DIAG: logging infrastructure initialized, app_data_dir=%s", app_data_dir)


# ── Phase 1: Legacy Startup State Migration ───────────────────────────────────
def _get_legacy_app_data_dir() -> str:
    """Compute the legacy app-data directory location.

    Returns the old fallback path that was used before unified userData.
    This is needed for detecting and migrating existing state files.
    """
    appdata = os.getenv("APPDATA")
    if appdata:
        return os.path.join(appdata, "radiology-electron")
    else:
        return os.path.join(os.path.expanduser("~"), ".config", "radiology-electron")


def _migrate_legacy_startup_state() -> None:
    """Migrate warmup flags from legacy location to unified directory.

    When the Electron-provided userData path is in use (unified directory),
    check for existing warmup flags in the legacy fallback location and
    migrate them safely.

    Migration approach (rollback-safe):
    1. Check if legacy warmup flag exists
    2. If unified directory doesn't have the flag yet, copy it over
    3. Keep the legacy flag in place for rollback safety
    4. Log the migration for audit purposes

    This ensures users upgrading from older versions don't lose their
    warmup state, while preserving the old file for rollback scenarios.
    """
    # Only migrate if we're using a path different from the legacy location
    legacy_dir = _get_legacy_app_data_dir()

    # If unified path IS the legacy path, nothing to migrate
    if os.path.normpath(app_data_dir) == os.path.normpath(legacy_dir):
        return

    # Check if we're using Electron-provided path (unified directory)
    # This is detected by checking if the current path differs from legacy
    electron_provided = os.path.normpath(app_data_dir) != os.path.normpath(legacy_dir)

    if not electron_provided:
        return

    # Define flag file names (both old and new formats)
    legacy_flags = [
        ("warmup-complete", "warmup-complete"),
        ("warmup_completed", "warmup-complete"),
    ]

    migrated_any = False

    for legacy_name, new_name in legacy_flags:
        legacy_path = os.path.join(legacy_dir, legacy_name)
        new_path = os.path.join(app_data_dir, new_name)

        # Check if legacy flag exists and new location doesn't have it
        if os.path.exists(legacy_path) and not os.path.exists(new_path):
            try:
                # Read legacy flag content
                with open(legacy_path, "r", encoding="utf-8") as f:
                    content = f.read()

                # Write to new location (atomic write using temp file)
                temp_path = new_path + ".tmp"
                with open(temp_path, "w", encoding="utf-8") as f:
                    f.write(content)
                    f.flush()
                    os.fsync(f.fileno())

                # Atomic rename
                os.replace(temp_path, new_path)

                logger.info(
                    f"Migrated startup state: {legacy_name} from legacy location "
                    f"({legacy_dir}) to unified directory ({app_data_dir})"
                )
                migrated_any = True

                # Note: We intentionally do NOT remove the legacy file
                # This preserves rollback safety - if user rolls back to old
                # version, their warmup state is still intact

            except Exception as e:
                logger.warning(
                    f"Failed to migrate legacy startup state ({legacy_name}): {e}. "
                    f"Warmup will proceed normally if needed."
                )

    if migrated_any:
        logger.info(
            "Legacy startup state migration completed (rollback-safe: old files preserved)"
        )


# Run migration after logger is initialized
_migrate_legacy_startup_state()

# Issue #15: gap (seconds) after which a transcription starts a new session
_TRANSCRIPTION_SESSION_GAP_SECONDS = 2.0

# Global variables for model/processor
_model = None  # type: Optional[Any]  # Will be openvino.CompiledModel or Any
_last_transcript = ""
_last_audio_tail = None
# Vocabulary cache
_user_vocab_cache = None
_user_vocab_mtime = 0
_user_vocab_path = None
_vocab_regex_cache: dict = {}  # Pre-compiled patterns keyed by lowercased wrong term
# Abbreviations cache (issue #15: mtime+size keyed per the issue design)
_abbreviations_cache = None  # type: Optional[Dict[str, str]]
_abbreviations_mtime = 0.0
_abbreviations_size = -1
# Transcription session tracking (issue #15: audio-tail session boundary)
_last_transcription_activity = None  # type: Optional[float]
# Operator-facing metrics emission throttle (issue #15)
_last_metrics_emit = None  # type: Optional[float]


def _is_new_transcription_session(now: Optional[float] = None) -> bool:
    """Return True when this transcription starts a new session (issue #15).

    A session boundary is the first transcription ever (e.g. the first request
    after ready) or a gap of more than _TRANSCRIPTION_SESSION_GAP_SECONDS
    since the previous transcription request. Records the arrival time either
    way; transcribe() resets _last_audio_tail on a True return so audio from
    a previous dictation session never bleeds into the next transcript.
    """
    global _last_transcription_activity
    if now is None:
        now = time.time()
    last = _last_transcription_activity
    _last_transcription_activity = now
    return last is None or (now - last) > _TRANSCRIPTION_SESSION_GAP_SECONDS

# ── Phase 1: Medical spell checker ────────────────────────────────────────────
_symspell = None  # SymSpell instance, or False (load failed/unavailable)

# ── Voice Activity Detection (Silero VAD via sherpa-onnx) ─────────────────────
_vad = None  # VoiceActivityDetector instance, or False (unavailable)


# ── Task 3.4: Audio File Cache Management ─────────────────────────────────────
class AudioCache:
    """Manages in-memory audio buffer cache with size limits to prevent memory leaks.
    Provides LRU-style eviction when cache exceeds configured size limit.
    """

    _cache: Dict[str, np.ndarray] = {}
    _max_size_mb = 100.0  # Maximum cache size in MB (default)
    _current_size_mb = 0.0  # Current cache size in MB

    @classmethod
    def get_cache(cls, key: str) -> Optional[np.ndarray]:
        """Retrieve cached audio buffer.
        Args:
            key: Cache key (typically audio file path or identifier)
        Returns:
            Cached audio buffer or None if not found
        """
        if key in cls._cache:
            # Update access time for LRU tracking (not implemented in simple version)
            cls._cache.move_to_end(key)
            logger.debug(f"[CACHE] Audio cache HIT: {key}")
            MetricsCollector.record_cache_hit()
            return cls._cache[key]
        else:
            logger.debug(f"[CACHE] Audio cache MISS: {key}")
            MetricsCollector.record_cache_miss()
            return None

    @classmethod
    def set_cache(cls, key: str, audio_buffer: np.ndarray) -> bool:
        """Cache audio buffer with automatic eviction if needed.
        Args:
            key: Cache key (typically audio file path or identifier)
            audio_buffer: Audio buffer to cache (numpy array)
        Returns:
            True if caching succeeded, False if cache is full
        """
        # ── Task 3.5: Track resource for memory leak detection ─────────────────
        buffer_size_mb = audio_buffer.nbytes / (1024 * 1024)
        handle = CleanupManager.track_resource("audio_buffer", key, buffer_size_mb)
        try:
            # Calculate buffer size in MB
            buffer_size_mb = audio_buffer.nbytes / (1024 * 1024)

            # Check if adding this would exceed max size
            if cls._current_size_mb + buffer_size_mb > cls._max_size_mb:
                logger.warning(
                    f"[CACHE] Audio cache full: "
                    f"({cls._current_size_mb:.2f}MB + {buffer_size_mb:.2f}MB > "
                    f"{cls._max_size_mb:.2f}MB), evicting least recently used"
                )
                # Evict one item to make room
                if cls._cache:
                    # In a full LRU implementation, we'd remove the oldest item
                    # For simplicity, remove one arbitrary item
                    oldest_key = next(iter(cls._cache))
                    cls._remove_from_cache(oldest_key)

            # Add to cache
            cls._cache[key] = audio_buffer
            cls._current_size_mb += buffer_size_mb
            logger.debug(
                f"[CACHE] Audio cache SET: {key} ({buffer_size_mb:.2f}MB), "
                f"total: {cls._current_size_mb:.2f}MB"
            )
            MetricsCollector.record_cache_hit()
            return True
        except Exception as e:
            logger.error(f"[CACHE] Failed to cache audio: {e}")
            return False

    @classmethod
    def _remove_from_cache(cls, key: str) -> bool:
        """Remove item from cache.
        Args:
            key: Cache key to remove
        Returns:
            True if removal succeeded
        """
        try:
            if key in cls._cache:
                buffer = cls._cache[key]
                buffer_size_mb = buffer.nbytes / (1024 * 1024)
                # ── Task 3.5: Untrack resource ─────────────────────────────────────
                CleanupManager.untrack_resource(key)
                del cls._cache[key]
                cls._current_size_mb -= buffer_size_mb
                logger.debug(
                    f"[CACHE] Audio cache REMOVE: {key} ({buffer_size_mb:.2f}MB)"
                )
                return True
            return False
        except Exception as e:
            logger.error(f"[CACHE] Failed to remove from cache: {e}")
            return False

    @classmethod
    def clear_cache(cls) -> None:
        """Clear all cached audio buffers and untrack resources."""
        logger.info(f"[CACHE] Clearing audio cache ({len(cls._cache)} items)")
        count = 0
        for key in list(cls._cache.keys()):
            if cls._remove_from_cache(key):
                count += 1
        logger.info(f"[CACHE] Audio cache cleared ({count} items removed)")

    @classmethod
    def get_stats(cls) -> Dict[str, Any]:
        """Get current cache statistics.
        Returns:
            Dictionary with cache stats
        """
        return {
            "size_mb": round(cls._current_size_mb, 2),
            "max_size_mb": round(cls._max_size_mb, 2),
            "item_count": len(cls._cache),
            "cache_hit_rate": MetricsCollector.get_stats()["cache_hit_rate"],
        }

    @classmethod
    def set_max_size(cls, max_size_mb: float) -> None:
        """Set maximum cache size.
        Args:
            max_size_mb: Maximum cache size in MB
        """
        if max_size_mb > 0:
            cls._max_size_mb = max_size_mb
            logger.info(f"[CACHE] Audio cache max size set to {max_size_mb}MB")
        else:
            logger.warning("[CACHE] Invalid max size, keeping current setting")


# ── Task 3.5: Model Cache Management ─────────────────────────────────────────
class ModelCache:
    """Manages model instance cache with LRU eviction policy.
    Prevents loading the same model multiple times by caching compiled models.
    """

    _cache: Dict[str, Any] = {}
    _max_size_mb = 500.0  # Maximum cache size in MB (default)
    _current_size_mb = 0.0  # Current cache size in MB
    _access_times: Dict[str, float] = {}  # Track last access time for LRU

    @classmethod
    def get_model(cls, model_key: str) -> Optional[Any]:
        """Retrieve cached model.
        Args:
            model_key: Cache key (typically model directory path or identifier)
        Returns:
            Cached model or None if not found
        """
        if model_key in cls._cache:
            # Update access time
            cls._access_times[model_key] = time.time()
            logger.debug(f"[CACHE] Model cache HIT: {model_key}")
            MetricsCollector.record_cache_hit()
            return cls._cache[model_key]
        else:
            logger.debug(f"[CACHE] Model cache MISS: {model_key}")
            MetricsCollector.record_cache_miss()
            return None

    @classmethod
    def set_model(cls, model_key: str, model: Any, size_mb: float) -> bool:
        """Cache model with automatic eviction if needed.
        Args:
            model_key: Cache key (typically model directory path or identifier)
            model: Model instance to cache
            size_mb: Size of model in MB
        Returns:
            True if caching succeeded, False if cache is full
        """
        try:
            # Check if adding this would exceed max size
            if cls._current_size_mb + size_mb > cls._max_size_mb:
                logger.warning(
                    f"[CACHE] Model cache full: "
                    f"({cls._current_size_mb:.2f}MB + {size_mb:.2f}MB > "
                    f"{cls._max_size_mb:.2f}MB), evicting least recently used"
                )
                # Evict LRU items until we have room
                while cls._current_size_mb + size_mb > cls._max_size_mb and cls._cache:
                    cls._evict_lru_item()

            # Add to cache
            cls._cache[model_key] = model
            cls._current_size_mb += size_mb
            cls._access_times[model_key] = time.time()
            logger.info(
                f"[CACHE] Model cache SET: {model_key} ({size_mb:.2f}MB), "
                f"total: {cls._current_size_mb:.2f}MB"
            )
            MetricsCollector.record_cache_hit()
            return True
        except Exception as e:
            logger.error(f"[CACHE] Failed to cache model: {e}")
            return False

    @classmethod
    def _evict_lru_item(cls) -> None:
        """Evict the least recently used item from cache."""
        if not cls._cache:
            return

        # Find LRU item (oldest access time)
        lru_key = min(cls._access_times.keys(), key=lambda k: cls._access_times[k])
        if lru_key in cls._cache:
            # Estimate model size (this is approximate)
            # In production, you'd want to track exact size on set
            estimated_size_mb = 50.0  # Default estimate
            logger.debug(f"[CACHE] Evicting LRU model: {lru_key}")

            # Note: We can't easily remove the model here because it's an OpenVINO
            # CompiledModel which requires cleanup. For now, we'll just mark it
            # as stale and let the GC handle it on next cache clear
            del cls._cache[lru_key]
            del cls._access_times[lru_key]
            cls._current_size_mb -= estimated_size_mb

    @classmethod
    def clear_cache(cls) -> None:
        """Clear all cached models."""
        logger.info(f"[CACHE] Clearing model cache ({len(cls._cache)} items)")
        count = 0
        for key in list(cls._cache.keys()):
            # Log that we're evicting the model (but won't explicitly delete)
            # because OpenVINO models need special cleanup
            logger.debug(f"[CACHE] Model cache EVICT: {key}")
            count += 1
        cls._cache.clear()
        cls._access_times.clear()
        cls._current_size_mb = 0.0
        logger.info(f"[CACHE] Model cache cleared ({count} items evicted)")

    @classmethod
    def get_stats(cls) -> Dict[str, Any]:
        """Get current cache statistics.
        Returns:
            Dictionary with cache stats
        """
        return {
            "size_mb": round(cls._current_size_mb, 2),
            "max_size_mb": round(cls._max_size_mb, 2),
            "item_count": len(cls._cache),
            "cache_hit_rate": MetricsCollector.get_stats()["cache_hit_rate"],
        }

    @classmethod
    def set_max_size(cls, max_size_mb: float) -> None:
        """Set maximum cache size.
        Args:
            max_size_mb: Maximum cache size in MB
        """
        if max_size_mb > 0:
            cls._max_size_mb = max_size_mb
            logger.info(f"[CACHE] Model cache max size set to {max_size_mb}MB")
        else:
            logger.warning("[CACHE] Invalid max size, keeping current setting")


# Worker startup time for uptime tracking
_worker_start_time = None


# ── Task 3.6: Cleanup Lifecycle Hooks ───────────────────────────────────────
class CleanupManager:
    """Manages cleanup lifecycle hooks for resources.
    Provides hooks for resource cleanup to prevent memory leaks
    and ensure proper shutdown of all resources.
    """

    _cleanup_hooks: List[Callable[[], None]] = []
    _is_closing = False
    # Track resources for leak detection
    _tracked_resources: Dict[str, Dict[str, Any]] = {}
    _resource_creation_times: Dict[str, float] = {}

    @classmethod
    def register_hook(cls, func: Callable[[], None]) -> None:
        """Register a cleanup hook to be called on shutdown.
        Args:
            func: Function to call during cleanup (takes no arguments)
        """
        cls._cleanup_hooks.append(func)
        logger.debug(f"Registered cleanup hook: {func.__name__}")

    @classmethod
    def execute_hooks(cls) -> None:
        """Execute all registered cleanup hooks in order.
        Logs errors but doesn't raise exceptions to prevent
        shutdown from failing due to one bad hook.
        """
        if cls._is_closing:
            return
        cls._is_closing = True
        logger.info(f"Executing {len(cls._cleanup_hooks)} cleanup hooks...")
        for i, hook in enumerate(cls._cleanup_hooks, 1):
            try:
                hook()
                logger.debug(
                    f"Cleanup hook {i}/{len(cls._cleanup_hooks)} completed: {hook.__name__}"
                )
            except Exception as e:
                logger.error(f"Cleanup hook {i}/{len(cls._cleanup_hooks)} failed: {e}")
        logger.info("Cleanup hooks completed")

    @classmethod
    def track_resource(
        cls, resource_type: str, resource_id: str, size_mb: float = 0.0
    ) -> str:
        """Track a resource for cleanup and leak detection.
        Args:
            resource_type: Type of resource (e.g., "audio_buffer", "model")
            resource_id: Unique identifier for the resource
            size_mb: Approximate memory size in MB
        Returns:
            Resource handle for later tracking
        """
        resource_key = f"{resource_type}:{resource_id}"
        cls._tracked_resources[resource_key] = {
            "type": resource_type,
            "id": resource_id,
            "size_mb": size_mb,
            "created_at": time.time(),
        }
        cls._resource_creation_times[resource_key] = time.time()
        logger.debug(f"Tracked resource: {resource_key} ({size_mb:.2f}MB)")
        return resource_key

    @classmethod
    def untrack_resource(cls, resource_handle: str) -> None:
        """Untrack a resource, removing it from tracking.
        Args:
            resource_handle: Resource handle returned by track_resource
        """
        if resource_handle in cls._tracked_resources:
            del cls._tracked_resources[resource_handle]
            del cls._resource_creation_times[resource_handle]
            logger.debug(f"Untracked resource: {resource_handle}")

    @classmethod
    def report_memory_leaks(cls) -> Dict[str, Any]:
        """Report on potential memory leaks by checking tracked resources.
        Returns:
            Dictionary with leak detection results
        """
        current_time = time.time()
        leaked_resources = []
        for resource_key, resource_info in cls._tracked_resources.items():
            age = current_time - resource_info["created_at"]
            if age > 60.0:  # Mark as leaked if resource exists for > 60 seconds
                leaked_resources.append(
                    {
                        "key": resource_key,
                        "type": resource_info["type"],
                        "age_seconds": round(age, 2),
                        "size_mb": round(resource_info["size_mb"], 2),
                    }
                )
        return {
            "total_tracked": len(cls._tracked_resources),
            "potential_leaks": len(leaked_resources),
            "leaked_resources": leaked_resources,
        }

    @classmethod
    def clear_tracking(cls) -> None:
        """Clear all resource tracking (useful after cleanup)."""
        cls._tracked_resources.clear()
        cls._resource_creation_times.clear()
        logger.debug("Cleared all resource tracking")


# ── Task 3.10: Metrics Observability ────────────────────────────────────────
class MetricsCollector:
    """Collects and tracks performance metrics.
    Provides metrics for inference performance, memory usage,
    and system resource utilization.
    """

    # Inference metrics
    _inference_count = 0
    _total_latency_ms = 0
    _errors_count = 0
    # Cache metrics
    _cache_hits = 0
    _cache_misses = 0
    # Memory metrics
    _peak_memory_mb = 0
    _current_memory_mb = 0

    @classmethod
    def record_inference(cls, latency_ms: int, success: bool = True) -> None:
        """Record an inference operation.
        Args:
            latency_ms: Inference latency in milliseconds
            success: Whether the inference succeeded
        """
        cls._inference_count += 1
        cls._total_latency_ms += latency_ms
        if not success:
            cls._errors_count += 1
        # Log metrics every 100 inferences
        if cls._inference_count % 100 == 0:
            cls._log_metrics()

    @classmethod
    def record_cache_hit(cls) -> None:
        """Record a cache hit."""
        cls._cache_hits += 1

    @classmethod
    def record_cache_miss(cls) -> None:
        """Record a cache miss."""
        cls._cache_misses += 1

    @classmethod
    def record_memory(cls, current_memory_mb: float) -> None:
        """Record current memory usage.
        Args:
            current_memory_mb: Current memory usage in MB
        """
        cls._current_memory_mb = current_memory_mb
        if current_memory_mb > cls._peak_memory_mb:
            cls._peak_memory_mb = current_memory_mb

    @classmethod
    def get_stats(cls) -> Dict[str, Any]:
        """Get current metrics statistics.
        Returns:
            Dictionary of metrics
        """
        avg_latency = (
            cls._total_latency_ms / cls._inference_count
            if cls._inference_count > 0
            else 0
        )
        cache_hit_rate = (
            cls._cache_hits / (cls._cache_hits + cls._cache_misses)
            if (cls._cache_hits + cls._cache_misses) > 0
            else 0
        )
        return {
            "inference_count": cls._inference_count,
            "total_latency_ms": cls._total_latency_ms,
            "average_latency_ms": avg_latency,
            "errors_count": cls._errors_count,
            "cache_hits": cls._cache_hits,
            "cache_misses": cls._cache_misses,
            "cache_hit_rate": cache_hit_rate,
            "current_memory_mb": round(cls._current_memory_mb, 2),
            "peak_memory_mb": round(cls._peak_memory_mb, 2),
        }

    @classmethod
    def _log_metrics(cls) -> None:
        """Log metrics to logger."""
        stats = cls.get_stats()
        logger.info(
            f"Metrics — Inferences: {stats['inference_count']}, "
            f"Avg Latency: {stats['average_latency_ms']:.2f}ms, "
            f"Errors: {stats['errors_count']}, "
            f"Cache Hit Rate: {stats['cache_hit_rate']:.2%}, "
            f"Memory: {stats['current_memory_mb']:.2f}MB / {stats['peak_memory_mb']:.2f}MB"
        )

    @classmethod
    def reset(cls) -> None:
        """Reset all metrics to zero."""
        cls._inference_count = 0
        cls._total_latency_ms = 0
        cls._errors_count = 0
        cls._cache_hits = 0
        cls._cache_misses = 0
        cls._peak_memory_mb = 0
        cls._current_memory_mb = 0
        logger.info("Metrics reset")


# OpenVINO configuration presets
OV_CONFIG_TUNED = {
    "PERFORMANCE_HINT": "LATENCY",
    "NUM_STREAMS": "1",
    "INFERENCE_NUM_THREADS": "4",
    "CPU_THREADS_NUM": "2",
    "COMPILATION_NUM_THREADS": "2",
    "AFFINITY": "NONE",
}
OV_CONFIG_BASELINE = {
    "PERFORMANCE_HINT": "LATENCY",
    "NUM_STREAMS": "1",
    "INFERENCE_NUM_THREADS": "2",
    "CPU_THREADS_NUM": "1",
    "COMPILATION_NUM_THREADS": "1",
    "AFFINITY": "NONE",
}
# Constants
MODEL_ID = "medasr-openvino"
MODEL_DIR = Path(__file__).parent.parent / "data" / "models" / "medasr-openvino"
SHERPA_MODEL_DIR = Path(__file__).parent.parent / "data" / "models" / "medasr-onnx"
ABBREV_PATH = (
    Path(__file__).parent.parent / "data" / "vocabulary" / "abbreviations.json"
)
HOTWORDS_PATH = Path(__file__).parent.parent / "data" / "vocabulary" / "hotwords.txt"
VAD_MODEL_PATH = (
    Path(__file__).parent.parent / "data" / "models" / "silero-vad" / "silero_vad.onnx"
)
# LASR-CTC model globals (OpenVINO backend)
_tokenizer = None
_mel_filter_bank = None
# sherpa-onnx recognizer global (sherpa backend)
_recognizer = None
_model_needs_attention_mask = False
# Security limits for user vocabulary
MAX_TERM_LENGTH = 80
MAX_CORRECTIONS = 128


# ── Task 3.7: Comprehensive Error Handling ────────────────────────────────────
class ErrorTracker:
    """Track and manage error statistics for observability."""

    _error_counts: Dict[str, int] = {}
    _last_errors: List[str] = []
    _max_errors_to_store = 100

    @classmethod
    def record_error(
        cls, error_type: str, error_msg: str, code: str = "UNKNOWN_ERROR"
    ) -> None:
        """Record an error for tracking and observability.
        Args:
            error_type: Type/category of error (e.g., "INFERENCE", "MODEL_LOAD", "AUDIO")
            error_msg: Human-readable error message
            code: Machine-readable error code
        """
        cls._error_counts[error_type] = cls._error_counts.get(error_type, 0) + 1
        error_record = {
            "type": error_type,
            "msg": error_msg[:500],
            "code": code,
        }  # Truncate long messages
        cls._last_errors.append(error_record)
        if len(cls._last_errors) > cls._max_errors_to_store:
            cls._last_errors.pop(0)
        logger.error(f"[ERROR] {error_type}: {error_msg[:200]}")

    @classmethod
    def get_stats(cls) -> Dict[str, Any]:
        """Get error statistics.
        Returns:
            Dictionary with error counts and recent errors
        """
        return {
            "total_errors": sum(cls._error_counts.values()),
            "errors_by_type": cls._error_counts.copy(),
            "recent_errors": cls._last_errors.copy(),
        }

    @classmethod
    def reset(cls) -> None:
        """Reset error tracking."""
        cls._error_counts.clear()
        cls._last_errors.clear()

    @classmethod
    def get_error_code(cls, error_type: str) -> str:
        """Get standardized error code for error type.
        Args:
            error_type: Type of error
        Returns:
            Standardized error code
        """
        error_code_map = {
            "INFERENCE": "INFERENCE_FAILED",
            "MODEL_LOAD": "MODEL_LOAD_FAILED",
            "AUDIO": "AUDIO_LOAD_FAILED",
            "TOKENIZER": "TOKENIZER_ERROR",
            "CACHE": "CACHE_ERROR",
            "IO": "IO_ERROR",
            "MEMORY": "MEMORY_ERROR",
        }
        return error_code_map.get(error_type, "UNKNOWN_ERROR")


# ── Task 3.13: Request Tracing ───────────────────────────────────────────────
class RequestTracer:
    """Trace and analyze request patterns for performance optimization.
    Provides request tracking, latency distribution, and error pattern analysis.
    """

    _request_count = 0
    _total_latency_ms = 0
    _latency_distribution: Dict[int, int] = {}  # bucket: count (bucket in ms)
    _last_requests: List[Dict[str, Any]] = []
    _max_requests_to_store = 1000

    @classmethod
    def start_request(
        cls, request_id: Optional[str] = None, action: str = "transcribe"
    ) -> str:
        """Start tracing a request.
        Args:
            request_id: Unique request identifier (auto-generated if not provided)
            action: Type of action (e.g., "transcribe", "ping", "status")
        Returns:
            Request ID for tracking
        """
        if request_id is None:
            import uuid

            request_id = str(uuid.uuid4())
        start_time = time.time()
        cls._request_count += 1
        request_info = {
            "id": request_id,
            "action": action,
            "start_time": start_time,
            "latency_ms": 0,
            "success": True,
            "error": None,
        }
        cls._last_requests.append(request_info)
        if len(cls._last_requests) > cls._max_requests_to_store:
            cls._last_requests.pop(0)
        logger.debug(f"[TRACE] Started request {request_id} ({action})")
        return request_id

    @classmethod
    def end_request(
        cls,
        request_id: str,
        latency_ms: int,
        success: bool = True,
        error: Optional[str] = None,
    ) -> None:
        """End tracing a request and record metrics.
        Args:
            request_id: Request ID from start_request
            latency_ms: Request latency in milliseconds
            success: Whether the request succeeded
            error: Error message if failed
        """
        # Find and update request
        for req in cls._last_requests:
            if req["id"] == request_id:
                req["latency_ms"] = latency_ms
                req["success"] = success
                req["error"] = error
                break

        # Update latency distribution
        bucket_size = 100  # 100ms buckets
        bucket = (latency_ms // bucket_size) * bucket_size
        cls._latency_distribution[bucket] = cls._latency_distribution.get(bucket, 0) + 1

        # Update running totals
        cls._total_latency_ms += latency_ms

        # Log metrics every 100 requests
        if cls._request_count % 100 == 0:
            cls._log_trace_stats()

        logger.debug(
            f"[TRACE] Completed request {request_id} ({latency_ms}ms, success={success})"
        )

    @classmethod
    def record_error(cls, request_id: str, error_msg: str) -> None:
        """Record an error for a request.
        Args:
            request_id: Request ID
            error_msg: Error message
        """
        for req in cls._last_requests:
            if req["id"] == request_id:
                req["success"] = False
                req["error"] = error_msg[:500]  # Truncate long messages
                break

    @classmethod
    def get_stats(cls) -> Dict[str, Any]:
        """Get current trace statistics.
        Returns:
            Dictionary with trace metrics
        """
        avg_latency = (
            cls._total_latency_ms / cls._request_count if cls._request_count > 0 else 0
        )
        p50 = cls._get_percentile(50)
        p95 = cls._get_percentile(95)
        p99 = cls._get_percentile(99)

        return {
            "total_requests": cls._request_count,
            "total_latency_ms": cls._total_latency_ms,
            "average_latency_ms": round(avg_latency, 2),
            "p50_latency_ms": round(p50, 2),
            "p95_latency_ms": round(p95, 2),
            "p99_latency_ms": round(p99, 2),
            "latency_distribution": cls._latency_distribution,
            "recent_requests": cls._last_requests[-50:],  # Last 50 requests
        }

    @classmethod
    def _get_percentile(cls, percentile: int) -> int:
        """Calculate latency percentile.
        Args:
            percentile: Percentile to calculate (50, 95, or 99)
        Returns:
            Latency in milliseconds at percentile
        """
        if cls._request_count == 0:
            return 0

        latencies = []
        for req in cls._last_requests:
            if req["latency_ms"] > 0:
                latencies.append(req["latency_ms"])

        if not latencies:
            return 0

        latencies.sort()
        # Use numpy for accurate percentile calculation (avoids off-by-one truncation errors)
        import numpy as np

        return int(np.percentile(latencies, percentile, method="linear"))

    @classmethod
    def _log_trace_stats(cls) -> None:
        """Log trace statistics to logger."""
        stats = cls.get_stats()
        logger.info(
            f"Trace — Requests: {stats['total_requests']}, "
            f"Avg Latency: {stats['average_latency_ms']:.2f}ms, "
            f"P95: {stats['p95_latency_ms']:.2f}ms, "
            f"P99: {stats['p99_latency_ms']:.2f}ms"
        )


# ── Task 3.7: Structured Error Response Helper ────────────────────────────────
def create_error_response(
    error_msg: str, error_type: str = "INFERENCE", code: Optional[str] = None
) -> Dict[str, Any]:
    """Create a structured error response for API callers.
    Args:
        error_msg: Human-readable error message
        error_type: Type/category of error
        code: Custom error code (or None to auto-generate)
    Returns:
        Dict with error details following contract format
    """
    if code is None:
        code = ErrorTracker.get_error_code(error_type)
    ErrorTracker.record_error(error_type, error_msg, code)
    return {"error": error_msg, "code": code, "error_type": error_type}


def _build_mel_filter_bank(sr=16000, n_fft=512, n_mels=128, fmin=0.0, fmax=8000.0):
    """Build a mel-frequency filter bank using pure NumPy (no librosa).
    Args:
        sr: Sample rate (default 16000 Hz)
        n_fft: FFT size (default 512)
        n_mels: Number of mel bins (default 128)
        fmin: Minimum frequency (default 0 Hz)
        fmax: Maximum frequency (default 8000 Hz)
    Returns:
        fb: Mel filter bank array of shape (n_mels, n_fft//2+1)
    """

    def hz_to_mel(f):
        return 2595.0 * np.log10(1.0 + f / 700.0)

    def mel_to_hz(m):
        return 700.0 * (10.0 ** (m / 2595.0) - 1.0)

    mel_min = hz_to_mel(fmin)
    mel_max = hz_to_mel(fmax)
    mel_points = np.linspace(mel_min, mel_max, n_mels + 2)
    hz_points = mel_to_hz(mel_points)
    bin_points = np.floor((n_fft + 1) * hz_points / sr).astype(int)
    n_freqs = n_fft // 2 + 1
    fb = np.zeros((n_mels, n_freqs), dtype=np.float32)
    for m in range(1, n_mels + 1):
        f_m_minus = bin_points[m - 1]
        f_m = bin_points[m]
        f_m_plus = bin_points[m + 1]
        for k in range(f_m_minus, f_m):
            if f_m != f_m_minus:
                fb[m - 1, k] = (k - f_m_minus) / (f_m - f_m_minus)
        for k in range(f_m, f_m_plus):
            if f_m_plus != f_m:
                fb[m - 1, k] = (f_m_plus - k) / (f_m_plus - f_m)
    return fb


class TranscriptionPathOutsideSandbox(ValueError):
    """Audio path resolves outside the permitted userData/temp_audio sandbox."""

    code = "PATH_OUTSIDE_SANDBOX"


def _get_temp_audio_base() -> Path:
    """Containment base for transcription audio paths.

    app_data_dir is resolved ONCE at import time from ELECTRON_USER_DATA_PATH
    (main sets it per spawn, index.ts), so this snapshot is stable for the
    worker process lifetime. Raises ValueError (misconfiguration = fail
    closed) if no validated base is available.
    """
    if not app_data_dir:
        raise ValueError("temp_audio base unavailable: no validated application data directory")
    return Path(app_data_dir) / "temp_audio"


def _ensure_temp_audio_base() -> Path:
    """Create (worker-owned, issue #12) the temp_audio containment base.

    Under protocol v2 the main process writes no temp WAV files; this worker
    owns the directory lifecycle (create at startup, sweep at shutdown)."""
    base = _get_temp_audio_base()
    base.mkdir(parents=True, exist_ok=True)
    return base


def _sweep_temp_audio() -> int:
    """Remove leftover transcription audio files from temp_audio (PHI hygiene).

    Deletes regular files directly inside the base; directories, symlinks and
    reparse points are skipped. Returns the number of files removed."""
    removed = 0
    try:
        base = _get_temp_audio_base()
    except ValueError:
        return 0
    if not base.is_dir():
        return 0
    for entry in base.iterdir():
        try:
            if entry.is_symlink() or not entry.is_file():
                continue
            entry.unlink()
            removed += 1
        except OSError as e:
            logger.debug(f"temp_audio sweep skipped {entry}: {e}")
    return removed


atexit.register(_sweep_temp_audio)


def _resolve_transcription_audio_path(audio_path: str) -> str:
    """Validate and resolve a transcription audio_path (containment rule).

    - Rejects null bytes, paths >= 4096 chars, and '..' traversal.
    - Absolute paths (including UNC) are accepted ONLY when they resolve
      inside the userData temp_audio base; anything else raises
      TranscriptionPathOutsideSandbox (symlink-escape safe: resolve() first,
      then relative_to, mirroring get_user_vocab_path).
    - Relative paths must be plain (no Windows drive hints like 'C:name', no
      leading backslash) and resolve against the temp_audio base.
    """
    if "\x00" in audio_path:
        raise ValueError("audio_path contains invalid characters")
    if len(audio_path) >= 4096:
        raise ValueError("audio_path too long")
    if ".." in audio_path:
        raise ValueError("audio_path contains invalid characters")
    # Per-component length cap (matches Windows MAX_COMPONENT = 255 and most
    # POSIX filesystems' NAME_MAX 255); long filenames inside the base can
    # still bypass the 4096 total-length cap.
    for component in audio_path.replace("/", os.sep).split(os.sep):
        if len(component) > 255:
            raise ValueError("audio_path contains invalid characters")

    try:
        base_resolved = _get_temp_audio_base().resolve()
    except (OSError, RuntimeError, ValueError):
        # Fallback path could not be resolved (filesystem error or symlink
        # loop, which raises RuntimeError on Python 3.10-3.12). Fail closed.
        raise TranscriptionPathOutsideSandbox(
            f"audio_path is outside the permitted sandbox: {audio_path}"
        )

    # Use Windows path syntax classification on every platform so UNC paths
    # and drive-hint relatives (e.g. "C:foo.wav", "\\server\share\x") are
    # recognized everywhere - not only on Windows where os.path.isabs and
    # os.path.splitdrive happen to do the right thing.
    is_absolute_any_platform = ntpath.isabs(audio_path)
    drive, _path = ntpath.splitdrive(audio_path)
    looks_like_windows_path = bool(drive) or audio_path.startswith("\\") or audio_path.startswith("/")

    if is_absolute_any_platform:
        try:
            candidate = Path(audio_path)
            candidate_resolved = candidate.resolve()
        except (OSError, RuntimeError):
            # Path.resolve() can raise OSError on permission errors and
            # RuntimeError on symlink loops (Python 3.10-3.12).
            raise TranscriptionPathOutsideSandbox(
                f"audio_path is outside the permitted sandbox: {audio_path}"
            )
    else:
        # Relative input: reject Windows-syntax shapes deterministically
        # (splitdrive('C:foo.wav') == 'C:' via ntpath on any platform).
        if looks_like_windows_path:
            raise ValueError("audio_path contains invalid characters")
        candidate = base_resolved / audio_path
        try:
            candidate_resolved = candidate.resolve()
        except (OSError, RuntimeError):
            raise TranscriptionPathOutsideSandbox(
                f"audio_path is outside the permitted sandbox: {audio_path}"
            )

    # Unconditional containment AFTER resolve: catches symlink/junction
    # escapes from inside temp_audio on both the absolute and relative
    # branches (mirrors get_user_vocab_path).
    try:
        candidate_resolved.relative_to(base_resolved)
    except ValueError:
        raise TranscriptionPathOutsideSandbox(
            f"audio_path is outside the permitted sandbox: {audio_path}"
        )
    return str(candidate_resolved)


def validate_transcription_request(request):
    """Validate transcription request schema."""
    if not isinstance(request, dict):
        raise ValueError("Request is not a JSON object")
    if "audio_path" not in request:
        raise ValueError("Missing required field: audio_path")
    if not isinstance(request["audio_path"], str) or not request["audio_path"].strip():
        raise ValueError("audio_path must be a non-empty string")

    # Containment validation (issue #11): absolute paths are accepted only
    # inside the userData/temp_audio base; traversal, null bytes, and
    # oversized paths are rejected.
    _resolve_transcription_audio_path(request["audio_path"])

    return True


def extract_mel_features(
    audio: np.ndarray, output_buffer: Optional[np.ndarray] = None
) -> np.ndarray:
    """Extract mel-frequency features from raw audio using scipy.signal.
    Args:
        audio: Raw audio samples (1D numpy array, 16-bit PCM or float32)
        output_buffer: Optional buffer to write results into instead of allocating a new array.
    Returns:
        mel_log: Log mel-spectrogram of shape (1, T, 128)
    """
    global _mel_filter_bank
    if _mel_filter_bank is None:
        _mel_filter_bank = _build_mel_filter_bank()
    # Compute STFT: (n_fft, T)
    _, _, Z = _sps.stft(
        audio,
        fs=16000,
        nperseg=400,
        noverlap=240,
        nfft=512,
        boundary="constant",
        padded=False,
    )
    # Magnitude spectrum: (257, T)
    mag = np.abs(Z)
    # Apply mel filter bank: (128, T)
    mel_spec = _mel_filter_bank @ mag
    # Log scale with floor: (128, T)
    log_mel = np.log(np.clip(mel_spec, 1e-10, None))
    # Transpose to (T, 128), add batch dimension, and ensure float32: (1, T, 128)
    result = log_mel.T[np.newaxis, :, :].astype(np.float32)
    if output_buffer is not None:
        # Write result into provided buffer
        output_buffer[:] = result
        return output_buffer
    else:
        return result


def ctc_greedy_decode(logits: Any, tokenizer: Any) -> Tuple[str, float]:
    """Greedy CTC decoder with optimized confidence estimation.
    Args:
        logits: Raw logits from model (can be ndarray or OVDict)
        tokenizer: PreTrainedTokenizerFast for decoding token IDs
    Returns:
        Tuple of (text: str, confidence: float) decoded text and average confidence score
    Raises:
        TypeError: If tokenizer is not provided
    """
    # Handle both ndarray and OVDict return types
    if hasattr(logits, "data"):
        arr = logits.data
    else:
        arr = logits
    # Validate input
    if arr is None:
        logger.error("CTC decode: logits is None")
        return ("", 0.0)
    # Extract batch 0, shape (T, vocab_size)
    if isinstance(arr, np.ndarray):
        if arr.ndim == 3 and arr.shape[0] == 1:
            arr = arr[0]
        elif arr.ndim != 2:
            logger.error(f"CTC decode: Unexpected logits shape {arr.shape}")
            return ("", 0.0)
    else:
        # Handle list or other types
        if len(arr) == 1:
            arr = arr[0]
        elif not isinstance(arr, (list, tuple)) or len(arr) == 0:
            logger.error("CTC decode: Empty logits array")
            return ("", 0.0)
    # Empty array validation
    if arr.size == 0 or len(arr) == 0:
        return ("", 0.0)
    # Use np.amax for clarity instead of arr.max(axis=-1)
    max_probs = np.amax(arr, axis=-1)
    # Use np.argmax for token selection instead of softmax loop
    ids = arr.argmax(axis=-1)  # (T,)
    # CTC greedy decode: remove consecutive duplicates and blanks (id=0)
    prev = None
    tokens = []
    non_blank_positions = []  # Track non-blank positions for confidence calculation
    for i, id_val in enumerate(ids):
        if id_val == 0 or id_val == prev:
            prev = id_val
            continue
        tokens.append(int(id_val))
        prev = id_val
        if id_val != 0:  # Only track non-blank positions
            non_blank_positions.append(i)
    # Early exit: if no non-blank tokens remain after decoding, return empty string
    if not tokens:
        return ("", 0.0)
    # Decode token IDs to text
    text = tokenizer.decode(tokens, skip_special_tokens=True).strip()
    # Compute confidence from max probabilities without forming full softmax matrix
    if non_blank_positions:  # Check if we have non-blank positions
        # Use max probs directly, no need to compute full softmax
        confidence = float(max_probs[non_blank_positions].mean())
    else:
        confidence = 0.0
    return text, confidence


def get_user_vocab_path() -> Path:
    """Get the path to user_vocab.json, checking multiple first-party locations.
    Uses path resolution and prefix validation to prevent directory traversal attacks.
    Only considers paths within known safe base directories.

    Returns:
        Path to user_vocab.json file
    """
    global _user_vocab_path
    if _user_vocab_path and _user_vocab_path.exists():
        return _user_vocab_path
    # Define safe base directories (prefixes) and their corresponding candidate paths
    # Each tuple: (base_prefix, candidate_path_relative_to_prefix)
    candidate_configs = []
    # Windows: APPDATA\radiology-electron
    appdata = os.getenv("APPDATA")
    if appdata:
        base = Path(appdata).resolve()
        candidate = base / "radiology-electron" / "user_vocab.json"
        candidate_configs.append((base, candidate))
    # Cross-platform: ~/.config/radiology-electron (Unix) or ~/radiology-electron (Windows)
    home = os.path.expanduser("~")
    if home and home != "~":  # expanduser returns "~" if it can't resolve
        if os.name == "nt":  # Windows
            base = Path(home).resolve()
            candidate = base / "radiology-electron" / "user_vocab.json"
        else:  # Unix/POSIX
            base = Path(home).resolve() / ".config"
            candidate = base / "radiology-electron" / "user_vocab.json"
        candidate_configs.append((base, candidate))
    # Development: project/userData (relative to this file)
    try:
        project_base = (Path(__file__).parent.parent.parent / "userData").resolve()
        candidate_configs.append((project_base, project_base / "user_vocab.json"))
    except (OSError, ValueError):
        pass
    # Validate each candidate path to ensure it stays within its base prefix
    for base_prefix, candidate_path in candidate_configs:
        try:
            # Resolve the candidate path to its absolute, canonical form
            resolved_path = candidate_path.resolve()
            # Security check: ensure resolved path is still under the base prefix
            # This prevents path traversal attacks (e.g., via symlinks or .. sequences)
            try:
                resolved_path.relative_to(base_prefix)
            except ValueError:
                logger.warning(
                    f"Path traversal detected for {candidate_path} - resolved to {resolved_path} which is outside {base_prefix}"
                )
                continue
            if resolved_path.exists():
                _user_vocab_path = resolved_path
                logger.info(f"Found user_vocab.json at: {resolved_path}")
                return resolved_path
        except (OSError, ValueError) as e:
            logger.debug(f"Could not resolve path {candidate_path}: {e}")
            continue
    # Default: use the first valid candidate config, or fallback to project/userData
    if candidate_configs:
        default_path = candidate_configs[0][1]
    else:
        # Ultimate fallback - should rarely happen
        default_path = Path.cwd() / "userData" / "user_vocab.json"
    _user_vocab_path = default_path
    return _user_vocab_path


def validate_model_files(model_dir: Path) -> None:
    """Validate required model files exist and are valid.
    Args:
        model_dir: Path to the model directory containing OpenVINO model files.
    Raises:
        RuntimeError: If required files are missing, empty, or invalid.
    """
    logger.info("Validating model files...")
    # Validate openvino_model.xml
    xml_path = model_dir / "openvino_model.xml"
    if not xml_path.is_file() or xml_path.stat().st_size == 0:
        raise RuntimeError(
            f"OpenVINO model XML file not found or empty at {xml_path}. "
            f"The model bundle is incomplete or corrupted."
        )
    logger.info(
        f"Model XML file validated: {xml_path} ({xml_path.stat().st_size} bytes)"
    )
    # Validate openvino_model.bin
    bin_path = model_dir / "openvino_model.bin"
    if not bin_path.is_file() or bin_path.stat().st_size == 0:
        raise RuntimeError(
            f"OpenVINO model BIN file not found or empty at {bin_path}. "
            f"The model bundle is incomplete or corrupted."
        )
    logger.info(
        f"Model BIN file validated: {bin_path} ({bin_path.stat().st_size} bytes)"
    )
    # Validate tokenizer.json
    tokenizer_path = model_dir / "tokenizer.json"
    if not tokenizer_path.is_file():
        raise RuntimeError(
            f"Tokenizer file not found at {tokenizer_path}. "
            f"The model bundle is incomplete."
        )
    logger.info(f"Tokenizer file found: {tokenizer_path}")
    # Verify tokenizer.json is valid JSON
    try:
        with open(tokenizer_path, "r", encoding="utf-8") as f:
            json.load(f)
        logger.info(f"Tokenizer file validated: {tokenizer_path}")
    except (json.JSONDecodeError, OSError) as e:
        raise RuntimeError(
            f"Tokenizer file is corrupted or unreadable: {tokenizer_path}. Error: {e}"
        ) from e


def _validate_model_size(model_dir: Path) -> None:
    """Validate model files have non-zero size.
    Args:
        model_dir: Path to the model directory.
    Raises:
        RuntimeError: If any required model file is empty.
    """
    xml_path = model_dir / "openvino_model.xml"
    bin_path = model_dir / "openvino_model.bin"
    xml_size = xml_path.stat().st_size if xml_path.exists() else 0
    bin_size = bin_path.stat().st_size if bin_path.exists() else 0
    logger.info(
        f"Model files: openvino_model.xml ({xml_size} bytes), openvino_model.bin ({bin_size} bytes)"
    )
    if xml_size == 0 or bin_size == 0:
        raise RuntimeError(
            f"Model files are corrupted or incomplete: "
            f"openvino_model.xml ({xml_size} bytes), openvino_model.bin ({bin_size} bytes). "
            f"Re-download the model bundle."
        )


def validate_sherpa_model_files(model_dir: Path) -> None:
    """Validate required sherpa-onnx model files exist and are non-empty.
    Args:
        model_dir: Path to the medasr-onnx model directory.
    Raises:
        RuntimeError: If model.int8.onnx or tokens.txt are missing or empty.
    """
    logger.info("Validating sherpa-onnx model files...")
    onnx_path = model_dir / "model.int8.onnx"
    if not onnx_path.is_file() or onnx_path.stat().st_size == 0:
        raise RuntimeError(
            f"sherpa-onnx model file not found or empty at {onnx_path}. "
            f"Download the MedASR ONNX bundle and extract model.int8.onnx "
            f"into {model_dir}."
        )
    logger.info(
        f"sherpa-onnx model file validated: {onnx_path} ({onnx_path.stat().st_size} bytes)"
    )
    tokens_path = model_dir / "tokens.txt"
    if not tokens_path.is_file() or tokens_path.stat().st_size == 0:
        raise RuntimeError(
            f"sherpa-onnx tokens file not found or empty at {tokens_path}. "
            f"Download the MedASR ONNX bundle and extract tokens.txt "
            f"into {model_dir}."
        )
    logger.info(
        f"sherpa-onnx tokens file validated: {tokens_path} ({tokens_path.stat().st_size} bytes)"
    )


def _write_warmup_flag() -> None:
    """Write the warmup-complete flag to app_data_dir using an atomic rename.

    Called from warmup() — the sole production call site (issue #15) — after
    successful warmup inference. warmup() checks this flag and skips re-running
    inference when it is already present for the current model.
    """
    try:
        warmup_flag_path = os.path.join(app_data_dir, "warmup-complete")
        os.makedirs(app_data_dir, mode=0o700, exist_ok=True)
        temp_path = warmup_flag_path + ".tmp"
        with open(temp_path, "w", encoding="utf-8") as f:
            f.write(f"completed at {time.strftime('%Y-%m-%d %H:%M:%S')}")
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp_path, warmup_flag_path)
        logger.info("Warmup completion flag written to %s", warmup_flag_path)
    except Exception as e:
        logger.warning("Could not write warmup flag (non-fatal): %s", e)


def compile_model(model_dir: Path, ov_config: dict, start_time: float) -> None:
    """Load and compile the OpenVINO model with CPU optimization.
    Args:
        model_dir: Path to the model directory.
        ov_config: OpenVINO compilation configuration dictionary.
        start_time: Starting timestamp for progress logging.
    Raises:
        RuntimeError: If model loading or compilation fails.
    """
    global _model, _tokenizer
    logger.info("Importing OpenVINO and Transformer libraries...")
    from openvino import Core as _OVCore
    from transformers import PreTrainedTokenizerFast

    _emit_progress(20, "AI libraries imported successfully")
    _emit_progress(30, "Loading tokenizer and compiling neural network...")
    _emit_progress(40, "Tokenizer loaded — compiling neural network...")
    _validate_model_size(model_dir)
    logger.info(f"Loading LASR tokenizer from local directory: {model_dir}...")
    # Task 3.1: Add error handling for tokenizer file loading
    tokenizer_file = model_dir / "tokenizer.json"
    if not tokenizer_file.exists():
        raise RuntimeError(
            f"Tokenizer file not found: {tokenizer_file}. "
            f"The model bundle is incomplete. Please verify the model directory contains "
            f"'tokenizer.json' file."
        )
    try:
        _tokenizer = PreTrainedTokenizerFast(tokenizer_file=str(tokenizer_file))
        logger.info(f"Tokenizer loaded successfully from {tokenizer_file}")
    except (OSError, IOError) as e:
        raise RuntimeError(
            f"Failed to read tokenizer file {tokenizer_file}. "
            f"Error: {e}. The file may be corrupted or unreadable."
        ) from e
    except Exception as e:
        raise RuntimeError(
            f"Failed to load tokenizer from {tokenizer_file}. "
            f"Error: {e}. The tokenizer file may be corrupted."
        ) from e
    logger.info(
        "PROGRESS: 50|Tokenizer loaded — compiling neural network (first run: may take 5-15 min on older hardware)..."
    )
    _log_system_info()
    _configure_openvino(ov_config)
    if _is_hf_home_valid():
        ov_config = _setup_cache_directory(hf_home, ov_config)
    logger.info(f"Compiling OpenVINO model from: {model_dir / 'openvino_model.xml'}...")
    _ov_core = _OVCore()
    _model = _ov_core.compile_model(
        model=str(model_dir / "openvino_model.xml"), device_name="CPU", config=ov_config
    )
    _emit_progress(75, "Model compiled — running warmup inference...")
    _warmup_inference(_model)
    _emit_progress(90, "Warmup complete — model ready")
    elapsed = time.time() - start_time
    logger.info(f"Model loaded successfully in {elapsed:.2f}s")
    logger.info("=" * 60)
    # Issue #15: this loader no longer writes the warmup flag either —
    # warmup() is the single production writer, and it writes only after its
    # own warmup inference succeeds (with the retry logic applied uniformly
    # to both backends).
    _emit_event("ready", timestamp=time.time())


def _load_sherpa_model() -> None:
    """Load the sherpa-onnx MedASR CTC INT8 model.
    Initialises _recognizer and emits {"type": "READY"} on success.
    Raises:
        RuntimeError: If model files are missing or sherpa-onnx fails to load.
    """
    global _recognizer
    if _recognizer is not None:
        return
    logger.info("=" * 60)
    _emit_progress(0, "Loading sherpa-onnx MedASR model...")
    _emit_progress(10, "Initializing sherpa-onnx engine...")
    logger.info(f"Loading sherpa-onnx MedASR model from: {SHERPA_MODEL_DIR}")
    start = time.time()
    validate_sherpa_model_files(SHERPA_MODEL_DIR)
    _emit_progress(30, "Model files validated — importing sherpa_onnx...")
    try:
        import sherpa_onnx  # type: ignore[import]
    except ImportError as e:
        raise RuntimeError(
            f"sherpa-onnx package not installed: {e}. "
            f"Run: pip install sherpa-onnx>=1.12.21"
        ) from e
    num_threads = int(os.getenv("SHERPA_NUM_THREADS", min(4, os.cpu_count() or 2)))
    _emit_progress(50, f"Building recognizer (num_threads={num_threads})...")

    # MedASR CTC only supports greedy_search (beam search aborts at C++ level)
    _recognizer = sherpa_onnx.OfflineRecognizer.from_medasr_ctc(
        model=str(SHERPA_MODEL_DIR / "model.int8.onnx"),
        tokens=str(SHERPA_MODEL_DIR / "tokens.txt"),
        num_threads=num_threads,
        decoding_method="greedy_search",
        provider="cpu",
        debug=False,
    )
    # Note: hotwords.txt is used for post-processing vocabulary biasing instead
    if HOTWORDS_PATH.exists():
        logger.info(f"Hotwords vocabulary loaded ({HOTWORDS_PATH})")
    elapsed = time.time() - start
    _emit_progress(90, f"sherpa-onnx recognizer ready in {elapsed:.2f}s")
    logger.info(f"System — backend: sherpa-onnx | num_threads: {num_threads}")
    # Issue #15: this loader no longer writes the warmup flag. The historical
    # write here recorded warmup completion BEFORE warmup() ran any inference,
    # and warmup()'s valid-flag skip then suppressed the warmup entirely on
    # the sherpa path. warmup() alone writes the flag, after real inference.
    _emit_event("ready", timestamp=time.time())


def _log_system_info() -> None:
    """Log system information and OpenVINO version."""
    import platform

    try:
        import openvino as ov

        ov_version = ov.__version__
    except Exception:
        ov_version = "unknown"
    logger.info(
        f"System — OS: {platform.platform()} | "
        f"Python: {sys.version.split()[0]} | "
        f"CPUs: {os.cpu_count()} | "
        f"OpenVINO: {ov_version} | "
        f"OMP_NUM_THREADS: {os.environ.get('OMP_NUM_THREADS')} | "
        f"TBB_NUM_THREADS: {os.environ.get('TBB_NUM_THREADS')}"
    )


def _configure_openvino(ov_config: dict) -> None:
    """Configure OpenVINO settings based on environment.
    Args:
        ov_config: OpenVINO configuration dictionary to modify.
    """
    ov_config_mode = os.getenv("OV_CONFIG_MODE", "tuned")
    if ov_config_mode == "baseline":
        ov_config.update(OV_CONFIG_BASELINE)
        logger.info("Using OV_CONFIG_BASELINE configuration")
    else:
        ov_config.update(OV_CONFIG_TUNED)
        logger.info("Using OV_CONFIG_TUNED configuration")
    logger.info(f"OpenVINO config being used: {ov_config}")
    logger.info(f"ENV: OMP_NUM_THREADS={os.environ.get('OMP_NUM_THREADS', 'not set')}")
    logger.info(f"ENV: MKL_NUM_THREADS={os.environ.get('MKL_NUM_THREADS', 'not set')}")


def _setup_cache_directory(hf_home: str, ov_config: dict) -> dict:
    """Set up OpenVINO kernel cache directory.
    Args:
        hf_home: Hugging Face home directory path.
        ov_config: OpenVINO configuration dictionary to update.
    Returns:
        Updated OpenVINO configuration with CACHE_DIR if valid.
    """
    ov_cache_dir = os.path.join(hf_home, "ov_cache")
    try:
        os.makedirs(ov_cache_dir, mode=0o700, exist_ok=True)
        validate_and_cleanup_ov_cache(ov_cache_dir)
        import tempfile

        with tempfile.TemporaryFile(dir=ov_cache_dir):
            pass
        ov_config["CACHE_DIR"] = ov_cache_dir
        logger.info(
            f"PROGRESS: 45|OpenVINO kernel cache active: {ov_cache_dir} "
            f"(subsequent launches will be fast)"
        )
    except Exception as e:
        logger.warning(
            f"OpenVINO cache DISABLED — every launch will recompile kernels (~5-15 min). "
            f"Check write permissions on: {ov_cache_dir}. Error: {e}"
        )
    return ov_config


def _is_hf_home_valid() -> bool:
    """Check if hf_home global is set to a valid non-empty string."""
    return bool("hf_home" in globals() and isinstance(hf_home, str) and hf_home.strip())


def _warmup_inference(model) -> None:
    """Run warmup inference to avoid first-run slowdown.
    Args:
        model: OpenVINO compiled model.
    """
    try:
        import numpy as _np_warmup

        _dummy = _np_warmup.zeros((1, 100, 128), dtype=_np_warmup.float32)
        _ = model({"input_features": _dummy})
        logger.info("Warmup inference completed successfully")
    except Exception as warmup_e:
        logger.warning(f"Warmup inference failed (non-fatal): {warmup_e}")


def manage_model_cache(hf_home: str) -> dict:
    """Manage OpenVINO kernel cache directory configuration.
    Sets up and validates the cache directory, returning the updated OpenVINO config.
    Args:
        hf_home: Hugging Face home directory path.
    Returns:
        Updated OpenVINO configuration dictionary with CACHE_DIR if valid.
    """
    ov_cache_dir = os.path.join(hf_home, "ov_cache")
    ov_config = {}
    # Create cache directory on first run so OpenVINO can cache compiled kernels
    # immediately, reducing the number of live compilation processes and making
    # interrupted first-run compilations resumable on the next launch.
    if not os.path.exists(ov_cache_dir):
        logger.info(
            f"OpenVINO cache directory does not exist, creating: {ov_cache_dir}"
        )
        return _setup_cache_directory(hf_home, ov_config)
    # Check for corrupted files
    if _has_corrupted_cache(ov_cache_dir):
        logger.warning(f"OpenVINO cache is corrupted: {ov_cache_dir}")
        try:
            if os.path.exists(ov_cache_dir):
                os.remove(ov_cache_dir)
        except OSError:
            pass
        return _setup_cache_directory(hf_home, ov_config)
    # Setup cache directory
    return _setup_cache_directory(hf_home, ov_config)


def _has_corrupted_cache(ov_cache_dir: str) -> bool:
    """Check if cache directory contains any zero-byte files.
    Args:
        ov_cache_dir: Path to the cache directory.
    Returns:
        True if corrupted files are found, False otherwise.
    """
    corrupted_found = False
    for root, dirs, files in os.walk(ov_cache_dir):
        for file in files:
            filepath = os.path.join(root, file)
            try:
                file_size = os.path.getsize(filepath)
                if file_size == 0:
                    logger.warning(f"Found zero-byte cache file: {filepath}")
                    corrupted_found = True
            except (OSError, IOError) as e:
                logger.warning(f"Error checking cache file {filepath}: {e}")
                corrupted_found = True
    return corrupted_found


def load_model() -> None:
    """Load the inference model for the active backend.
    Dispatches to _load_sherpa_model() when INFERENCE_BACKEND="sherpa",
    otherwise loads the OpenVINO-optimized LASR-CTC model.

    Original OpenVINO docstring follows for backend A:
    Load the OpenVINO-optimized LASR-CTC model into memory.
    This function initializes the medical transcription model using OpenVINO for
    optimized CPU inference. The model is loaded from a local directory to ensure
    offline operation and prevent runtime downloads.
    The loading process performs the following steps:
    1. Verifies the model directory exists and contains OpenVINO model files (.xml, .bin)
    2. Validates tokenizer.json exists and is valid JSON
    3. Loads the PreTrainedTokenizerFast from the local model directory
    4. Loads the compiled openvino.CompiledModel with CPU-optimized settings
    OpenVINO optimizations applied:
    - PERFORMANCE_HINT: "LATENCY" - prioritizes low inference latency
    - NUM_STREAMS: "1" - single stream for CPU optimization
    Error handling:
    - Raises RuntimeError if model directory or OpenVINO files are not found
    - Provides guidance to rebuild the model bundle
    - Logs detailed progress at 10%, 30%, 50% milestones and final completion
    Global state:
        _model: The compiled openvino.CompiledModel instance
        _tokenizer: The loaded PreTrainedTokenizerFast instance
    Raises:
        RuntimeError: If model loading fails or required files are missing.
    """
    global _model, _tokenizer
    # Dispatch to sherpa backend if requested
    if INFERENCE_BACKEND == "sherpa":
        _load_sherpa_model()
        return
    if _model is not None and _tokenizer is not None:
        return
    # Cache validation at startup
    if _is_hf_home_valid():
        manage_model_cache(hf_home)
    logger.info("=" * 60)
    _emit_progress(0, "Loading model...")
    _emit_progress(10, "Initializing AI engine...")
    logger.info(f"Loading LASR-CTC medical model from local directory: {MODEL_DIR}")
    start = time.time()
    # Ensure model directory exists
    if not MODEL_DIR.exists():
        logger.info(f"Creating model directory: {MODEL_DIR}")
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
    # Validate required model files
    validate_model_files(MODEL_DIR)
    # Build and cache mel filter bank after validation
    global _mel_filter_bank
    if _mel_filter_bank is None:
        _mel_filter_bank = _build_mel_filter_bank()
    # Compile model
    try:
        # Determine OpenVINO configuration
        if _is_hf_home_valid():
            ov_config = manage_model_cache(hf_home)
        else:
            ov_config = {}
        compile_model(MODEL_DIR, ov_config, start)
    except Exception as e:
        logger.exception(f"Failed to load model: {e}")
        raise RuntimeError(f"Model loading failed: {e}") from e


def validate_and_cleanup_ov_cache(cache_dir: str) -> bool:
    """
    Validate OpenVINO cache directory and clean up corrupted files.
    Returns True if cache is valid/usable, False if cleanup was needed.
    """
    import shutil

    if not os.path.exists(cache_dir):
        return True  # No cache yet, that's fine
    try:
        # Check if directory is readable and writable
        if not os.access(cache_dir, os.R_OK) or not os.access(cache_dir, os.W_OK):
            logger.warning(
                f"OpenVINO cache directory is not accessible, cleaning up: {cache_dir}"
            )
            shutil.rmtree(cache_dir, ignore_errors=True)
            os.makedirs(cache_dir, mode=0o700, exist_ok=True)
            return False
        # Check for corrupted cache files (common with killed processes)
        # Look for incomplete or zero-byte files
        corrupted_found = False
        for root, dirs, files in os.walk(cache_dir):
            for file in files:
                filepath = os.path.join(root, file)
                try:
                    # Check for zero-byte files (incomplete writes)
                    if os.path.getsize(filepath) == 0:
                        logger.warning(f"Removing zero-byte cache file: {filepath}")
                        os.unlink(filepath)
                        corrupted_found = True
                    # Check for files that can't be read
                    with open(filepath, "rb") as f:
                        f.read(1)
                except (OSError, IOError) as e:
                    logger.warning(f"Removing corrupted cache file {filepath}: {e}")
                    try:
                        os.unlink(filepath)
                        corrupted_found = True
                    except (OSError, IOError):
                        pass
        if corrupted_found:
            logger.info("OpenVINO cache cleanup completed")
            return False
        logger.info(f"OpenVINO cache validated successfully: {cache_dir}")
        return True
    except Exception as e:
        logger.warning(f"Error during OpenVINO cache validation: {e}")
        try:
            shutil.rmtree(cache_dir, ignore_errors=True)
            os.makedirs(cache_dir, mode=0o700, exist_ok=True)
        except:
            pass
        return False


# Task 3.1: Add error handling with decorator for load_abbreviations
@handle_io_errors(default_return={})
def load_abbreviations() -> Dict[str, str]:
    """Load abbreviation mappings from JSON file with mtime-keyed caching.

    Issue #15: this used to re-read and re-parse the JSON on every request
    (called per transcription from postprocess_results); it now mirrors the
    load_user_vocab cache pattern — the file is only re-opened when its
    mtime changed or the cache was invalidated (reload_vocab).
    Returns:
        Dictionary mapping abbreviation → expansion, or empty dict on error.
    """
    global _abbreviations_cache, _abbreviations_mtime, _abbreviations_size
    if not ABBREV_PATH.exists():
        logger.warning(
            f"Abbreviation file not found: {ABBREV_PATH}, returning empty dict"
        )
        return {}
    try:
        stat = ABBREV_PATH.stat()
        current_mtime = stat.st_mtime
        current_size = stat.st_size
    except OSError as e:
        logger.warning(f"Failed to stat abbreviation file {ABBREV_PATH}: {e}")
        return {}
    if (
        _abbreviations_cache is not None
        and current_mtime == _abbreviations_mtime
        and current_size == _abbreviations_size
    ):
        return _abbreviations_cache
    try:
        with open(ABBREV_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        # Support both flat dict and nested {"abbreviations": {...}} format
        if isinstance(data, dict) and "abbreviations" in data:
            abbrevs = data["abbreviations"]
        else:
            abbrevs = data
        _abbreviations_cache = abbrevs
        _abbreviations_mtime = current_mtime
        _abbreviations_size = current_size
        logger.debug(f"Loaded {len(abbrevs)} abbreviations")
        return abbrevs
    except Exception as e:
        logger.warning(f"Failed to load abbreviations from {ABBREV_PATH}: {e}")
        return {}


def invalidate_abbreviations_cache() -> None:
    """Invalidate the abbreviations cache to force reload on next access."""
    global _abbreviations_cache, _abbreviations_mtime, _abbreviations_size
    _abbreviations_cache = None
    _abbreviations_mtime = 0.0
    _abbreviations_size = -1


def load_user_vocab(force_reload: bool = False) -> Dict[str, str]:
    """Load user vocabulary with caching based on file modification time.
    Performance optimizations:
    - Checks mtime before opening file
    - Returns cached dict directly if valid
    - Minimal error handling to preserve performance
    """
    global _user_vocab_cache, _user_vocab_mtime, _user_vocab_path
    vocab_path = get_user_vocab_path()
    # If file doesn't exist, return empty dict
    if not vocab_path.exists():
        if _user_vocab_cache is not None:
            logger.info("user_vocab.json no longer exists, clearing cache")
            _user_vocab_cache = None
            _user_vocab_mtime = 0
        return {}
    # Check if we need to reload
    current_mtime = vocab_path.stat().st_mtime
    if (
        not force_reload
        and _user_vocab_cache is not None
        and current_mtime == _user_vocab_mtime
    ):
        # ── Task 3.10: Record cache hit ─────────────────────────────────────
        LoggerHelper.log_cache_operation("GET", "user_vocab", hit=True)
        return _user_vocab_cache
    # ── Task 3.10: Record cache miss ─────────────────────────────────────
    LoggerHelper.log_cache_operation("GET", "user_vocab", hit=False)
    # Load from file
    try:
        with open(vocab_path, "r", encoding="utf-8") as f:
            data = json.load(f)
            _user_vocab_cache = data.get("corrections", {})
            _user_vocab_mtime = current_mtime
            _user_vocab_path = vocab_path
            logger.info(
                f"Loaded {len(_user_vocab_cache)} vocabulary corrections from {vocab_path}"
            )
            return _user_vocab_cache
    except Exception as e:
        logger.warning(f"Failed to load user vocabulary from {vocab_path}: {e}")
        return {}


def invalidate_vocab_cache() -> None:
    """Invalidate the vocabulary cache to force reload on next access."""
    global _user_vocab_cache, _user_vocab_mtime, _vocab_regex_cache
    _user_vocab_cache = None
    _user_vocab_mtime = 0
    _vocab_regex_cache = {}  # Clear compiled patterns when vocab changes
    logger.info("Vocabulary cache and regex cache invalidated")


def expand_abbreviations(text: str, abbrevs: Dict[str, str]) -> str:
    """Expand abbreviations with case-insensitive matching.
    Matches abbreviations regardless of case (e.g., "hpi", "HPI", "Hpi" all match).
    The abbreviation key itself is NOT expanded inline — only standalone words
    that match an abbreviation key get replaced with the expansion.

    Punctuation attached to the word is stripped for matching and reattached after.
    """
    if not text or not abbrevs:
        return text
    # Build a case-insensitive lookup (uppercase key → expansion)
    upper_map = {k.upper(): v for k, v in abbrevs.items()}
    words = text.split()
    result = []
    for w in words:
        # Strip trailing punctuation for lookup
        stripped = w.rstrip(".,;:!?)-")
        trailing = w[len(stripped) :]
        upper_w = stripped.upper()
        if upper_w in upper_map:
            result.append(upper_map[upper_w] + trailing)
        else:
            result.append(w)
    return " ".join(result)


def apply_user_vocab(text: str, user_vocab: Dict[str, str]) -> str:
    """Apply user vocabulary corrections to transcribed text with optimized lookup.
    This function applies user-defined vocabulary corrections to replace commonly
    misrecognized terms in transcriptions. Each correction maps a 'wrong' term
    (as transcribed by the model) to a 'right' term (the correct medical term).
    Performance optimizations (Task 3.15):
        - Pre-sorts corrections by length (longest first) to maximize matching
        - Batch compiles all regex patterns in single loop to avoid repeated lookups
        - Uses pre-compiled cache for regex patterns
        - Skips empty or invalid entries early to avoid unnecessary processing
    Replacement strategy:
        - Uses regex word boundaries (\\b) to ensure only whole words are replaced
        - Replacements are case-insensitive to handle case variations
        - Corrections are applied in order of longest first to prevent
          substring replacement issues (e.g., "cardiac arrest" replaced before "cardiac")
        - The 'right' term is always inserted with its exact casing as defined
    Security limits (DoS prevention):
        - MAX_CORRECTIONS (128): Maximum number of vocabulary entries to process.
          Excess entries are silently truncated with a warning log.
        - MAX_TERM_LENGTH (80): Maximum length for 'wrong' or 'right' terms.
          Terms exceeding this limit are skipped with a warning log.
        - Empty terms (empty strings) are silently skipped
        - Regex errors are caught and logged; the function falls back to simple
          string replacement if regex compilation fails
    Args:
        text (str): The transcribed text to apply corrections to. May contain
            medical terminology that needs correction.
        user_vocab (Dict[str, str]): A dictionary mapping incorrect terms to
            correct terms. Keys are 'wrong' terms (as transcribed), values are
            'right' terms (the correct medical terms).
    Returns:
        str: The text with all applicable vocabulary corrections applied. If
        'text' is empty or 'user_vocab' is empty, returns 'text' unchanged.
    Example:
        >>> user_vocab = {
        ...     "cadiac": "cardiac",
        ...     "mass identified as a": "mass is a"
        ... }
        >>> text = "The patient has cadiac issues. A mass identified as a lesion."
        >>> apply_user_vocab(text, user_vocab)
        "The patient has cardiac issues. A mass is a lesion."
    Note:
        - This function does NOT modify the global vocabulary cache. Use
          load_user_vocab() to fetch the cached vocabulary.
        - Warnings are logged for skipped entries (excess count, excessive length)
        - Regex warnings are logged but do not halt processing
    """
    if not text or not user_vocab:
        return text

    # ── Task 3.15: Vocab Lookup Optimization ─────────────────────────────────────
    # Optimization 1: Limit total corrections early
    corrections_to_process = list(user_vocab.items())
    if len(corrections_to_process) > MAX_CORRECTIONS:
        logger.warning(
            f"User vocabulary has {len(corrections_to_process)} entries, "
            f"exceeding limit of {MAX_CORRECTIONS}. Using first {MAX_CORRECTIONS} entries."
        )
        corrections_to_process = corrections_to_process[:MAX_CORRECTIONS]

    # Optimization 2: Filter and validate in single pass (early return if none valid)
    valid_corrections = []
    skipped_count = 0
    for wrong, right in corrections_to_process:
        if len(wrong) > MAX_TERM_LENGTH or len(right) > MAX_TERM_LENGTH:
            skipped_count += 1
            if skipped_count <= 5:  # Log first 5 skipped entries
                logger.warning(
                    f"Skipping vocabulary term (length exceeded {MAX_TERM_LENGTH}): "
                    f"wrong={len(wrong)}, right={len(right)}"
                )
            continue
        if not wrong or not right:
            skipped_count += 1
            continue
        valid_corrections.append((wrong, right))

    if not valid_corrections:
        return text

    # Optimization 3: Sort by length ONCE (longest first) for maximum matching
    sorted_corrections = sorted(
        valid_corrections, key=lambda x: len(x[0]), reverse=True
    )

    # Optimization 4: Batch compile regex patterns (check cache first)
    batch_compiled = {}
    batch_failures = []
    for wrong, right in sorted_corrections:
        cache_key = wrong.lower()
        if cache_key in _vocab_regex_cache:
            # Use cached pattern
            batch_compiled[cache_key] = _vocab_regex_cache[cache_key]
        else:
            # Compile and cache
            try:
                escaped_wrong = re.escape(wrong)
                pattern = re.compile(r"\b" + escaped_wrong + r"\b", re.IGNORECASE)
                _vocab_regex_cache[cache_key] = pattern  # Update global cache
                batch_compiled[cache_key] = pattern
            except re.error as e:
                batch_failures.append(wrong)
                if len(batch_failures) <= 3:  # Log first 3 failures
                    logger.warning(f"Regex compile failed for '{wrong}': {e}")
                continue

    # Optimization 5: Apply all successful corrections in batch
    if batch_compiled:
        for wrong, right in sorted_corrections:
            if wrong.lower() not in batch_compiled:
                continue
            try:
                text = batch_compiled[wrong.lower()].sub(right, text)
            except Exception as e:
                if wrong not in batch_failures:
                    logger.warning(f"Regex sub failed for '{wrong}': {e}")
                    batch_failures.append(wrong)

    # Log any remaining failures after batch processing
    if batch_failures:
        logger.debug(
            f"Vocab lookup completed: {len(batch_compiled)} applied, "
            f"{len(batch_failures)} failed"
        )

    return text


def strip_punct(word: str) -> str:
    """Strip common punctuation from a word for comparison."""
    return re.sub(r"[^\w\s]", "", word)


def stitch_transcripts(
    previous: str,
    current: str,
    overlap_words: int = 8,
) -> str:
    """Stitch two transcript segments by removing overlapping content.
    This function concatenates two transcript segments from consecutive audio chunks,
    removing any overlapping words that appear at the end of 'previous' and the
    beginning of 'current'. This is necessary because audio chunks overlap to ensure
    continuous speech is captured without gaps.
    Overlap detection logic:
        - Compares up to 'overlap_words' words between the end of 'previous' and
          the start of 'current'
        - Comparison is case-insensitive to handle case variations
        - Punctuation is stripped from words before comparison to handle minor
          transcription differences (e.g., "mass." vs "mass")
        - Finds the longest matching overlap sequence
    Special-case cleanup:
        - Contains a hardcoded list of redundant phrases that may appear in the
          stitched result even after standard overlap removal
        - These phrases are stripped to handle situations where medical
          terminology order varies between chunks (e.g., "liver mass" vs
          "mass in the liver")
    Args:
        previous (str): The transcript from the previous audio chunk. The function
            examines the last 'overlap_words' words of this transcript.
        current (str): The transcript from the current audio chunk. The function
            examines the first 'overlap_words' words of this transcript.
        overlap_words (int, optional): Maximum number of words to check for overlap.
            Defaults to 8. Higher values can catch longer overlaps but may increase
            false positives for repetitive speech patterns.
    Returns:
        str: The stitched transcript. If no overlap is detected, returns 'current'
            unchanged. If overlap is found, returns 'current' with the overlapping
            prefix removed and original case preserved. Special-case phrases are
            stripped from the result if present.
    Example:
        >>> previous = "The patient has a liver mass."
        >>> current = "Mass was identified as a 2cm lesion."
        >>> stitch_transcripts(previous, current)
        "2cm lesion."
    Note:
        - The original case of words in 'current' is preserved in the output
        - Only exact word matches (after case-insensitive, punctuation-stripped
          comparison) are considered overlaps
        - The function logs debug messages when stitching occurs and when
          redundant phrase cleanup is applied
    """
    if not previous or not current:
        return current
    prev_words = previous.split()
    curr_words = current.split()
    if not curr_words:
        return current
    # Look for overlap using case-insensitive, punctuation-stripped comparison
    search_limit = min(overlap_words, len(prev_words), len(curr_words))
    max_overlap = 0
    for n in range(search_limit, 0, -1):
        # Compare stripped, lowercased versions
        prev_compare = [strip_punct(w).lower() for w in prev_words[-n:]]
        curr_compare = [strip_punct(w).lower() for w in curr_words[:n]]
        if prev_compare == curr_compare:
            max_overlap = n
            break
    # Remove overlapping words (from original words list to preserve original case)
    if max_overlap > 0:
        stitched = " ".join(curr_words[max_overlap:])
    else:
        stitched = current
    # Special-case handling: if the stitched result still contains a phrase
    # that repeats content from the previous transcript (e.g., "mass was identified as a"),
    # strip that redundant segment. This improves stitching for medical reports where
    # the order of words may differ ("liver mass" vs "mass in the liver").
    # Remove redundant phrases
    for phrase in [
        "patient presents with",
        "patient was noted to have",
        "was noted to have",
        "was observed to have",
        "assessment and plan",
    ]:
        if phrase in stitched:
            stitched = stitched.replace(phrase, "").strip()
            break
    if stitched != current:
        logger.debug(f"Stitched {max_overlap} words, cleaned up redundant phrase")
    return stitched


def _resample_to_16k(audio: np.ndarray, samplerate: int) -> np.ndarray:
    """Resample audio to 16 kHz, preferring polyphase filtering (issue #15).

    scipy.signal.resample_poly is O(n) and artifact-free for the rational
    16000/samplerate ratios of real audio devices; the historical Fourier-domain
    scipy.signal.resample call is kept only as the exception fallback. The
    output length exactly matches the historical floor computation
    (len * 16000 // samplerate) so downstream chunk handling is unchanged.
    """
    from fractions import Fraction

    expected = len(audio) * 16000 // samplerate
    try:
        import scipy.signal

        ratio = Fraction(16000, int(samplerate))
        resampled = scipy.signal.resample_poly(
            audio, ratio.numerator, ratio.denominator
        )
        if len(resampled) > expected:
            resampled = resampled[:expected]
        elif len(resampled) < expected:
            resampled = np.pad(resampled, (0, expected - len(resampled)))
        return resampled
    except Exception as e:
        logger.warning(f"resample_poly failed ({e}); falling back to resample")
        import scipy.signal

        return scipy.signal.resample(audio, int(expected))


def preprocess_audio(
    audio_path: Optional[str] = None,
    pcm_data: Optional[bytes] = None,
    wav_bytes: Optional[bytes] = None,
) -> np.ndarray:
    """Preprocess audio - load and resample.
    Args:
        audio_path: Path to audio file (or None if pcm_data/wav_bytes provided)
        pcm_data: Raw PCM16 audio data (or None if audio_path/wav_bytes provided)
        wav_bytes: Complete WAV (RIFF) file bytes, decoded in memory (issue #12
            protocol v2 binary frame — no disk round-trip)
    Returns:
        Audio array as float32 numpy array
    Raises:
        ValueError: If no audio input provided or invalid
        OSError: If audio file cannot be read
    """
    import soundfile as sf
    import numpy as np

    if wav_bytes is not None:
        try:
            audio, samplerate = sf.read(io.BytesIO(wav_bytes), dtype="float32")
        except Exception as e:
            logger.error(f"Failed to decode WAV bytes: {e}")
            raise ValueError("Invalid WAV frame data") from e
        if samplerate != 16000:
            try:
                audio = _resample_to_16k(audio, samplerate)
            except Exception as e:
                logger.error(f"Failed to resample audio: {e}")
                raise RuntimeError("Audio resampling failed") from e
        if len(audio.shape) > 1:
            audio = np.mean(audio, axis=1)
        return audio
    if pcm_data is not None:
        try:
            audio = np.frombuffer(pcm_data, dtype=np.int16).astype(np.float32) / 32768.0
            return audio
        except Exception as e:
            logger.error(f"Failed to parse PCM data: {e}")
            raise ValueError("Invalid PCM data") from e
    if not audio_path or (isinstance(audio_path, str) and not audio_path.strip()):
        raise ValueError("No audio path provided")
    try:
        audio, samplerate = sf.read(audio_path, dtype="float32")
    except Exception as e:
        logger.error(f"Failed to read audio file {audio_path}: {e}")
        raise OSError(f"Failed to read audio file: {audio_path}") from e
    if samplerate != 16000:
        try:
            audio = _resample_to_16k(audio, samplerate)
        except Exception as e:
            logger.error(f"Failed to resample audio: {e}")
            raise RuntimeError("Audio resampling failed") from e
    if len(audio.shape) > 1:
        audio = np.mean(audio, axis=1)
    return audio


def _run_sherpa_inference(audio: np.ndarray) -> Dict[str, Any]:
    """Run inference using the sherpa-onnx MedASR backend.
    Args:
        audio: Preprocessed audio array (float32, mono, 16 kHz)
    Returns:
        Dict with text, confidence (always None), latency_ms
    """
    start_time = time.time()
    try:
        if audio is None or len(audio) == 0:
            raise ValueError("Audio array is empty or None")
        # Enforce float32
        audio = audio.astype(np.float32)
        # Enforce mono
        if audio.ndim > 1:
            audio = np.mean(audio, axis=1).astype(np.float32)
        # Normalize amplitude to [-1, 1] — required by sherpa-onnx accept_waveform
        max_val = np.abs(audio).max()
        if max_val > 0.0:
            audio = audio / max_val
        stream = _recognizer.create_stream()
        stream.accept_waveform(16000, audio)
        _recognizer.decode_streams([stream])
        text = stream.result.text
        latency_ms = int((time.time() - start_time) * 1000)
        MetricsCollector.record_inference(latency_ms, success=True)
        return {"text": text, "confidence": None, "latency_ms": latency_ms}
    except Exception as e:
        MetricsCollector.record_inference(0, success=False)
        ErrorTracker.record_error("INFERENCE", str(e), "INFERENCE_FAILED")
        logger.error(f"sherpa inference failed: {e}")
        return {"error": str(e), "code": "INFERENCE_FAILED"}


def run_inference(audio: np.ndarray) -> Dict[str, Any]:
    """Run inference pipeline.
    Args:
        audio: Preprocessed audio array
    Returns:
        Dict with text, confidence, latency_ms, error, code
    Raises:
        RuntimeError: If model is not loaded or inference fails
    """
    # Dispatch to sherpa backend
    if INFERENCE_BACKEND == "sherpa":
        return _run_sherpa_inference(audio)
    start_time = time.time()
    success = False
    try:
        # Validate audio input
        if audio is None or len(audio) == 0:
            raise ValueError("Audio array is empty or None")
        # Extract mel features
        mel_features = extract_mel_features(audio)
        # Run inference
        result = _model({"input_features": mel_features})
        # Handle both dict and OVDict return types
        if hasattr(result, "data"):
            logits = result.data
        else:
            logits = result
        # Decode with CTC greedy
        text, confidence = ctc_greedy_decode(logits, _tokenizer)
        latency_ms = int((time.time() - start_time) * 1000)
        success = True
        # ── Task 3.10: Record metrics ─────────────────────────────────────────
        MetricsCollector.record_inference(latency_ms, success=True)
        return {"text": text, "confidence": confidence, "latency_ms": latency_ms}
    except Exception as e:
        success = False
        error_msg = str(e)
        # ── Task 3.10: Record metrics with error ─────────────────────────────────
        MetricsCollector.record_inference(0, success=False)
        # ── Task 3.7: Record structured error ─────────────────────────────────
        ErrorTracker.record_error("INFERENCE", error_msg, "INFERENCE_FAILED")
        logger.error(f"Inference failed: {error_msg}")
        return {"error": error_msg, "code": "INFERENCE_FAILED"}


# ── SymSpell spell checker ────────────────────────────────────────────────────


def _get_symspell():
    """Lazy-init SymSpell. Returns None if unavailable."""
    global _symspell
    if _symspell is not None:
        return _symspell if _symspell is not False else None
    try:
        from symspellpy import SymSpell
        import importlib.resources

        _symspell = SymSpell(max_dictionary_edit_distance=2, prefix_length=7)
        # Load built-in English frequency dictionary
        symspell_dir = Path(importlib.import_module("symspellpy").__file__).parent
        dict_path = symspell_dir / "frequency_dictionary_en_82_765.txt"
        _symspell.load_dictionary(str(dict_path), term_index=0, count_index=1)
        # Load custom medical/clinical dictionary if present
        med_dict = (
            Path(__file__).parent.parent
            / "data"
            / "vocabulary"
            / "medical_dictionary.txt"
        )
        if med_dict.exists():
            _symspell.load_dictionary(str(med_dict), term_index=0, count_index=1)
            logger.info(f"SymSpell medical dictionary loaded from {med_dict}")
        # Augment with single-word terms from hotwords file (high frequency biases corrections)
        if HOTWORDS_PATH.exists():
            hotword_count = 0
            for line in HOTWORDS_PATH.read_text().strip().split("\n"):
                parts = line.rsplit(None, 1)
                if len(parts) >= 1:
                    term = parts[0].strip().lower()
                    if " " not in term and len(term) >= 3:
                        _symspell.create_dictionary_entry(term, 500000)
                        hotword_count += 1
            logger.info(f"SymSpell augmented with {hotword_count} single-word hotwords")
        logger.info("SymSpell spell checker initialized")
    except Exception as e:
        logger.warning(f"SymSpell unavailable: {e}")
        _symspell = False
    return _symspell if _symspell is not False else None


def medical_spell_correct(text: str) -> str:
    """Apply clinical spell correction via SymSpell. Falls through unchanged on failure.

    Issue #15: when the phrase contains no digits, contiguous runs of eligible
    words (none of the skip-rule shapes below) are batched through SymSpell's
    lookup_compound in a single call; a phrase containing any digit — or a run
    containing an ineligible word, or any lookup_compound failure — falls back
    to the historical per-word lookup. Exact vocabulary hits are preserved by
    both paths (distance-0 suggestions leave the word as-is).
    """
    checker = _get_symspell()
    if checker is None or not text.strip():
        return text
    try:
        from symspellpy import Verbosity

        # Issue #15: batching applies only to digit-free phrases (the frozen
        # C13 contract: "no digits in the phrase"), mirroring the issue design.
        phrase_has_digit = any(ch.isdigit() for ch in text)

        def _is_eligible(stripped: str) -> bool:
            """Invert the historical per-word skip rules."""
            return not (
                len(stripped) <= 2
                or stripped.isnumeric()
                or (stripped.isupper() and len(stripped) >= 2)
                or "-" in stripped
                or "/" in stripped
            )

        words = text.split()
        corrected = []
        run = []  # contiguous eligible [stripped, trailing, original] triples

        def _flush_run_per_word() -> None:
            for stripped, trailing, original in run:
                suggestions = checker.lookup(
                    stripped.lower(), Verbosity.CLOSEST, max_edit_distance=2
                )
                if suggestions and suggestions[0].distance > 0:
                    fix = suggestions[0].term
                    # Preserve original capitalization pattern
                    if stripped[0].isupper() and not stripped.isupper():
                        fix = fix.capitalize()
                    elif stripped.isupper():
                        fix = fix.upper()
                    corrected.append(fix + trailing)
                else:
                    corrected.append(original)

        def _flush_run_compound() -> None:
            phrase = " ".join(stripped for stripped, _, _ in run)
            try:
                compound = checker.lookup_compound(phrase, 2)
            except Exception:
                _flush_run_per_word()
                return
            if compound and compound[0].distance > 0:
                fixed_tokens = compound[0].term.split()
                if len(fixed_tokens) == len(run):
                    for (_, trailing, original), fix in zip(run, fixed_tokens):
                        stripped = original.rstrip(".,;:!?)")
                        # Preserve original capitalization pattern
                        if stripped[:1].isupper() and not stripped.isupper():
                            fix = fix.capitalize()
                        corrected.append(fix + trailing)
                else:
                    # SymSpell resegmented the run differently — fall back.
                    _flush_run_per_word()
                return
            if compound and compound[0].distance == 0:
                # Exact hit — SymSpell returns the phrase unchanged.
                corrected.extend(original for _, _, original in run)
                return
            _flush_run_per_word()

        def _flush_run() -> None:
            """Flush the current run exactly once — sole owner of run.clear()."""
            if not run:
                return
            if phrase_has_digit:
                _flush_run_per_word()
            else:
                _flush_run_compound()
            run.clear()

        for word in words:
            # Strip trailing punctuation for lookup, reattach after
            stripped = word.rstrip(".,;:!?)")
            trailing = word[len(stripped) :]
            if not _is_eligible(stripped):
                # Issue #15: an ineligible word breaks the batch run.
                _flush_run()
                corrected.append(word)
                continue
            run.append((stripped, trailing, word))
        _flush_run()
        return " ".join(corrected)
    except Exception as e:
        logger.debug(f"Spell correction skipped: {e}")
        return text


# ── Voice Activity Detection ──────────────────────────────────────────────────


def _init_vad():
    """Lazy-init Silero VAD via sherpa-onnx. Returns None if unavailable."""
    global _vad
    if _vad is not None:
        return _vad if _vad is not False else None
    if not VAD_MODEL_PATH.exists():
        logger.info(f"Silero VAD model not found at {VAD_MODEL_PATH} — VAD disabled")
        _vad = False
        return None
    try:
        import sherpa_onnx

        config = sherpa_onnx.VadModelConfig()
        config.silero_vad.model = str(VAD_MODEL_PATH)
        config.silero_vad.threshold = 0.3
        config.silero_vad.min_silence_duration = 0.25
        config.silero_vad.min_speech_duration = 0.05
        config.silero_vad.window_size = 512
        config.sample_rate = 16000
        _vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=60)
        logger.info("Silero VAD initialized (sherpa-onnx built-in, threshold=0.3)")
    except Exception as e:
        logger.warning(f"VAD init failed (non-fatal): {e}")
        _vad = False
    return _vad if _vad is not False else None


def vad_filter(audio: np.ndarray, sample_rate: int = 16000):
    """Filter audio through VAD. Returns speech-only audio, or None if no speech.
    Returns the original audio unchanged if VAD is unavailable (fail-open).
    """
    vad = _init_vad()
    if vad is None:
        return audio  # No VAD — pass through
    try:
        vad.reset()
        # VAD expects contiguous float32 samples in [-1, 1]
        samples = np.ascontiguousarray(audio, dtype=np.float32)
        duration_s = len(samples) / sample_rate
        logger.info(
            f"VAD: processing {duration_s:.2f}s audio (min={samples.min():.4f}, max={samples.max():.4f}, rms={np.sqrt(np.mean(samples**2)):.4f})"
        )

        # Feed in window_size chunks as required by Silero VAD
        window_size = 512
        idx = 0
        while idx + window_size <= len(samples):
            chunk = samples[idx : idx + window_size]
            vad.accept_waveform(chunk)
            idx += window_size
        # Feed any remaining samples (pad with zeros to window_size)
        if idx < len(samples):
            remaining = samples[idx:]
            padded = np.zeros(window_size, dtype=np.float32)
            padded[: len(remaining)] = remaining
            vad.accept_waveform(padded)
        vad.flush()

        segments = []
        while not vad.empty():
            seg = vad.front
            segments.append(np.array(seg.samples, dtype=np.float32))
            vad.pop()
        if not segments:
            logger.info(f"VAD: no speech detected in {duration_s:.2f}s audio chunk")
            return None  # Signal "no speech"
        result = np.concatenate(segments)
        speech_duration = len(result) / sample_rate
        logger.info(
            f"VAD: extracted {speech_duration:.2f}s speech from {duration_s:.2f}s audio"
        )
        return result
    except Exception as e:
        logger.warning(f"VAD filter error (fail-open): {e}")
        return audio  # Fail-open


# ── Post-processing pipeline ───────────────────────────────────────────────────


def cleanup_asr_artifacts(text: str) -> str:
    """Clean up common ASR transcription artifacts.
    Handles orphan dashes, stuttered punctuation, spacing issues, etc.
    """
    if not text:
        return text
    # Remove orphan dashes at word boundaries: "he-. c with" → "c with"
    # Pattern: word fragment ending in dash followed by period/space
    text = re.sub(r"\b\w+-\.\s*", "", text)
    # Remove repeated word+punctuation stutters: "distress-. or distress" → "distress"
    # Pattern: word-. <optional words> same-word → keep just second occurrence
    text = re.sub(r"(\b\w+)-\.\s+(?:\w+\s+)*?\1\b", r"\1", text, flags=re.IGNORECASE)
    # Remove duplicate percentage patterns: "88%. 8%" → "88%"
    text = re.sub(r"(\d+%)\.\s*\d+%", r"\1", text)
    # Remove duplicate period-space-period: ". ." → "."
    text = re.sub(r"\.\s*\.", ".", text)
    # Remove orphan brackets: "[TREATMENT]" → "Treatment:"
    text = re.sub(r"\[([A-Z]+)\]", lambda m: m.group(1).capitalize() + ":", text)
    # Fix spacing around punctuation
    text = re.sub(r"\s+([.,;:!?])", r"\1", text)  # Remove space before punctuation
    text = re.sub(
        r"([.,;:!?])([A-Za-z])", r"\1 \2", text
    )  # Add space after punctuation
    # Collapse multiple spaces
    text = re.sub(r"  +", " ", text)
    # Capitalize first character of text
    text = text.strip()
    if text and text[0].islower():
        text = text[0].upper() + text[1:]
    # Capitalize after period-space (sentence starts)
    text = re.sub(r"(\.\s+)([a-z])", lambda m: m.group(1) + m.group(2).upper(), text)
    return text


def postprocess_results(text: str) -> str:
    """Apply post-processing pipeline.
    Stage 1: User vocabulary (highest confidence — explicit user mappings)
    Stage 2: Abbreviation expansion (before spell check to prevent false corrections)
    Stage 3: Clinical spell correction (SymSpell on already-cleaned text)
    Stage 4: ASR artifact cleanup (orphan dashes, stutters, formatting)
    """
    # Stage 1 — User vocab (explicit corrections first)
    user_vocab = load_user_vocab()
    text = apply_user_vocab(text, user_vocab)
    # Stage 2 — Abbreviation expansion
    abbrevs = load_abbreviations()
    text = expand_abbreviations(text, abbrevs)
    # Stage 3 — Spell correction (catches remaining typos)
    text = medical_spell_correct(text)
    # Stage 4 — Clean up ASR artifacts (orphan dashes, duplicate punctuation, formatting)
    text = cleanup_asr_artifacts(text)
    return text


def transcribe(
    audio_path: Optional[str] = None,
    pcm_data: Optional[bytes] = None,
    audio_data: Optional["np.ndarray"] = None,
) -> Dict[str, Any]:
    """Transcribe audio using LASR-CTC model via helper functions.
    Args:
        audio_path: Path to audio file (PCM data provided if None).
        pcm_data: Raw PCM audio data (path provided if None).
        audio_data: Preprocessed float32 mono 16 kHz array (protocol v2 binary
            frame path, issue #12 — skips preprocess_audio entirely).
    Returns:
        Dict with text, confidence, latency_ms, or error code.
        Structure: {"text": str, "confidence": float, "latency_ms": int}
        Or error response: {"error": str, "code": str}
    """
    global _last_audio_tail
    # Issue #15: a new dictation session (first transcription after ready, or
    # a >2s gap since the previous request) must not inherit the previous
    # session's audio tail — cross-session audio bled into the next transcript.
    if _is_new_transcription_session():
        _last_audio_tail = None
    # ── Task 3.13: Request Tracing ───────────────────────────────────────────────
    request_id = RequestTracer.start_request(action="transcribe")
    start = time.time()
    request_latency_ms = 0

    # Load model (lazy)
    try:
        load_model()
        _model_ready = (
            (_recognizer is not None)
            if INFERENCE_BACKEND == "sherpa"
            else (_tokenizer is not None and _model is not None)
        )
        if not _model_ready:
            RequestTracer.end_request(
                request_id, 0, success=False, error="Model not loaded"
            )
            return create_error_response(
                "Model not loaded", error_type="MODEL_LOAD", code="MODEL_LOAD_FAILED"
            )
    except Exception as e:
        RequestTracer.record_error(request_id, str(e))
        RequestTracer.end_request(request_id, 0, success=False, error=str(e))
        return create_error_response(
            str(e), error_type="MODEL_LOAD", code="MODEL_LOAD_FAILED"
        )
    # Load & resample audio via helper (or take the preprocessed frame array)
    try:
        if audio_data is not None:
            audio = audio_data
        else:
            audio = preprocess_audio(audio_path, pcm_data)
    except Exception as e:
        logger.error(f"[transcribe] Audio load failed: {e}")
        RequestTracer.record_error(request_id, str(e))
        request_latency_ms = int((time.time() - start) * 1000)
        RequestTracer.end_request(
            request_id,
            request_latency_ms,
            success=False,
            error=f"Audio load failed: {str(e)}",
        )
        return create_error_response(
            f"Audio load failed: {str(e)}", error_type="AUDIO", code="AUDIO_LOAD_FAILED"
        )
    # VAD gate — skip transcription if no speech detected
    filtered = vad_filter(audio)
    if filtered is None:
        request_latency_ms = int((time.time() - start) * 1000)
        RequestTracer.end_request(request_id, request_latency_ms, success=True)
        return {
            "text": "",
            "confidence": 0.0,
            "latency_ms": request_latency_ms,
            "backend": INFERENCE_BACKEND,
        }
    audio = filtered

    # Handle audio overlap (prepends tail from previous chunk to avoid losing
    # phonemes at chunk boundaries, e.g. "CPU" → "PU" when "C" is in prev chunk).
    # CTC models use a smaller overlap (100ms) vs attention models (500ms) because
    # large overlaps cause stuttering with CTC but small ones prevent boundary cuts.
    # (_last_audio_tail's global declaration is at the top of this function,
    # alongside the issue-15 session-boundary reset.)
    current_audio = audio
    if INFERENCE_BACKEND == "sherpa":
        tail_samples = int(16000 * 0.1)  # 100ms — just enough for leading consonants
    else:
        tail_samples = int(16000 * 0.5)  # 500ms — attention models need more context
    if _last_audio_tail is not None and len(_last_audio_tail) > 0:
        audio = np.concatenate([_last_audio_tail, current_audio])
    if len(current_audio) > tail_samples:
        _last_audio_tail = current_audio[-tail_samples:].copy()
    else:
        # Audio chunk is shorter than tail_samples - don't store as tail
        # to avoid duplicating entire chunk in next concatenation
        _last_audio_tail = None
    # Run inference via helper
    try:
        inference_result = run_inference(audio)
        if "error" in inference_result:
            return inference_result
        text = inference_result["text"]
        confidence = inference_result["confidence"]
    except Exception as e:
        logger.error(f"[transcribe] Inference failed: {e}")
        return create_error_response(
            f"Inference failed: {str(e)}",
            error_type="INFERENCE",
            code="INFERENCE_FAILED",
        )
    # Post-process via helper
    try:
        global _last_transcript
        stitched_text = stitch_transcripts(_last_transcript, text)
        _last_transcript = text
        final_text = postprocess_results(stitched_text)
    except Exception as e:
        logger.warning(f"[transcribe] Post-processing failed (non-fatal): {e}")
        final_text = stitched_text if "stitched_text" in locals() else text
        confidence = 0.0

    # Update latency and complete request tracing
    request_latency_ms = int((time.time() - start) * 1000)
    RequestTracer.end_request(request_id, request_latency_ms, success=True)

    return {
        "text": final_text,
        "confidence": confidence,
        "latency_ms": request_latency_ms,
        "backend": INFERENCE_BACKEND,
    }


def warmup() -> None:
    """Warm up the model with a dummy inference on a zero tensor.
    Skips warmup if already completed successfully in a previous run
    (indicated by existence of the warmup-complete flag file).

    Retry Logic (Task 4.1, 4.2):
    - Max 3 retries with exponential backoff on transient failures
    - Each retry logs progress with attempt number
    """
    import numpy as np

    # Migration: rename old flag file if it exists (Task 1.4)
    old_flag_path = os.path.join(app_data_dir, "warmup_completed")
    warmup_flag_path = os.path.join(app_data_dir, "warmup-complete")
    if os.path.exists(old_flag_path) and not os.path.exists(warmup_flag_path):
        try:
            os.rename(old_flag_path, warmup_flag_path)
            logger.info("Migrated warmup flag from old filename to new format")
        except Exception as e:
            logger.warning(f"Failed to migrate warmup flag: {e}")
    warmup_flag_path = os.path.join(app_data_dir, "warmup-complete")
    # Determine reference model file for staleness check based on active backend
    if INFERENCE_BACKEND == "sherpa":
        _model_file_for_staleness = next(SHERPA_MODEL_DIR.glob("*.onnx"), None)
    else:
        _model_file_for_staleness = next(MODEL_DIR.glob("*.xml"), None)
    if os.path.exists(warmup_flag_path) and _model_file_for_staleness:
        flag_mtime = os.path.getmtime(warmup_flag_path)
        model_mtime = os.path.getmtime(str(_model_file_for_staleness))
        if flag_mtime > model_mtime:
            logger.info(
                "Warmup already completed in previous run, skipping (model unchanged)"
            )
            _emit_progress(100, "Ready")
            return
        else:
            logger.info("Model files updated since last warmup — re-running warmup")
            try:
                os.unlink(warmup_flag_path)
            except:
                pass
    # Skip warmup if the active backend's model is not loaded
    if INFERENCE_BACKEND == "sherpa":
        if _recognizer is None:
            logger.info("Skipping warmup: sherpa recognizer not loaded")
            return
    else:
        if _model is None:
            logger.info("Skipping warmup: model not loaded")
            return

    # Retry configuration
    max_retries = 3
    base_delay = 1.0  # seconds

    # Issue #15: the historical _emit_progress(80/90) calls that used to run
    # here (before the retry loop) claimed "warming up inference engine" even
    # when every attempt then failed; they are now emitted only after a
    # successful inference, inside the try block below.

    # Attempt warmup with retry logic
    warmup_success = False
    last_error = None

    for attempt in range(1, max_retries + 1):
        start_time = time.time()
        try:
            dummy_audio = np.zeros(16000, dtype=np.float32)
            if INFERENCE_BACKEND == "sherpa":
                # sherpa warmup: run a silent dummy audio clip through the recognizer
                result = _run_sherpa_inference(dummy_audio)
                if "error" in result:
                    raise RuntimeError(result["error"])
            else:
                mel_features = extract_mel_features(dummy_audio)
                # Issue #15: wrap inputs exactly like run_inference() — warmup
                # must exercise the same model contract as serving (the
                # historical positional call validated a different one).
                result = _model({"input_features": mel_features})
            warmup_ms = int((time.time() - start_time) * 1000)
            logger.info(f"WARMUP_MS={warmup_ms}")
            logger.debug("Warming up...")
            _emit_progress(80, "Warming up engine...")
            _emit_progress(90, "Warming up inference engine...")
            warmup_success = True
            break  # Success, exit retry loop
        except Exception as e:
            last_error = e
            if attempt < max_retries:
                delay = base_delay * (
                    2 ** (attempt - 1)
                )  # Exponential backoff: 1s, 2s, 4s
                logger.warning(f"Warmup attempt {attempt}/{max_retries} failed: {e}")
                logger.info(
                    f"PROGRESS: 90|Retrying warmup (attempt {attempt + 1}/{max_retries}) in {delay:.1f}s..."
                )
                time.sleep(delay)
            else:
                logger.warning(
                    f"Warmup failed after {max_retries} attempts (non-fatal): {e}"
                )

    # Save flag only on success
    if warmup_success:
        try:
            # Issue #15: the flag is now written only here — after successful
            # warmup inference — and always through the atomic writer (the
            # historical plain open(w) here could leave a torn flag).
            _write_warmup_flag()
            logger.info(f"Warmup completion flag saved to {warmup_flag_path}")
        except Exception as e:
            logger.warning(f"Could not save warmup flag file: {e}")
    else:
        # Do not save warmup flag on failure
        logger.warning(f"Warmup failed (non-fatal): {last_error}")
        _emit_progress(95, "Warmup failed - continuing without warmup")
        _emit_progress(100, "Warmup failed - continuing")

    # Only show success messages if warmup actually succeeded
    if warmup_success:
        _emit_progress(95, "Warmup complete")
        _emit_progress(100, "Warmup complete")
        _emit_progress(100, "Ready")
        logger.info("Warmup complete")


def _check_dependencies() -> List[Tuple[str, str]]:
    """Verify all required ML dependencies are importable.
    Attempts to import each critical dependency and records any failures.
    This runs BEFORE model loading to produce clear diagnostic output
    instead of silent exit when packages are missing.
    Returns:
        A list of (module_name, error_message) tuples for failed imports.
        An empty list means all dependencies are available.
    """
    if INFERENCE_BACKEND == "sherpa":
        required = ["numpy", "soundfile", "sherpa_onnx"]
    else:
        required = [
            "numpy",
            "scipy",
            "soundfile",
            "torch",
            "transformers",
            "optimum",
            "optimum.intel",
            "openvino",
        ]
    failures: List[Tuple[str, str]] = []
    for mod_name in required:
        try:
            __import__(mod_name)
        except ImportError as e:
            failures.append((mod_name, str(e)))
    return failures


def handle_transcribe_request(request: Dict) -> Dict:
    """Handle transcribe request.
    Args:
        request: JSON request dict with audio_path
    Returns:
        JSON response dict with transcription result or error
    """
    audio_path = request.get("audio_path")
    if not isinstance(audio_path, str) or not audio_path.strip():
        logger.warning(
            f"Invalid audio_path: not a non-empty string (got {type(audio_path).__name__})"
        )
        return create_error_response(
            "Invalid audio_path: must be a non-empty string",
            error_type="INFERENCE",
            code="INVALID_AUDIO_PATH",
        )
    try:
        resolved_path = _resolve_transcription_audio_path(audio_path)
    except (TranscriptionPathOutsideSandbox, OSError, RuntimeError):
        logger.warning(f"Audio path outside sandbox: {audio_path}")
        return create_error_response(
            f"Audio path is outside the permitted sandbox: {audio_path}",
            error_type="INFERENCE",
            code="PATH_OUTSIDE_SANDBOX",
        )
    except ValueError as e:
        logger.warning(f"Invalid audio_path: {e}")
        return create_error_response(
            f"Invalid audio_path: {e}",
            error_type="INFERENCE",
            code="INVALID_AUDIO_PATH",
        )
    # Require a regular FILE (not a directory such as the base itself).
    if not os.path.isfile(resolved_path):
        return create_error_response(
            f"File not found: {resolved_path}",
            error_type="INFERENCE",
            code="FILE_NOT_FOUND",
        )
    # Re-verify containment immediately before consumption to narrow the
    # check-then-use window for junction/symlink swaps inside temp_audio
    # (final-critic finding). Residual race: a same-user local process can
    # still win it; that attacker already owns the account and is outside
    # this boundary's threat model.
    try:
        _resolve_transcription_audio_path(resolved_path)
    except (TranscriptionPathOutsideSandbox, OSError, RuntimeError):
        logger.warning(f"Audio path outside sandbox after re-check: {resolved_path}")
        return create_error_response(
            f"Audio path is outside the permitted sandbox: {resolved_path}",
            error_type="INFERENCE",
            code="PATH_OUTSIDE_SANDBOX",
        )
    return transcribe(resolved_path)


def handle_reload_vocab_request() -> Dict:
    """Handle reload_vocab request.
    Returns:
        JSON response dict
    """
    invalidate_vocab_cache()
    # Issue #15: reload_vocab invalidates the abbreviations cache too.
    invalidate_abbreviations_cache()
    vocab = load_user_vocab(force_reload=True)
    return {"status": "ok", "vocab_count": len(vocab)}


def handle_ping_request() -> Dict:
    """Handle ping request.
    Returns:
        JSON response dict
    """
    # Issue #15: piggyback operator-facing metrics on the ping heartbeat,
    # throttled to once per _METRICS_EMIT_INTERVAL_SECONDS.
    _maybe_emit_metrics("ping")
    return {"status": "pong", "timestamp": time.time()}


def handle_status_request() -> Dict:
    """Handle status request.
    Returns:
        JSON response dict
    """
    uptime = int(time.time() - _worker_start_time) if _worker_start_time else 0
    vocab = load_user_vocab()
    if INFERENCE_BACKEND == "sherpa":
        model_loaded = _recognizer is not None
    else:
        model_loaded = _model is not None
    return {
        "status": "ok",
        "model_loaded": model_loaded,
        "backend": INFERENCE_BACKEND,
        "uptime_seconds": uptime,
        "vocab_count": len(vocab),
    }


# ── Worker protocol v2 (issue #12) ─────────────────────────────────────────
PROTOCOL_VERSION = 1
_WORKER_EVENT_ID = "worker"
_MAX_AUDIO_FRAME_BYTES = 100 * 1024 * 1024  # mirrors main's 100 MB guard
# Issue #15: hard cap on a single stdin envelope line, enforced before parsing
_MAX_ENVELOPE_BYTES = 1024 * 1024
# Issue #15: run the log rotator every N dispatched requests
_ROTATE_EVERY_N_REQUESTS = 50
# Issue #15: minimum interval between operator-facing metrics events
_METRICS_EMIT_INTERVAL_SECONDS = 30.0


def _emit_event(kind: str, **fields: Any) -> None:
    """Emit a structured v2 event envelope on stdout (ready/progress/status/
    backend-changed/metrics)."""
    envelope = {
        "id": _WORKER_EVENT_ID,
        "type": "event",
        "payload": {"kind": kind, **fields},
        "v": PROTOCOL_VERSION,
    }
    print(json.dumps(envelope), flush=True)


def _emit_backend_status(status: str, message: str, error: Optional[str] = None) -> None:
    """Emit a backend-status event (loading/warming/error transitions)."""
    fields = {"status": status, "message": message}
    if error is not None:
        fields["error"] = error
    _emit_event("backend-status", **fields)


def _emit_backend_changed(from_backend: str, to_backend: str, reason: str) -> None:
    """Emit a backend-changed event (issue #15: the silent sherpa→openvino
    fallback flip in main() is now visible to the main process, which forwards
    it to the renderer over the existing backend-status channel)."""
    _emit_event(
        "backend-changed",
        **{"from": from_backend, "to": to_backend, "reason": reason},
    )


def _metrics_snapshot() -> Dict[str, Any]:
    """Collect the operator-facing observability snapshot (issue #15).

    Deliberately redacted for the stdout channel (issue #15 review, PRR-004):
    counts and latency shapes only — never error message bodies or request
    records, which can embed local audio paths. Clinical strings stay in
    worker.log; the metrics event carries no free text.
    """
    snapshot: Dict[str, Any] = {}
    try:
        snapshot["metrics"] = MetricsCollector.get_stats()
    except Exception:
        snapshot["metrics"] = {"error": "unavailable"}
    try:
        stats = ErrorTracker.get_stats()
        snapshot["errors"] = {
            "total_errors": stats.get("total_errors", 0),
            "errors_by_type": dict(stats.get("errors_by_type", {})),
            "recent_errors_count": len(stats.get("recent_errors", [])),
        }
    except Exception:
        snapshot["errors"] = {"error": "unavailable"}
    try:
        stats = RequestTracer.get_stats()
        snapshot["requests"] = {
            key: stats[key]
            for key in (
                "total_requests",
                "total_latency_ms",
                "average_latency_ms",
                "p50_latency_ms",
                "p95_latency_ms",
                "p99_latency_ms",
                "latency_distribution",
            )
            if key in stats
        }
    except Exception:
        snapshot["requests"] = {"error": "unavailable"}
    return snapshot


def _emit_metrics_event(trigger: str) -> None:
    """Emit collected metrics/traces as an event/metrics envelope (issue #15).

    The MetricsCollector/ErrorTracker/RequestTracer data was historically
    logged only; this is the operator-facing emission path over the v2 event
    channel. Never raises — observability must not break the caller.
    """
    try:
        _emit_event("metrics", trigger=trigger, **_metrics_snapshot())
    except Exception as e:
        logger.debug(f"Metrics event emission skipped: {e}")


def _maybe_emit_metrics(trigger: str) -> None:
    """Emit an event/metrics envelope, throttled to once per interval (issue #15)."""
    global _last_metrics_emit
    now = time.time()
    if (
        _last_metrics_emit is not None
        and (now - _last_metrics_emit) < _METRICS_EMIT_INTERVAL_SECONDS
    ):
        return
    _last_metrics_emit = now
    _emit_metrics_event(trigger)


def _emit_progress(percent: int, message: str) -> None:
    """Dual-emit progress: the historical stderr log line (unchanged format)
    plus the structured stdout event envelope the main process now consumes."""
    logger.info(f"PROGRESS: {percent}|{message}")
    _emit_event("progress", percent=percent, message=message)


def _envelope(req_id: str, kind: str, response: Dict[str, Any]) -> Dict[str, Any]:
    """Wrap a handler response dict in a v2 envelope correlated to req_id."""
    return {"id": req_id, "type": kind, "payload": response, "v": PROTOCOL_VERSION}


def _read_envelope_line(stream: Any) -> tuple:
    """Read one newline-terminated envelope line with a hard size cap (issue #15).

    Returns (line, oversized). A line totalling more than _MAX_ENVELOPE_BYTES
    (including its newline) is flagged oversized. Only a TRUNCATED line — one
    that hit the cap before its newline — is drained through to its terminating
    newline; a line that arrived complete in a single read (even at exactly
    cap+1 bytes) is never drained past itself, so the following envelope is
    preserved. EOF returns (b"", False).
    """
    chunk = stream.readline(_MAX_ENVELOPE_BYTES + 1)
    if len(chunk) > _MAX_ENVELOPE_BYTES:
        if not chunk.endswith(b"\n"):
            # Truncated at the cap: drain through the terminating newline so
            # the request framing stays aligned for subsequent envelopes.
            while True:
                rest = stream.readline(_MAX_ENVELOPE_BYTES + 1)
                if rest == b"" or rest.endswith(b"\n"):
                    break
        return chunk, True
    return chunk, False


def _error_envelope(req_id: str, code: str, error: str) -> Dict[str, Any]:
    return _envelope(req_id, "error", {"error": error, "code": code})


def _read_exact(n: int) -> Optional[bytes]:
    """Read exactly n bytes from the worker's binary stdin; None on early EOF."""
    chunks = []
    remaining = n
    while remaining > 0:
        chunk = sys.stdin.buffer.read(remaining)
        if not chunk:
            return None
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _drain_frame_bytes(n: int) -> int:
    """Read and discard n bytes (desync recovery) so a rejected or undecodable
    frame cannot leave the stream mid-frame; the next envelope line is read at
    a clean boundary afterwards."""
    drained = 0
    while drained < n:
        chunk = sys.stdin.buffer.read(min(n - drained, 65536))
        if not chunk:
            break
        drained += len(chunk)
    return drained


def _envelope_validation_error(request: Any) -> Optional[Dict[str, Any]]:
    """Single source of truth for inbound envelope validation — used by the
    dispatch loop AND by the frame-error recovery path, so a recovered
    envelope can never bypass version/shape checks (issue #12)."""
    if not isinstance(request, dict):
        return _error_envelope("unknown", "INVALID_ENVELOPE", "envelope must be a JSON object")
    req_id = request.get("id")
    req_type = request.get("type")
    if (
        not isinstance(req_id, str)
        or not req_id
        or not isinstance(req_type, str)
        or not req_type
    ):
        return _error_envelope(
            "unknown", "INVALID_ENVELOPE", "envelope requires non-empty string 'id' and 'type'"
        )
    if request.get("v") != PROTOCOL_VERSION:
        return _error_envelope(
            req_id, "INVALID_ENVELOPE", f"unsupported protocol version: {request.get('v')}"
        )
    return None


def _resync_to_envelope(max_lines: int = 64) -> Optional[Dict[str, Any]]:
    """After a corrupted/truncated audio frame, scan forward (bounded) for the
    next line that parses as a v2 envelope and return it UNCONSUMED-by-the-
    caller — i.e. the caller dispatches it directly. This preserves the next
    valid request even when a sender moved on before delivering the announced
    frame bytes (final-critic finding, issue #12)."""
    for _ in range(max_lines):
        # Issue #15 review (PRR-007): bound each line like the normal dispatch
        # reader so a corrupted stream cannot balloon memory during resync.
        line = sys.stdin.buffer.readline(_MAX_ENVELOPE_BYTES + 1)
        if not line:
            return None
        line = line.strip()
        if not line:
            continue
        try:
            parsed = json.loads(line.decode("utf-8", errors="replace"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        if (
            isinstance(parsed, dict)
            and isinstance(parsed.get("id"), str)
            and isinstance(parsed.get("type"), str)
        ):
            return parsed
    return None


def _handle_audio_frame_request(request: Dict[str, Any]) -> Dict[str, Any]:
    """Consume the length-prefixed binary audio frame announced by an audio
    header envelope and transcribe it in memory (protocol v2, issue #12 —
    the main process writes no temp WAV; audio never touches disk here)."""
    announced = request.get("bytes")
    if not isinstance(announced, int) or isinstance(announced, bool) or announced <= 0:
        return {
            "error": "audio frame header must carry a positive integer 'bytes' count",
            "code": "INVALID_AUDIO_FRAME",
        }
    if announced > _MAX_AUDIO_FRAME_BYTES:
        # Skip the oversized frame so the stream resyncs at the next envelope.
        _drain_frame_bytes(announced)
        return {
            "error": f"audio frame too large ({announced} bytes)",
            "code": "AUDIO_FRAME_TOO_LARGE",
        }
    audio_bytes = _read_exact(announced)
    if audio_bytes is None:
        return {
            "error": "audio frame ended before the announced byte count",
            "code": "AUDIO_FRAME_SHORT_READ",
        }
    try:
        audio = preprocess_audio(wav_bytes=audio_bytes)
    except (ValueError, OSError, RuntimeError) as e:
        return {
            "error": f"could not decode audio frame: {e}",
            "code": "INVALID_AUDIO_FRAME",
        }
    return transcribe(audio_data=audio)


def handle_v2_request(request: Dict[str, Any]) -> Dict[str, Any]:
    """Dispatch one parsed v2 envelope; returns the correlated response."""
    req_id = request["id"]
    req_type = request["type"]
    if req_type in ("audio", "transcribe-chunk"):
        return _envelope(req_id, "result", _handle_audio_frame_request(request))
    if req_type == "transcribe":
        return _envelope(req_id, "result", handle_transcribe_request(request.get("payload") or {}))
    if req_type == "ping":
        return _envelope(req_id, "result", handle_ping_request())
    if req_type == "reload_vocab":
        return _envelope(req_id, "result", handle_reload_vocab_request())
    if req_type == "status":
        return _envelope(req_id, "result", handle_status_request())
    if req_type == "shutdown":
        _sweep_temp_audio()
        return _envelope(req_id, "result", {"status": "bye", "shutdown": True})
    return _error_envelope(req_id, "INVALID_ACTION", f"Unknown request type: {req_type}")


def main() -> None:
    """Main entry point for the inference worker process.
    Runs message loop with extracted handlers.
    Registers cleanup hooks for proper resource cleanup.
    """
    global _worker_start_time, INFERENCE_BACKEND
    _worker_start_time = time.time()
    logger.info("=" * 60)
    logger.info("Inference worker process started")
    logger.info(f"Python version: {sys.version}")
    logger.info(f"Python executable: {sys.executable}")
    logger.info(f"Python prefix: {sys.prefix}")
    logger.info(f"Platform: {platform.platform()}")
    logger.info("Python sys.path:")
    for p in sys.path:
        logger.info(f"  {p}")
    # ── Task 3.6: Register Cleanup Lifecycle Hooks ───────────────────────────────
    # Register cleanup hooks for proper resource management
    CleanupManager.register_hook(_cleanup_on_exit)
    # Issue #15 review (PRR-001): guarantee the exit path runs even when the
    # dispatch loop exits abnormally (stdin EOF/crash path). The re-entrancy
    # guard on _cleanup_on_exit makes this a single execution alongside the
    # explicit post-loop call.
    atexit.register(_cleanup_on_exit)
    logger.info("Cleanup hooks registered")

    # ── Task 3.17: Initialize Log Rotator ───────────────────────────────────────
    # Configure log rotation for the worker log file
    if "log_file" in globals() and log_file:
        LogRotator.set_log_path(log_file)
        LogRotator.set_max_log_size_mb(10.0)  # Rotate at 10MB
        # Issue #15: the rotator was configured but never invoked anywhere —
        # check it once at startup; the dispatch loop re-checks every 50 requests.
        LogRotator.rotate_if_needed()
        logger.info(f"[LOGROTATE] Log rotation configured: {log_file}")

    # Pre-flight dependency check
    dep_failures = _check_dependencies()
    # Graceful backend fallback: if sherpa_onnx is the ONLY missing package,
    # auto-switch to openvino instead of crashing the worker.
    # This lets the app run on systems where sherpa-onnx is not yet installed
    # while the model bundle is being deployed.
    if dep_failures and INFERENCE_BACKEND == "sherpa":
        failed_names = {n for n, _ in dep_failures}
        if failed_names == {"sherpa_onnx"}:
            logger.warning(
                "sherpa_onnx not installed — automatically falling back to openvino "
                "backend. Install sherpa-onnx>=1.12.21 into the python-runtime to "
                "activate the sherpa backend."
            )
            INFERENCE_BACKEND = "openvino"
            # Issue #15: the fallback flip is no longer silent — the main
            # process forwards this to the renderer over backend-status.
            _emit_backend_changed("sherpa", "openvino", "sherpa_onnx import failed")
            dep_failures = _check_dependencies()  # re-check with openvino deps
    if dep_failures:
        error_msg = "Missing required dependencies:\n"
        for name, err in dep_failures:
            error_msg += f"  - {name}: {err}\n"
        error_msg += f"\nPython executable: {sys.executable}\n"
        error_msg += f"Python prefix: {sys.prefix}"
        logger.critical(error_msg)
        # Protocol v2 (issue #12): structured backend-status event — the main
        # process no longer parses bare stdout dicts.
        _emit_backend_status(
            "error",
            f"Missing {len(dep_failures)} required package(s): {', '.join(n for n, _ in dep_failures)}",
            error="IMPORT_FAILED",
        )
        sys.exit(1)
    logger.info("All required dependencies verified")
    # Load model first
    _model_load_error: Optional[str] = None
    try:
        load_model()
    except Exception as e:
        logger.error(f"Model loading failed: {e}")
        _model_load_error = str(e)
    # Initial warmup
    try:
        warmup()
    except Exception as e:
        logger.error(f"Startup warmup failed: {e}")
    # Log ready state — only emit "Worker ready" (which Electron listens for on
    # stderr) when the model is actually loaded.  A false positive here causes
    # the UI to show a "ready" state while every transcription request fails.
    _model_is_loaded = (
        (_recognizer is not None)
        if INFERENCE_BACKEND == "sherpa"
        else (_model is not None)
    )
    if _model_is_loaded:
        logger.info("Worker ready - waiting for input...")
        # Pre-initialize VAD and SymSpell in background (non-blocking)
        try:
            _init_vad()
            _get_symspell()
        except Exception as e:
            logger.debug(f"Optional component pre-init note: {e}")
    else:
        # Emit a structured error on stdout so Electron can surface it quickly
        # without waiting for the full startup timeout (35 min on first run).
        _emit_backend_status(
            "error",
            "Model failed to load at startup",
            error=_model_load_error or "Model failed to load at startup",
        )
        logger.warning(
            "Worker running but model not loaded — transcription will fail until model is available"
        )
    logger.info("=" * 60)
    # Worker owns its temp_audio base under protocol v2 (create at startup,
    # sweep at shutdown/exit — issue #12 AC2).
    _ensure_temp_audio_base()
    # Main message loop — protocol v2 (issue #12): newline-delimited JSON
    # envelopes correlated by id, binary audio via length-prefixed frames.
    # sys.stdin.buffer is used EXCLUSIVELY (mixing text reads with binary
    # reads on the same fd desyncs the streams); envelope lines are decoded
    # as UTF-8 after the read.
    # Issue #15: envelope lines are read through the size-capped reader; the
    # historical loop header was:
    # for line in sys.stdin.buffer:
    # and a corrupt/hostile writer could balloon memory on an unbounded line
    # before json.loads ever saw it. Oversized lines are drained to their
    # newline and rejected with REQUEST_TOO_LARGE.
    requests_since_rotation = 0
    while True:
        line, oversized = _read_envelope_line(sys.stdin.buffer)
        if not line:
            break
        requests_since_rotation += 1
        if requests_since_rotation >= _ROTATE_EVERY_N_REQUESTS:
            requests_since_rotation = 0
            try:
                LogRotator.rotate_if_needed()
            except Exception as e:
                logger.debug(f"Periodic log rotation check failed: {e}")
        req_id = "unknown"  # reset per line: a malformed line must not inherit
        if oversized:
            logger.warning(
                f"Envelope line exceeded {_MAX_ENVELOPE_BYTES} bytes — rejected"
            )
            print(
                json.dumps(
                    _error_envelope("unknown", "REQUEST_TOO_LARGE", "Request too large")
                ),
                flush=True,
            )
            # Issue #15 review (PRR-003): an oversized line may have been an
            # audio header whose announced frame bytes follow it — without
            # recovery those binary bytes would be parsed as the next envelope
            # and permanently desync the stream. Scan forward for the next
            # valid envelope and dispatch it (same recovery as frame errors).
            recovered = _resync_to_envelope()
            if recovered is not None:
                validation_error = _envelope_validation_error(recovered)
                if validation_error is not None:
                    print(json.dumps(validation_error), flush=True)
                else:
                    response = handle_v2_request(recovered)
                    print(json.dumps(response), flush=True)
                    if isinstance(response.get("payload"), dict) and response[
                        "payload"
                    ].get("shutdown"):
                        break
            continue
        line = line.strip()  # the previous request's id in its error envelope
        if not line:
            continue
        try:
            request = json.loads(line.decode("utf-8", errors="replace"))
            validation_error = _envelope_validation_error(request)
            if validation_error is not None:
                print(json.dumps(validation_error), flush=True)
                continue
            req_id = request["id"]
            req_type = request["type"]
            payload = request.get("payload") or {}
            # Only validate schema for path-based transcribe requests (ping/
            # status/reload_vocab/audio frames don't carry audio_path and would
            # be falsely rejected). The sandbox catch MUST stay ahead of the
            # generic ValueError catch so escapes emit PATH_OUTSIDE_SANDBOX.
            if req_type == "transcribe":
                try:
                    validate_transcription_request(
                        {"audio_path": payload.get("audio_path")}
                    )
                except (TranscriptionPathOutsideSandbox, OSError, RuntimeError) as e:
                    logger.warning(f"Request validation failed: {e}")
                    print(
                        json.dumps(
                            _error_envelope(req_id, "PATH_OUTSIDE_SANDBOX", f"Invalid request format: {e}")
                        ),
                        flush=True,
                    )
                    continue
                except ValueError as e:
                    logger.warning(f"Request validation failed: {e}")
                    print(
                        json.dumps(
                            _error_envelope(req_id, "INVALID_REQUEST_FORMAT", f"Invalid request format: {e}")
                        ),
                        flush=True,
                    )
                    continue
            response = handle_v2_request(request)
            print(json.dumps(response), flush=True)
            if isinstance(response.get("payload"), dict) and response["payload"].get(
                "shutdown"
            ):
                break
            # Frame-error recovery: the announced bytes may have been truncated
            # or corrupted in a way that consumed the next envelope's head.
            # Scan forward (bounded) for the next valid envelope and dispatch
            # it, so a single bad frame never strands later requests.
            if (
                response.get("type") == "result"
                and isinstance(response.get("payload"), dict)
                and response["payload"].get("code")
                in ("INVALID_AUDIO_FRAME", "AUDIO_FRAME_SHORT_READ")
            ):
                recovered = _resync_to_envelope()
                if recovered is not None:
                    logger.warning(
                        f"Resynced stream to next envelope after frame error "
                        f"(recovered id={recovered.get('id')})"
                    )
                    # Recovered envelopes go through the SAME validation as
                    # normal dispatch (shape + protocol version).
                    validation_error = _envelope_validation_error(recovered)
                    if validation_error is not None:
                        print(json.dumps(validation_error), flush=True)
                        continue
                    response = handle_v2_request(recovered)
                    print(json.dumps(response), flush=True)
                    if isinstance(response.get("payload"), dict) and response[
                        "payload"
                    ].get("shutdown"):
                        break
        except json.JSONDecodeError as e:
            logger.error(f"Invalid request line received. Error: {e}")
            print(
                json.dumps(
                    _error_envelope(
                        "unknown", "INVALID_ENVELOPE", f"Malformed request line: {e}"
                    )
                ),
                flush=True,
            )
        except Exception as e:
            logger.exception(f"Fatal error processing request: {e}")
            print(
                json.dumps(
                    _error_envelope(
                        req_id if isinstance(req_id, str) else "unknown",
                        "FATAL_ERROR",
                        str(e),
                    )
                ),
                flush=True,
            )
    # Issue #15 review (PRR-001): the cleanup hook was registered but nothing
    # ever invoked it (execute_hooks() lived only inside the function itself),
    # so the exit path never ran in production. Run it explicitly on the
    # graceful-exit path; the atexit registration below covers abnormal exits.
    _cleanup_on_exit()


_cleanup_completed = False  # issue #15 review (PRR-001): re-entrancy guard


def _cleanup_on_exit() -> None:
    """Cleanup function called on worker exit.

    Issue #15: this function historically assigned the module-global _model
    without a `global` declaration, so the guard read raised UnboundLocalError
    on every exit and the single function-level except swallowed it — skipping
    GC, final metrics, and CleanupManager.execute_hooks(). The sections are
    now individually guarded (one failing section must not skip the rest) and
    the function runs to completion in both model states. Wired (PRR-001
    review finding): main() calls it after the dispatch loop ends, and main()
    also registers it with atexit for abnormal exits; the guard below makes
    the double registration a single execution.
    """
    global _cleanup_completed
    if _cleanup_completed:
        return
    _cleanup_completed = True
    global _model
    logger.info("=" * 60)
    logger.info("Starting cleanup on exit...")
    # Section 1: caches (audio / model / vocabulary / abbreviations)
    try:
        logger.info("Clearing audio cache...")
        AudioCache.clear_cache()
        logger.info("Clearing model cache...")
        ModelCache.clear_cache()
        logger.info("Invalidating caches...")
        invalidate_vocab_cache()
        invalidate_abbreviations_cache()
    except Exception as e:
        logger.error(f"Cache cleanup section failed: {e}", exc_info=True)
    # Section 2: model teardown + garbage collection
    try:
        if _model is not None:
            logger.info("Model deleted from memory")
        _model = None
        logger.info("Running garbage collection...")
        collected = gc.collect()
        logger.info(f"Garbage collection freed {collected} objects")
    except Exception as e:
        logger.error(f"Model teardown section failed: {e}", exc_info=True)
    # Section 3: registered cleanup hooks
    try:
        CleanupManager.execute_hooks()
    except Exception as e:
        logger.error(f"Cleanup hooks section failed: {e}", exc_info=True)
    # Section 4 (last): final observability — logs (arity-fixed) and the
    # shutdown event/metrics envelope, so the snapshot reflects post-teardown
    # state and no earlier section failure can suppress it.
    try:
        logger.info(f"Final metrics: {MetricsCollector.get_stats()}")
        logger.info(f"Audio cache stats: {AudioCache.get_stats()}")
        logger.info(f"Model cache stats: {ModelCache.get_stats()}")
        _emit_metrics_event("shutdown")
        logger.info("Cleanup completed")
    except Exception as e:
        logger.error(f"Final metrics section failed: {e}", exc_info=True)


if __name__ == "__main__":
    import multiprocessing

    multiprocessing.freeze_support()  # Required for bundled Windows exe
    try:
        main()
    except Exception as e:
        import traceback

        error_detail = traceback.format_exc()
        sys.stderr.write(
            f"FATAL: Unhandled exception in inference worker:\n{error_detail}\n"
        )
        sys.stderr.flush()
        try:
            # Protocol v2 (issue #12): correlated error envelope (id "worker-crash"
            # — the crash is not attributable to a single request id).
            print(
                json.dumps(
                    _error_envelope("worker-crash", "WORKER_CRASH", f"Worker crashed: {e}")
                ),
                flush=True,
            )
        except Exception:
            pass
        sys.exit(2)
