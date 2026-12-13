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
import math
import re
import unicodedata
import shutil
import gc
from pathlib import Path
from typing import Dict, Any, List, Tuple, Optional, Callable
from functools import wraps
import platform

# ── Thread pool sizing ────────────────────────────────────────────────────────
# MUST be resolved before importing numpy, torch, openvino, or transformers.
# Libraries read these at import time to size their thread pools.
# Issue #25 (F-090): the pool budget is CPU-derived (max(2, min(cores, 8)))
# with the OMSAT_NUM_THREADS override. The Electron main exports the RESOLVED
# value as OMSAT_NUM_THREADS, so spawned workers agree with their parent by
# construction; standalone runs (profiling, tests) derive from the host.
# INTER_OP stays 1: inter-op parallelism splits small graphs across threads
# and degrades single-stream latency for this workload (deliberate constant).

def derive_thread_count() -> int:
    """CPU-derived worker thread budget (issue #25 / F-090).

    OMSAT_NUM_THREADS overrides when it parses to a positive integer
    (blank, invalid, and non-positive values fall through); otherwise
    max(2, min(physical_cores, 8)) with logical-count fallbacks.
    """
    raw = os.getenv("OMSAT_NUM_THREADS")
    if raw is not None and raw.strip() != "":
        try:
            value = int(raw)
        except ValueError:
            value = 0
        if value >= 1:
            return value
    physical = None
    try:
        import psutil

        physical = psutil.cpu_count(logical=False)
    except Exception:
        physical = None
    cores = physical or os.cpu_count() or 2
    return max(2, min(cores, 8))


DERIVED_THREADS = derive_thread_count()

os.environ.setdefault("OMP_NUM_THREADS", str(DERIVED_THREADS))
os.environ.setdefault("MKL_NUM_THREADS", str(DERIVED_THREADS))
os.environ.setdefault("TBB_NUM_THREADS", str(DERIVED_THREADS))
os.environ.setdefault("OPENBLAS_NUM_THREADS", str(DERIVED_THREADS))
os.environ.setdefault("INTRA_OP_NUM_THREADS", str(DERIVED_THREADS))
os.environ.setdefault("INTER_OP_NUM_THREADS", "1")
os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_OFFLINE"] = "1"
# ── Backend selection ─────────────────────────────────────────────────────────
# "sherpa"   (default) uses the sherpa-onnx MedASR INT8 CTC path (backend B).
# "openvino"            uses the OpenVINO LASR-CTC path (backend A).
# Set INFERENCE_BACKEND=openvino in the environment to revert to backend A.
# Passed from Electron main process via the worker spawn env.
# Issue #39 (F-086): canonicalize to the DISPATCH name — every downstream
# compare is `== "sherpa"` else openvino, so the captured value must be one of
# those two names (a set-but-empty or garbage value used to silently select the
# OpenVINO path while ready/status could report the raw string).
_raw_backend = (os.getenv("INFERENCE_BACKEND") or "sherpa").strip().lower()
INFERENCE_BACKEND = "sherpa" if _raw_backend in ("", "sherpa") else "openvino"
# ── Heavy ML imports (after thread pool caps are applied) ─────────────────────
import numpy as np

_sys.stderr.write("DIAG: numpy imported\n")
_sys.stderr.flush()
import scipy.signal as _sps

_sys.stderr.write("DIAG: scipy imported\n")
_sys.stderr.flush()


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
        # Issue #40 (F-097): keep exactly backup_count - 1 files — the new
        # backup created by rotation brings the total back to backup_count.
        # max(0, ...) keeps the standalone formula safe for tiny inputs.
        keep = max(0, len(backup_files) - (cls._backup_count - 1))
        files_to_delete = backup_files[:keep]
        for old_file in files_to_delete:
            try:
                old_file.unlink()
                logger.debug(f"[LOGROTATE] Removed old backup: {old_file.name}")
            except OSError as e:
                logger.warning(f"[LOGROTATE] Failed to remove {old_file}: {e}")

    @classmethod
    def _live_log_handler(cls) -> Optional[logging.FileHandler]:
        """Find the root-logger FileHandler currently writing the live log.

        Located by baseFilename with abspath+normcase normalization so
        mixed-separator Windows paths still match (issue #39 F-038).
        """
        if not cls._log_file_path:
            return None
        # realpath (not just abspath+normcase): on Windows, Path.resolve()
        # upstream expands 8.3 short names (e.g. GitHub runners' RUNNER~1),
        # so the handler's baseFilename may be the LONG form while callers
        # hold the SHORT form of the same file — string comparison misses;
        # realpath canonicalizes both (CI-Windows finding, PR #55).
        target = os.path.realpath(str(cls._log_file_path))
        for weak_ref in list(getattr(logging, "_handlerList", [])):
            handler = weak_ref()
            if handler is None:
                continue
            base = getattr(handler, "baseFilename", "")
            if base and os.path.realpath(base) == target:
                return handler
        return None

    @classmethod
    def _reattach_log_handler(cls) -> None:
        """Attach a fresh FileHandler for the (recreated) live log — exactly once."""
        if not cls._log_file_path:
            return
        try:
            fresh = logging.FileHandler(cls._log_file_path, mode="a", encoding="utf-8")
            fresh.setFormatter(
                logging.Formatter("%(asctime)s [%(levelname)s] %(message)s")
            )
            logging.getLogger().addHandler(fresh)
        except OSError as e:
            logger.warning(f"[LOGROTATE] Could not re-attach log handler: {e}")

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

            # Issue #39 (F-038): the FileHandler used to keep its fd on the
            # renamed file across rotation — on POSIX every post-rotation
            # record landed on the backup while worker.log stayed empty and
            # the size trigger never re-fired; on Windows the rename failed
            # outright. Close and detach the live handler FIRST so the rename
            # succeeds on both platforms, then re-attach a fresh handler on
            # every path below (exactly once, in the finally).
            live_handler = cls._live_log_handler()
            if live_handler is not None:
                try:
                    logging.getLogger().removeHandler(live_handler)
                finally:
                    live_handler.close()

            renamed = False
            try:
                # Rename current log to backup
                cls._log_file_path.rename(backup_path)
                # Create new empty log file
                cls._log_file_path.parent.mkdir(parents=True, exist_ok=True)
                open(cls._log_file_path, "w", encoding="utf-8").close()
                renamed = True
            finally:
                cls._reattach_log_handler()

            if renamed:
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
            # append starts from the (now empty) end of file. (Post-F-038 the
            # handler is closed before the rename, so this path is nearly
            # unreachable — kept as belt-and-braces for a foreign handle.)
            try:
                if cls._log_file_path and cls._log_file_path.exists():
                    with open(cls._log_file_path, "w", encoding="utf-8"):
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
_RESERVED_DEVICE_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)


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
    # (only a whole ".." component is traversal; "x..y" is a legal name)
    if path.count("\\") > 100 or path.count("/") > 100:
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
            if part_str == "..":
                return None
            # Skip drive letter on Windows (e.g., 'C:\\')
            if len(part_str) == 2 and part_str[1] == ":":
                continue
            # Check for dangerous characters in path components
            if any(c in part_str for c in ["<", ">", "|", "*", "?"]):
                return None
            # Windows reserved device names: a component that is EXACTLY a
            # reserved name (case-insensitive, e.g. CON, aux) is rejected, on
            # every component. A name that merely starts with one or carries
            # an extension (Con.Smith, aux.team, CON.txt) is accepted, so an
            # existing profile path such as C:\Users\Con.Smith still works.
            if part_str.upper() in _RESERVED_DEVICE_NAMES:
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
# Main always passes its userData path. If it was passed but failed
# validation, app_data_dir is the worker's own fallback directory, which main
# never writes: the worker then applies no vocabulary rather than a file the
# UI does not show (review of #77, FB-22).
def _user_data_path_rejected(electron_path: Optional[str]) -> bool:
    """True when main passed a userData path that failed validation."""
    return bool(electron_path and electron_path.strip()) and (
        _validate_user_data_path(electron_path) is None
    )


_electron_user_data_rejected = _user_data_path_rejected(electron_user_data)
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
    log_handlers.append(logging.FileHandler(log_file, mode="a", encoding="utf-8"))
except Exception as e:
    # Explicitly log warning to stderr if file logging fails
    sys.stderr.write(
        f"Warning: Failed to create log file in {app_data_dir}: {e}. File logging will be disabled.\n"
    )
    pass  # Fallback to stderr only if file logging fails
# Issue #39 (F-089): an unknown LOG_LEVEL used to fall back to INFO silently;
# warn on stderr (the file handler does not exist yet) naming the value.
_resolved_log_level = getattr(logging, log_level, None)
if not isinstance(_resolved_log_level, int):
    sys.stderr.write(
        f"Warning: unknown LOG_LEVEL={log_level!r}; falling back to INFO\n"
    )
    sys.stderr.flush()
    _resolved_log_level = logging.INFO
logging.basicConfig(
    level=_resolved_log_level,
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
    # Idempotence guard (issue #38, F-047): if the unified flag already exists
    # there is nothing to migrate - return before resolving the legacy location.
    if os.path.exists(os.path.join(app_data_dir, "warmup-complete")):
        logger.debug("startup-state migration skipped: unified warmup flag already present")
        return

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

# Global variables for model/processor
_model = None  # type: Optional[Any]  # Will be openvino.CompiledModel or Any
# Vocabulary cache
_user_vocab_cache = None
_user_vocab_mtime = 0
_user_vocab_size = -1
_user_vocab_path = None
_vocab_regex_cache: dict = {}  # Pre-compiled patterns keyed by lowercased wrong term
# Abbreviations cache (issue #15: mtime+size keyed per the issue design)
_abbreviations_cache = None  # type: Optional[Dict[str, str]]
_abbreviations_mtime = 0.0
_abbreviations_size = -1
_abbreviations_stage_state = "unknown"
# Operator-facing metrics emission throttle (issue #15)
_last_metrics_emit = None  # type: Optional[float]


# ── Phase 1: Medical spell checker ────────────────────────────────────────────
_symspell = None  # SymSpell instance, or False (load failed/unavailable)
_spelling_stage_state = "unknown"

# ── Voice Activity Detection (Silero VAD via sherpa-onnx) ─────────────────────
_vad = None  # VoiceActivityDetector instance, or False (unavailable)
_vad_stage_state = "unknown"


# Worker startup time for uptime tracking
_worker_start_time = None


# ── Task 3.6: Cleanup Lifecycle Hooks ───────────────────────────────────────
class CleanupManager:
    """Exit-path hook executor (issue #40 F-033).

    The historical register_hook API is deleted (its only caller was the
    self-registration removed by F-033), so _cleanup_hooks is currently empty;
    the class remains as the guarded executor invoked from _cleanup_on_exit's
    final section.
    """

    _cleanup_hooks: List[Callable[[], None]] = []
    _is_closing = False

    @classmethod
    def execute_hooks(cls) -> None:
        """Execute any registered cleanup hooks in order (currently none —
        see the class docstring). Logs errors but doesn't raise exceptions to
        prevent shutdown from failing due to one bad hook.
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


# OpenVINO configuration presets (issue #25 / F-090): thread values derive
# from the same CPU-derived budget as the pool pins. TUNED targets latency on
# the host; BASELINE is the conservative profile. CPU_THREADS_NUM is the
# legacy OpenVINO synonym for INFERENCE_NUM_THREADS and must stay in sync.
OV_CONFIG_TUNED = {
    "PERFORMANCE_HINT": "LATENCY",
    "NUM_STREAMS": "1",
    "INFERENCE_NUM_THREADS": str(DERIVED_THREADS),
    "CPU_THREADS_NUM": str(DERIVED_THREADS),
    "COMPILATION_NUM_THREADS": str(max(1, min(2, DERIVED_THREADS // 2))),
    "AFFINITY": "NONE",
}
OV_CONFIG_BASELINE = {
    "PERFORMANCE_HINT": "LATENCY",
    "NUM_STREAMS": "1",
    "INFERENCE_NUM_THREADS": str(max(2, DERIVED_THREADS // 2)),
    "CPU_THREADS_NUM": str(max(1, DERIVED_THREADS // 2)),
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
# Correctly spelled clinical words Stage 3 must never change (issue #72, D-13).
# Generated by scripts/generate-clinical-lexicon.js; one lowercase word per line.
CLINICAL_LEXICON_PATH = (
    Path(__file__).parent.parent / "data" / "vocabulary" / "clinical_lexicon.txt"
)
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
# Shared with src/main/vocabulary.ts (MAX_VOCABULARY_ENTRIES): main refuses an
# add past this count and this worker applies every entry up to it. The two
# values are pinned equal by src/main/__tests__/vocabulary-limit.test.ts.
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
        # Issue #40 (F-040): truncate at the tracker boundary — the
        # in-memory ring never holds more than 200 chars of any message.
        error_record = {
            "type": error_type,
            "msg": error_msg[:200],
            "code": code,
        }
        cls._last_errors.append(error_record)
        if len(cls._last_errors) > cls._max_errors_to_store:
            cls._last_errors.pop(0)
        logger.error(f"[ERROR] {error_type}: {error_msg[:200]}")

    @classmethod
    def get_stats(cls) -> Dict[str, Any]:
        """Get error statistics.
        Returns:
            Dictionary with error counts only (total_errors, errors_by_type,
            recent_errors_count) — verbatim message bodies never leave the
            tracker boundary (worker.log is the designated text sink).
        """
        # Issue #40 (F-040): counts only — verbatim message bodies never
        # leave the tracker boundary (worker.log remains the text sink).
        return {
            "total_errors": sum(cls._error_counts.values()),
            "errors_by_type": cls._error_counts.copy(),
            "recent_errors_count": len(cls._last_errors),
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


# Staged-write debris from a kill between staged write and rename (issue #38,
# F-045): the known sibling names the worker-side and main-side atomic writes
# stage next to their final files in the shared app-data directory. Swept at
# startup so debris never outlives the boot that finds it.
# A staged file younger than this may belong to a save in progress in the main
# process (user_vocab.json.tmp is renamed within milliseconds), so it is left.
_STALE_TMP_MIN_AGE_SECONDS = 60.0
_STALE_TMP_FILE_NAMES = (
    "warmup-complete.tmp",
    "user_vocab.json.tmp",
    "worker.pid.tmp",
)


def _ensure_temp_audio_base() -> Path:
    """Create (worker-owned, issue #12) the temp_audio containment base.

    Under protocol v2 the main process writes no temp WAV files; this worker
    owns the directory lifecycle (create at startup, sweep at shutdown).
    Also sweeps staged .tmp siblings (F-045) so a killed atomic write leaves
    no durable debris in the app-data directory."""
    base = _get_temp_audio_base()
    sweep_dir = base.parent
    for staged_name in _STALE_TMP_FILE_NAMES:
        staged_path = sweep_dir / staged_name
        try:
            # Same precheck as _sweep_temp_audio: only regular files are
            # swept. A directory (or junction) planted at a staged name is
            # skipped deliberately, not discovered as an unlink OSError.
            if staged_path.is_symlink() or not staged_path.is_file():
                continue
            if time.time() - staged_path.stat().st_mtime < _STALE_TMP_MIN_AGE_SECONDS:
                continue
            staged_path.unlink()
        except OSError as e:
            logger.debug(f"startup tmp sweep skipped {staged_path}: {e}")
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


def extract_mel_features(audio: np.ndarray) -> np.ndarray:
    """Extract mel-frequency features from raw audio using scipy.signal.
    Args:
        audio: Raw audio samples (1D numpy array, 16-bit PCM or float32)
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
    return result


def ctc_greedy_decode(logits: Any, tokenizer: Any) -> Tuple[str, float]:
    """Greedy CTC decoder with probability-normalized confidence (issue #39).

    Resolves the input to an ndarray BEFORE any shape logic (type first, then
    shape — the pre-fix code squeezed the batch dimension only for inputs that
    were already ndarrays, so OpenVINO's OVDict output reached the decode loop
    as a (1, T, V) array and plain ndarrays hit the ndarray.data memoryview
    trap; audit F-172 / F-036).

    Args:
        logits: Model output. Accepted shapes (in resolution order):
            np.ndarray — used as-is (never touches ndarray.data).
            mapping (dict/OVDict-like with .keys) — first output's array.
            object with .data — legacy wrapper shape (kept for the existing
                suite's mocks); np.asarray of its .data.
            anything array-like — np.asarray conversion.
        tokenizer: PreTrainedTokenizerFast for decoding token IDs
    Returns:
        Tuple of (text: str, confidence: float) decoded text and the mean
        softmax probability (max over the vocab axis) of the non-blank
        frames — always within [0, 1] (issue #39, F-037; exposed to
        consumers alongside the worker's confidence_is_probability flag).
    Raises:
        TypeError: If tokenizer is not provided
    """
    # ── Type resolution BEFORE shape logic (F-172/F-036) ──────────────────────
    if isinstance(logits, np.ndarray):
        arr = logits
    elif isinstance(logits, dict) or hasattr(logits, "keys"):
        values = list(logits.values())
        if not values:
            logger.error("CTC decode: logits mapping has no outputs")
            return ("", 0.0)
        arr = np.asarray(values[0])
    elif hasattr(logits, "data"):
        # Legacy `.data`-bearing wrapper (never a plain ndarray — caught above,
        # so this cannot hit ndarray.data's memoryview).
        arr = np.asarray(logits.data)
    else:
        arr = np.asarray(logits)
    # Validate input
    if arr is None:
        logger.error("CTC decode: logits is None")
        return ("", 0.0)
    # Extract batch 0, shape (T, vocab_size)
    if arr.ndim == 3 and arr.shape[0] == 1:
        arr = arr[0]
    elif arr.ndim != 2:
        logger.error(f"CTC decode: Unexpected logits shape {arr.shape}")
        return ("", 0.0)
    # Empty array validation
    if arr.size == 0 or len(arr) == 0:
        return ("", 0.0)
    # ── Confidence: softmax over the vocab axis (F-037) ──────────────────────
    # Numerically stable: probs.max() <= 1.0 exactly (exp(-inf) underflow keeps
    # the dominant logit's probability at 1/sum <= 1), so the returned mean is
    # always within [0, 1] by construction.
    z = arr - arr.max(axis=-1, keepdims=True)
    probs = np.exp(z)
    probs /= probs.sum(axis=-1, keepdims=True)
    max_probs = probs.max(axis=-1)
    # Use argmax over the same probabilities for token selection
    ids = probs.argmax(axis=-1)  # (T,)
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
    # Confidence: mean of the per-frame softmax maxima over non-blank frames
    # (max_probs is computed from the softmax above, so this is in [0, 1]).
    if non_blank_positions:  # Check if we have non-blank positions
        confidence = float(max_probs[non_blank_positions].mean())
    else:
        confidence = 0.0
    return text, confidence


def get_user_vocab_path() -> Optional[Path]:
    """Get the path to user_vocab.json: userData/user_vocab.json only.

    Returns:
        Path to user_vocab.json file, or None when no userData path is set
        (the worker then has no vocabulary)
    """
    global _user_vocab_path
    if _user_vocab_path:
        return _user_vocab_path
    # The one vocabulary file is user_vocab.json in app_data_dir, which is the
    # validated ELECTRON_USER_DATA_PATH main passes, so it is the file main
    # writes. The legacy-chain lookup and the cwd/repository fallbacks are
    # gone; older builds' file is imported by main at startup. If main's path
    # failed validation, app_data_dir is the worker's own fallback directory:
    # no vocabulary then, never a file main does not manage.
    if _electron_user_data_rejected:
        return None
    if not app_data_dir:
        # Dead in practice: _resolve_app_data_dir never returns empty. No
        # vocabulary, never the cwd; not cached so a later app_data_dir is
        # honoured.
        return None
    _user_vocab_path = Path(app_data_dir).resolve() / "user_vocab.json"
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
    # Issue #40 (F-054): the caller (load_model) already resolved ov_config
    # through manage_model_cache — no second setup pass here.
    logger.info(f"Compiling OpenVINO model from: {model_dir / 'openvino_model.xml'}...")
    _ov_core = _OVCore()
    _model = _ov_core.compile_model(
        model=str(model_dir / "openvino_model.xml"), device_name="CPU", config=ov_config
    )
    _emit_progress(75, "Model compiled — running warmup inference...")
    _warmup_inference(_model)
    _emit_progress(90, "Warmup complete — model ready")
    elapsed = time.monotonic() - start_time
    logger.info(f"Model loaded successfully in {elapsed:.2f}s")
    logger.info("=" * 60)
    # Issue #15: this loader no longer writes the warmup flag either —
    # warmup() is the single production writer, and it writes only after its
    # own warmup inference succeeds (with the retry logic applied uniformly
    # to both backends).
    # Issue #39 (F-088): the ready event carries the ACTIVE backend so main
    # derives its backend reporting from the worker, not local env.
    _emit_event("ready", timestamp=time.time(), backend=INFERENCE_BACKEND)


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
    start = time.monotonic()
    validate_sherpa_model_files(SHERPA_MODEL_DIR)
    _emit_progress(30, "Model files validated — importing sherpa_onnx...")
    try:
        import sherpa_onnx  # type: ignore[import]
    except ImportError as e:
        raise RuntimeError(
            f"sherpa-onnx package not installed: {e}. "
            f"Run: pip install sherpa-onnx==1.13.8"
        ) from e
    _raw_threads = os.getenv("SHERPA_NUM_THREADS")
    # Issue #39 (F-087): a set-but-empty SHERPA_NUM_THREADS used to crash the
    # loader with ValueError on int(""); guard the parse and fall back to the
    # derived default. Issue #25 (F-090): that default is the shared
    # CPU-derived budget — the Electron parent exports the RESOLVED value as
    # OMSAT_NUM_THREADS, so this agrees with the pool pins by construction;
    # an explicit SHERPA_NUM_THREADS still wins (only the default was frozen).
    if _raw_threads is None or _raw_threads.strip() == "":
        num_threads = derive_thread_count()
    else:
        try:
            num_threads = int(_raw_threads)
            if num_threads < 1:
                # Same family as F-087: int('0') parses fine but is not a
                # valid thread count; fall back like the invalid case.
                raise ValueError(num_threads)
        except ValueError:
            num_threads = derive_thread_count()
            logger.warning(
                f"Ignoring invalid SHERPA_NUM_THREADS={_raw_threads!r}; "
                f"using derived default ({num_threads})"
            )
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
    elapsed = time.monotonic() - start
    _emit_progress(90, f"sherpa-onnx recognizer ready in {elapsed:.2f}s")
    logger.info(f"System — backend: sherpa-onnx | num_threads: {num_threads}")
    # Issue #15: this loader no longer writes the warmup flag. The historical
    # write here recorded warmup completion BEFORE warmup() ran any inference,
    # and warmup()'s valid-flag skip then suppressed the warmup entirely on the
    # sherpa path. warmup() alone writes the flag, after real inference.
    # Issue #39 (F-088): ready carries the ACTIVE backend name.
    _emit_event("ready", timestamp=time.time(), backend=INFERENCE_BACKEND)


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
    # Issue #39 (F-089): unknown values used to fall through to the tuned
    # profile silently; warn so a typo is visible instead of silent.
    ov_config_mode = os.getenv("OV_CONFIG_MODE", "tuned")
    if ov_config_mode == "baseline":
        ov_config.update(OV_CONFIG_BASELINE)
        logger.info("Using OV_CONFIG_BASELINE configuration")
    elif ov_config_mode == "tuned":
        ov_config.update(OV_CONFIG_TUNED)
        logger.info("Using OV_CONFIG_TUNED configuration")
    else:
        logger.warning(
            f"Ignoring unknown OV_CONFIG_MODE={ov_config_mode!r}; "
            f"falling back to OV_CONFIG_TUNED"
        )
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
    # Issue #40 (F-054): single validation entry point. _setup_cache_directory
    # creates the dir, runs validate_and_cleanup_ov_cache (which resolves
    # zero-byte and unreadable-size corruption in place — the historical
    # os.remove branch here could never delete a non-empty directory, and the
    # separate _has_corrupted_cache pre-scan doubled the walk), and probes
    # writability. Disclosed narrowing vs the old inline walk: a file whose
    # size reads fine but whose CONTENT is unreadable is only unlinked when
    # the predicate already fired; left in place it degrades to a kernel
    # recompile, never to a wrong transcription.
    return _setup_cache_directory(hf_home, {})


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
        # Issue #39 (F-089): OV_CONFIG_MODE only configures the OpenVINO path;
        # say so instead of letting a set value look effective under sherpa.
        if os.getenv("OV_CONFIG_MODE"):
            logger.info(
                "OV_CONFIG_MODE is inert under the sherpa backend "
                "(OpenVINO-only setting)"
            )
        _load_sherpa_model()
        return
    if _model is not None and _tokenizer is not None:
        return
    # Issue #40 (F-054): cache setup happens exactly once per load, in the
    # compile block below (the historical early manage_model_cache call ran
    # the validation walk twice per load).
    logger.info("=" * 60)
    _emit_progress(0, "Loading model...")
    _emit_progress(10, "Initializing AI engine...")
    logger.info(f"Loading LASR-CTC medical model from local directory: {MODEL_DIR}")
    start = time.monotonic()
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
        # Issue #40 (F-054): one corrupted-scan predicate. _has_corrupted_cache
        # walks the tree once; only when it reports corruption does the
        # cleanup walk run (clean dirs cost a single pass).
        corrupted_found = _has_corrupted_cache(cache_dir)
        if corrupted_found:
            for root, dirs, files in os.walk(cache_dir):
                for file in files:
                    filepath = os.path.join(root, file)
                    try:
                        if os.path.getsize(filepath) == 0:
                            logger.warning(f"Removing zero-byte cache file: {filepath}")
                            os.unlink(filepath)
                        else:
                            with open(filepath, "rb") as f:
                                f.read(1)
                    except (OSError, IOError) as e:
                        logger.warning(f"Removing corrupted cache file {filepath}: {e}")
                        try:
                            os.unlink(filepath)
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
    global _abbreviations_stage_state
    try:
        stat = ABBREV_PATH.stat()
        current_mtime = stat.st_mtime
        current_size = stat.st_size
    except FileNotFoundError:
        _abbreviations_stage_state = "missing"
        logger.warning(
            f"Abbreviation file not found: {ABBREV_PATH}, returning empty dict"
        )
        return {}
    except OSError as e:
        _abbreviations_stage_state = "failed"
        logger.warning(f"Failed to stat abbreviation file {ABBREV_PATH}: {e}")
        return {}
    if (
        _abbreviations_cache is not None
        and current_mtime == _abbreviations_mtime
        and current_size == _abbreviations_size
    ):
        _abbreviations_stage_state = "active"
        return _abbreviations_cache
    try:
        with open(ABBREV_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        # Support both flat dict and nested {"abbreviations": {...}} format
        if isinstance(data, dict) and "abbreviations" in data:
            abbrevs = data["abbreviations"]
        else:
            abbrevs = data
        if not isinstance(abbrevs, dict) or any(
            not isinstance(key, str) or not isinstance(value, str)
            for key, value in abbrevs.items()
        ):
            raise ValueError("abbreviation data must be a string-to-string object")
        # Issue #40 (F-091): warn once per load about keys that collide
        # under upper-casing; expand_abbreviations matches exact case only.
        by_upper: Dict[str, List[str]] = {}
        for k in abbrevs:
            by_upper.setdefault(k.upper(), []).append(k)
        for upper_k, keys in by_upper.items():
            if len(keys) > 1:
                logger.warning(
                    f"Abbreviation case collision under '{upper_k}': {keys} - "
                    "exact-case match only, so each key expands independently"
                )
        _abbreviations_cache = abbrevs
        _abbreviations_mtime = current_mtime
        _abbreviations_size = current_size
        _abbreviations_stage_state = "active"
        logger.debug(f"Loaded {len(abbrevs)} abbreviations")
        return abbrevs
    except Exception as e:
        _abbreviations_stage_state = "failed"
        logger.warning(f"Failed to load abbreviations from {ABBREV_PATH}: {e}")
        return {}


def invalidate_abbreviations_cache() -> None:
    """Invalidate the abbreviations cache to force reload on next access."""
    global _abbreviations_cache, _abbreviations_mtime, _abbreviations_size
    global _abbreviations_stage_state
    _abbreviations_cache = None
    _abbreviations_mtime = 0.0
    _abbreviations_size = -1
    _abbreviations_stage_state = "unknown"


def load_user_vocab(force_reload: bool = False) -> Dict[str, str]:
    """Load user vocabulary with caching keyed on file mtime AND size
    (issue #40 F-085 — same-key discipline as the abbreviations cache).
    Performance optimizations:
    - Checks mtime+size before opening the file
    - Returns cached dict directly if valid
    - Minimal error handling to preserve performance
    """
    global _user_vocab_cache, _user_vocab_mtime, _user_vocab_size, _user_vocab_path
    vocab_path = get_user_vocab_path()
    # No userData path: no vocabulary, nothing cached.
    if vocab_path is None:
        return {}
    # If file doesn't exist, return empty dict
    if not vocab_path.exists():
        if _user_vocab_cache is not None:
            logger.info("user_vocab.json no longer exists, clearing cache")
            _user_vocab_cache = None
            _user_vocab_mtime = 0
            _user_vocab_size = -1
        return {}
    # Check if we need to reload
    stat = vocab_path.stat()
    current_mtime = stat.st_mtime
    current_size = stat.st_size
    if (
        not force_reload
        and _user_vocab_cache is not None
        and current_mtime == _user_vocab_mtime
        and current_size == _user_vocab_size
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
            _user_vocab_size = current_size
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
    global _user_vocab_cache, _user_vocab_mtime, _user_vocab_size
    global _user_vocab_path, _vocab_regex_cache
    _user_vocab_cache = None
    _user_vocab_mtime = 0
    _user_vocab_size = -1
    # Issue #40 (F-084): drop the sticky resolved path too, so a changed
    # ELECTRON_USER_DATA_PATH re-resolves on the next load.
    _user_vocab_path = None
    _vocab_regex_cache = {}  # Clear compiled patterns when vocab changes
    logger.info("Vocabulary cache and regex cache invalidated")


_QUANTITY_EDGE_PUNCT = ".,;:!?()[]{}'\"\u2018\u2019\u201c\u201d"
_NUMERIC_GROUP_SEPARATORS = ", '\u00a0\u2009\u2019\u202f\u2007"
_NUMERIC_COMPONENT = (
    r"(?:(?:\d{1,3}(?:["
    + re.escape(_NUMERIC_GROUP_SEPARATORS)
    + r"]\d{3})+|\d+)(?:\.\d+)?|\.\d+)"
)
_NUMERIC_VALUE_RE = re.compile(
    r"[-+\u2013\u2212]?"
    + _NUMERIC_COMPONENT
    + r"(?:(?:\s*[xX×]\s*)"
    + _NUMERIC_COMPONENT
    + r"|\s*[-–−]\s*"
    + _NUMERIC_COMPONENT
    + r")?%?\Z"
)
_QUANTITY_UNIT_EQUIVALENTS = {
    "cm": "centimeters",
    "mm": "millimeters",
    "hu": "Hounsfield units",
}
_ATTACHED_QUANTITY_UNIT_SUFFIXES = frozenset(
    (
        "cm mm hu m km in ft mg mcg g kg ml l mmhg meq mmol iu u lb lbs oz "
        "sec s min hr h day days wk week weeks mo month months yr year years"
    ).split()
)
_QUANTITY_UNIT_SEQUENCES = tuple(
    (source.lower(),) for source in _QUANTITY_UNIT_EQUIVALENTS
) + tuple(
    tuple(expansion.lower().split())
    for expansion in _QUANTITY_UNIT_EQUIVALENTS.values()
)


def _token_core(token: str) -> str:
    """Return a token without surrounding sentence punctuation."""
    return token.strip(_QUANTITY_EDGE_PUNCT)


def _is_numeric_value_token(token: str) -> bool:
    """Recognize a complete signed, grouped, decimal, percent, range, or dimension value."""
    return bool(_NUMERIC_VALUE_RE.fullmatch(_token_core(token)))


def _is_attached_quantity_token(token: str) -> bool:
    """Recognize a bounded numeric value followed directly by a known unit."""
    core = _token_core(token)
    if not core or len(core) > MAX_TERM_LENGTH:
        return False
    folded = core.casefold()
    for unit in _ATTACHED_QUANTITY_UNIT_SUFFIXES:
        if len(core) > len(unit) and folded.endswith(unit):
            prefix = core[: -len(unit)]
            if _is_numeric_value_token(prefix):
                return True
    return False


def _numeric_match_is_whole_value(text: str, match: re.Match) -> bool:
    """Reject a numeric rule when its match is part of a larger value."""
    # Only nearby syntax is needed. A bounded window avoids copying a whole
    # prefix for every numeric match in a long dictated note.
    left = text[max(0, match.start() - 32) : match.start()]
    right = text[match.end() : match.end() + 32]
    value = match.group(0)

    def _wordish(char: str) -> bool:
        return char.isalnum() or char == "_"

    if (left and _wordish(left[-1])) or (right and _wordish(right[0])):
        return False
    if value.endswith("%") is False and right.startswith("%"):
        return False
    if value[:1] not in ("+", "-", ".", "\u2013", "\u2212"):
        if left and left[-1] in "+-.\u2013\u2212":
            return False
        if re.search(r"(?:^|\s)[-+\u2013\u2212]\s*$", left):
            return False

    grouped_separators = re.escape("'\u00a0\u2009\u2019\u202f\u2007")
    value_digits = sum(char.isdigit() for char in value)
    # A comma next to digits is ambiguous between grouping and decimal syntax;
    # conservatively treat either side as part of the numeric value.
    if re.search(r"\d[,]$", left) or re.match(r"^,\d", right):
        return False
    if re.search(r"\d{1,3}[" + grouped_separators + r"]$", left) and value_digits == 3:
        return False
    if re.match(
        r"^[" + grouped_separators + r"]\d{3}(?:[" + grouped_separators + r"]\d{3})*(?!\d)",
        right,
    ) and value_digits <= 3:
        return False
    # Ordinary spaces are grouping separators only with a three-digit group,
    # so adjacent standalone values such as "5 5" remain independently matchable.
    if re.search(r"\d{1,3} $", left) and value_digits == 3:
        return False
    if re.match(r"^ \d{3}(?!\d)", right) and value_digits <= 3:
        return False
    if re.search(r"\d\s*[-–−xX×]\s*$", left):
        return False
    if re.match(r"\s*[-–−xX×]\s*[-+\u2013\u2212]?(?:\d|\.\d)", right):
        return False
    if left.endswith(".") or re.match(r"^\.\d", right):
        return False
    return True


def expand_abbreviations(text: str, abbrevs: Dict[str, str]) -> str:
    """Expand exact-case abbreviations while preserving values and their units.

    Quantities are never abbreviation keys. Beside a quantity, only the three
    audited bundled unit equivalents are permitted, and their replacement must
    match the fixed application-owned table exactly.
    """
    if not text or not abbrevs:
        return text
    words = text.split()
    cores = [_token_core(word) for word in words]
    result = []
    for index, word in enumerate(words):
        stripped = word.rstrip(".,;:!?)-")
        trailing = word[len(stripped) :]
        exact = abbrevs.get(stripped)
        if exact is None or not isinstance(exact, str):
            result.append(word)
            continue
        if _is_numeric_value_token(stripped) or _is_attached_quantity_token(stripped):
            result.append(word)
            continue
        follows_quantity = index > 0 and _is_numeric_value_token(cores[index - 1])
        safe_unit = _QUANTITY_UNIT_EQUIVALENTS.get(stripped)
        if safe_unit is not None and exact != safe_unit:
            result.append(word)
            continue
        if follows_quantity and safe_unit is None:
            result.append(word)
            continue
        result.append(exact + trailing)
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
          Main refuses an add past the same limit, so a saved vocabulary never
          exceeds it; an oversized hand-edited file is truncated with a warning.
        - MAX_TERM_LENGTH (80): Maximum length for 'wrong' or 'right' terms.
          Terms exceeding this limit are skipped with a warning log.
        - Empty terms (empty strings) are silently skipped
        - Replacements are inserted literally (no backslash or group-reference
          interpretation); regex compile errors are caught and logged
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
                # Numeric rules use the same whole-value validation whether
                # the key is plain, signed, grouped, decimal, a range, or a
                # percentage. The callback preserves measurements and prose
                # punctuation while rejecting partial numeric syntax.
                if _is_numeric_value_token(wrong):
                    pattern = re.compile(escaped_wrong, re.IGNORECASE)
                else:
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
                # A function replacement inserts `right` exactly as typed; a string
                # replacement is a regex template that reads backslashes.
                numeric_key = _is_numeric_value_token(wrong)
                text = batch_compiled[wrong.lower()].sub(
                    lambda match, _right=right, _numeric=numeric_key: (
                        _right
                        if not _numeric
                        or _numeric_match_is_whole_value(text, match)
                        else match.group(0)
                    ),
                    text,
                )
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
    start_time = time.monotonic()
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
        latency_ms = int((time.monotonic() - start_time) * 1000)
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
    start_time = time.monotonic()
    success = False
    try:
        # Validate audio input
        if audio is None or len(audio) == 0:
            raise ValueError("Audio array is empty or None")
        # Extract mel features
        mel_features = extract_mel_features(audio)
        # Run inference; the OpenVINO result is an OVDict mapping — passed
        # through to ctc_greedy_decode, which resolves type before shape
        # (issue #39 F-172: the old hasattr(result, "data") probe passed the
        # whole OVDict and the decode raised on every request).
        result = _model({"input_features": mel_features})
        # Decode with CTC greedy
        text, confidence = ctc_greedy_decode(result, _tokenizer)
        latency_ms = int((time.monotonic() - start_time) * 1000)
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


_clinical_lexicon: Optional[frozenset] = None
_clinical_lexicon_state = "unknown"


def _get_clinical_lexicon() -> frozenset:
    """Lowercase clinical words Stage 3 leaves alone. Empty set if the file is absent."""
    global _clinical_lexicon, _clinical_lexicon_state
    if _clinical_lexicon is None:
        words = set()
        try:
            for line in CLINICAL_LEXICON_PATH.read_text(encoding="utf-8").splitlines():
                word = line.strip().lower()
                if word and not word.startswith("#"):
                    words.add(word)
            if words:
                _clinical_lexicon_state = "active"
            else:
                _clinical_lexicon_state = "failed"
                logger.warning(
                    f"Clinical lexicon is empty or unusable: {CLINICAL_LEXICON_PATH}"
                )
        except FileNotFoundError as e:
            logger.warning(f"Clinical lexicon missing ({CLINICAL_LEXICON_PATH}): {e}")
            _clinical_lexicon_state = "missing"
        except OSError as e:
            logger.warning(f"Clinical lexicon unreadable ({CLINICAL_LEXICON_PATH}): {e}")
            _clinical_lexicon_state = "failed"
        except UnicodeError as e:
            logger.warning(f"Clinical lexicon decode failed ({CLINICAL_LEXICON_PATH}): {e}")
            _clinical_lexicon_state = "failed"
        _clinical_lexicon = frozenset(words)
    return _clinical_lexicon


def _get_symspell():
    """Lazy-init SymSpell. Returns None if unavailable."""
    global _symspell, _spelling_stage_state, _clinical_lexicon_state
    if _symspell is not None:
        if _symspell is not False:
            _spelling_stage_state = "active"
        elif _spelling_stage_state == "unknown":
            _spelling_stage_state = "failed"
        return _symspell if _symspell is not False else None
    try:
        from symspellpy import SymSpell
        import importlib.resources

        checker = SymSpell(max_dictionary_edit_distance=2, prefix_length=7)
        # Load built-in English frequency dictionary
        symspell_dir = Path(importlib.import_module("symspellpy").__file__).parent
        dict_path = symspell_dir / "frequency_dictionary_en_82_765.txt"
        if not dict_path.is_file():
            _spelling_stage_state = "missing"
            _symspell = False
            logger.warning(f"SymSpell dictionary not found: {dict_path}")
            return None
        if not checker.load_dictionary(
            str(dict_path), term_index=0, count_index=1
        ):
            _spelling_stage_state = "failed"
            _symspell = False
            logger.warning(f"SymSpell dictionary could not be loaded: {dict_path}")
            return None
        # Load custom medical/clinical dictionary if present
        med_dict = (
            Path(__file__).parent.parent
            / "data"
            / "vocabulary"
            / "medical_dictionary.txt"
        )
        if med_dict.exists():
            if not checker.load_dictionary(
                str(med_dict), term_index=0, count_index=1
            ):
                _spelling_stage_state = "failed"
                _symspell = False
                logger.warning(
                    f"SymSpell medical dictionary could not be loaded: {med_dict}"
                )
                return None
            logger.info(f"SymSpell medical dictionary loaded from {med_dict}")
        # Clinical lexicon: add every word so near-miss typos resolve to it
        # (medical_spell_correct also never rewrites a word in the lexicon).
        lexicon = _get_clinical_lexicon()
        if _clinical_lexicon_state == "unknown":
            _clinical_lexicon_state = (
                "active" if isinstance(lexicon, (set, frozenset)) else "failed"
            )
        if _clinical_lexicon_state in ("missing", "failed"):
            _spelling_stage_state = _clinical_lexicon_state
            _symspell = False
            logger.warning(
                f"SymSpell disabled because the clinical lexicon is "
                f"{_clinical_lexicon_state}"
            )
            return None
        if not isinstance(lexicon, (set, frozenset)):
            _spelling_stage_state = "failed"
            _symspell = False
            logger.warning("SymSpell disabled because the clinical lexicon is invalid")
            return None
        for term in lexicon:
            checker.create_dictionary_entry(term, 500000)
        # Augment with single-word terms from hotwords file (high frequency biases corrections)
        if HOTWORDS_PATH.exists():
            hotword_count = 0
            for line in HOTWORDS_PATH.read_text().strip().split("\n"):
                parts = line.rsplit(None, 1)
                if len(parts) >= 1:
                    term = parts[0].strip().lower()
                    if " " not in term and len(term) >= 3:
                        checker.create_dictionary_entry(term, 500000)
                        hotword_count += 1
            logger.info(f"SymSpell augmented with {hotword_count} single-word hotwords")
        _symspell = checker
        _spelling_stage_state = "active"
        logger.info("SymSpell spell checker initialized")
    except (ModuleNotFoundError, FileNotFoundError) as e:
        logger.warning(f"SymSpell dependency unavailable: {e}")
        _spelling_stage_state = "missing"
        _symspell = False
    except Exception as e:
        logger.warning(f"SymSpell unavailable: {e}")
        _spelling_stage_state = "failed"
        _symspell = False
    return _symspell if _symspell is not False else None


_SPELL_LEADING_PUNCT = "(['\"\u2018\u201c"
_SPELL_TRAILING_PUNCT = ".,;:!?)]'\"\u2019\u201d"


def medical_spell_correct(
    text: str, protected_terms: Optional[set] = None
) -> str:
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
        # Issue #72: a correctly spelled clinical word is never rewritten; it
        # is ineligible, so it also breaks a batch run like any skipped word.
        lexicon = _get_clinical_lexicon()

        protected_tokens = {
            str(term).casefold()
            for term in (protected_terms or ())
            if isinstance(term, str) and term
        }

        def _is_eligible(stripped: str) -> bool:
            """Invert the historical per-word skip rules."""
            return not (
                len(stripped) <= 2
                or stripped.lower() in lexicon
                or any(char.isdigit() for char in stripped)
                or (stripped.isupper() and len(stripped) >= 2)
                or "-" in stripped
                or "/" in stripped
                or stripped.casefold() in protected_tokens
            )

        def _unique_closest(suggestions):
            """Choose a unique minimum-distance suggestion, independent of frequency order."""
            if not suggestions:
                return None
            minimum = min(suggestion.distance for suggestion in suggestions)
            closest = [
                suggestion
                for suggestion in suggestions
                if suggestion.distance == minimum
            ]
            return closest[0] if len(closest) == 1 else None

        words = text.split()
        word_cores = [_token_core(word) for word in words]
        protected_indices = set()
        for index, core in enumerate(word_cores):
            if _is_numeric_value_token(core):
                protected_indices.add(index)
                if index + 1 < len(words):
                    protected_indices.add(index + 1)

        # An audited unit expansion can span multiple words. Protect the whole
        # exact phrase when it touches a quantity on either side.
        for unit_sequence in _QUANTITY_UNIT_SEQUENCES:
            if not unit_sequence or len(unit_sequence) > len(words):
                continue
            for start in range(len(words) - len(unit_sequence) + 1):
                observed = tuple(
                    word_cores[start + offset].casefold()
                    for offset in range(len(unit_sequence))
                )
                if observed != unit_sequence:
                    continue
                end = start + len(unit_sequence) - 1
                follows_quantity = start > 0 and _is_numeric_value_token(
                    word_cores[start - 1]
                )
                precedes_quantity = end + 1 < len(words) and _is_numeric_value_token(
                    word_cores[end + 1]
                )
                if follows_quantity or precedes_quantity:
                    protected_indices.update(range(start, end + 1))

        corrected = []
        # contiguous eligible (stripped, leading, trailing, original) tuples
        run = []

        def _flush_run_per_word() -> None:
            for stripped, leading, trailing, original in run:
                suggestions = checker.lookup(
                    stripped.lower(), Verbosity.CLOSEST, max_edit_distance=2
                )
                closest = _unique_closest(suggestions)
                if (
                    closest is not None
                    and closest.distance > 0
                    and isinstance(closest.term, str)
                    and not any(char.isdigit() for char in closest.term)
                ):
                    fix = closest.term
                    # Preserve original capitalization pattern
                    if stripped[0].isupper() and not stripped.isupper():
                        fix = fix.capitalize()
                    elif stripped.isupper():
                        fix = fix.upper()
                    corrected.append(leading + fix + trailing)
                else:
                    corrected.append(original)

        def _flush_run_compound() -> None:
            phrase = " ".join(item[0] for item in run)
            try:
                compound = checker.lookup_compound(phrase, 2)
            except Exception:
                _flush_run_per_word()
                return
            closest_compound = _unique_closest(compound)
            if compound and closest_compound is None:
                # A tied compound result is ambiguous as a whole. Do not
                # convert that ambiguity into a per-word rewrite.
                corrected.extend(item[3] for item in run)
                return
            if closest_compound is not None and closest_compound.distance > 0:
                fixed_tokens = closest_compound.term.split()
                if len(fixed_tokens) == len(run):
                    for (stripped, leading, trailing, _), fix in zip(
                        run, fixed_tokens
                    ):
                        if fix.casefold() == stripped.casefold():
                            corrected.append(leading + stripped + trailing)
                            continue
                        closest_token = _unique_closest(
                            checker.lookup(
                                stripped.lower(),
                                Verbosity.CLOSEST,
                                max_edit_distance=2,
                            )
                        )
                        if (
                            closest_token is None
                            or closest_token.distance <= 0
                            or not isinstance(closest_token.term, str)
                            or any(char.isdigit() for char in closest_token.term)
                            or closest_token.term.casefold() != fix.casefold()
                        ):
                            corrected.append(leading + stripped + trailing)
                            continue
                        fix = closest_token.term
                        # Preserve original capitalization pattern
                        if stripped[:1].isupper() and not stripped.isupper():
                            fix = fix.capitalize()
                        corrected.append(leading + fix + trailing)
                else:
                    # SymSpell resegmented the run differently — fall back.
                    _flush_run_per_word()
                return
            if closest_compound is not None and closest_compound.distance == 0:
                # Exact hit — SymSpell returns the phrase unchanged.
                corrected.extend(item[3] for item in run)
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

        for word_index, word in enumerate(words):
            # Issue #72: strip leading and trailing punctuation/quotes for the
            # lexicon and SymSpell lookup, and reattach both to whatever word is
            # emitted so Stage 3 never drops punctuation.
            core = word.rstrip(_SPELL_TRAILING_PUNCT)
            trailing = word[len(core) :]
            stripped = core.lstrip(_SPELL_LEADING_PUNCT)
            leading = core[: len(core) - len(stripped)]
            if word_index in protected_indices or not _is_eligible(stripped):
                # Issue #15: an ineligible word breaks the batch run.
                _flush_run()
                corrected.append(word)
                continue
            run.append((stripped, leading, trailing, word))
        _flush_run()
        return " ".join(corrected)
    except Exception as e:
        logger.debug(f"Spell correction skipped: {e}")
        return text


# ── Voice Activity Detection ──────────────────────────────────────────────────


def _init_vad():
    """Lazy-init Silero VAD via sherpa-onnx. Returns None if unavailable."""
    global _vad, _vad_stage_state
    if _vad is not None:
        if _vad is not False:
            _vad_stage_state = "active"
        elif _vad_stage_state == "unknown":
            _vad_stage_state = "failed"
        return _vad if _vad is not False else None
    if not VAD_MODEL_PATH.exists():
        _vad_stage_state = "missing"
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
        _vad_stage_state = "active"
        logger.info("Silero VAD initialized (sherpa-onnx built-in, threshold=0.3)")
    except (ModuleNotFoundError, FileNotFoundError) as e:
        logger.warning(f"VAD dependency unavailable (non-fatal): {e}")
        _vad_stage_state = "missing"
        _vad = False
    except Exception as e:
        logger.warning(f"VAD init failed (non-fatal): {e}")
        _vad_stage_state = "failed"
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


def cleanup_asr_artifacts(text: str, capitalise_start: bool = True) -> str:
    """Clean up common ASR transcription artifacts.
    Handles orphan dashes, stuttered punctuation, spacing issues, etc.
    capitalise_start=False leaves the first character as it is (a window that
    continues the previous window's sentence).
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
    if capitalise_start and text and text[0].islower():
        text = text[0].upper() + text[1:]
    # Capitalize after period-space (sentence starts)
    text = re.sub(r"(\.\s+)([a-z])", lambda m: m.group(1) + m.group(2).upper(), text)
    return text


# Stages 2 and 3 are OFF by default. Measured on real dictation (Corti
# med-dictate, 24 notes, 65.8 min) they made 173 correct->wrong rewrites for 41
# fixes and cut medical-term recall from 88.3% to 78.7% — e.g. "or" -> "operating
# room", "atraumatic" -> "traumatic", "spondylosis" -> "spondylitis", US -> British
# spellings. MedASR already writes clinical vocabulary; a general-purpose
# dictionary only pulls correct terms toward its own entries. Set
# OMSAT_ABBREVIATIONS=1 / OMSAT_SPELL_CORRECT=1 to re-enable for experiments.
def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


ENABLE_ABBREVIATION_EXPANSION = _env_flag("OMSAT_ABBREVIATIONS")
ENABLE_SPELL_CORRECTION = _env_flag("OMSAT_SPELL_CORRECT")

# MedASR emits a format token for each spoken formatting command
# ("comma" -> "{comma}", "new paragraph" -> "{new paragraph}") and wraps
# recognised section headers in brackets ("[FINDINGS]").
_FORMAT_TOKENS = {
    "period": ".",
    "full stop": ".",
    "comma": ",",
    "colon": ":",
    "semicolon": ";",
    "question mark": "?",
    "exclamation mark": "!",
    "exclamation point": "!",
    "newline": "\n",
    "new line": "\n",
    "new paragraph": "\n\n",
    "newparagraph": "\n\n",
    "hyphen": "-",
    "dash": "-",  # rendered as a spaced " - " unless it opens a line (bullet)
    "slash": "/",
    "open parenthesis": "(",
    "close parenthesis": ")",
    "open paren": "(",
    "close paren": ")",
}
_FORMAT_TOKEN_RE = re.compile(r"\{\s*([^{}]*?)\s*\}")
_SECTION_HEADER_RE = re.compile(r"\[\s*([A-Za-z][A-Za-z0-9 /&'-]*?)\s*\]")
_SMALL_WORDS = {"and", "or", "of", "for", "the", "to", "in", "on", "with", "a", "an"}
_HEADER_ACRONYMS = {"HEENT", "COPD", "PERRLA", "MRI", "EKG", "ECG", "CBC", "BMP", "CMP", "ICU"}
# An 8 s chunk boundary can split a token: "... {new" | "line} ...".
# Fragments are bounded (a token name is at most two words, a header tail at
# most three) so a stray bracket can never swallow a run of real words.
_LEADING_TOKEN_TAIL_RE = re.compile(r"^\s*([A-Za-z]+(?: [A-Za-z]+)?)\s*\}")
_TRAILING_TOKEN_HEAD_RE = re.compile(r"\{\s*([A-Za-z]*(?: [A-Za-z]*)?)$")
_LEADING_HEADER_TAIL_RE = re.compile(r"^\s*[A-Z][A-Z/&'-]*(?: [A-Z][A-Z/&'-]*){0,2}\]")


def _title_header(name: str) -> str:
    words = name.split()
    out = []
    for i, w in enumerate(words):
        lw = w.lower()
        if i > 0 and lw in _SMALL_WORDS:
            out.append(lw)
        elif w.isupper() and (w in _HEADER_ACRONYMS or (len(w) <= 3 and lw not in _SMALL_WORDS)):
            out.append(w)  # HPI, ROS, CT, HEENT keep their acronym form
        else:
            out.append(lw.capitalize())
    return " ".join(out)


def _repair_split_tokens(text: str) -> str:
    """Mend format tokens cut by a chunk boundary.

    A leading "line}" is the tail of "{new line}" and becomes that token. When
    the tail fits tokens that render differently, an exact name wins ("colon}"
    is colon, not semicolon) and "...sis}" reads as an opening parenthesis;
    otherwise the fragment is dropped. Words that are not the tail of any token
    are kept. A trailing "{new" (prefix of a known token) is dropped: the next
    chunk carries the rest. A leading "RY]" is the tail of a split header.
    """
    names = list(_FORMAT_TOKENS)

    def _lead(m: "re.Match[str]") -> str:
        frag = " ".join(m.group(1).lower().split())
        hits = [n for n in names if n.endswith(frag) or n.replace(" ", "").endswith(frag.replace(" ", ""))]
        if not hits:
            return f"{m.group(1)} "
        marks = {_FORMAT_TOKENS[n] for n in hits}
        if len(marks) == 1:
            return f"{{{hits[0]}}}"
        if frag in _FORMAT_TOKENS:
            return f"{{{frag}}}"
        if marks == {"(", ")"}:
            return "{open parenthesis}"
        return " "

    def _trail(m: "re.Match[str]") -> str:
        frag = " ".join(m.group(1).lower().split())
        return "" if any(n.startswith(frag) for n in names) else f" {m.group(1)}"

    text = _LEADING_TOKEN_TAIL_RE.sub(_lead, text, count=1)
    text = _TRAILING_TOKEN_HEAD_RE.sub(_trail, text, count=1)
    return _LEADING_HEADER_TAIL_RE.sub(" ", text, count=1)


def render_format_tokens(text: str, capitalise_start: bool = True) -> str:
    """Turn MedASR format tokens and section headers into written form.

    "{comma}" -> ",", "{new paragraph}" -> blank line, "[FINDINGS] {colon}" ->
    "Findings:". An unknown "{word}" keeps its inner text (content is never
    dropped); stray brackets left by an unclosed header are removed. Sentence
    starts (after . ? ! or a line break) are capitalised, and so is the start
    of the text unless capitalise_start is False.
    """
    if not text:
        return text

    def _token(m: "re.Match[str]") -> str:
        name = " ".join(m.group(1).lower().split())
        mark = _FORMAT_TOKENS.get(name)
        if mark is None:
            return f" {m.group(1)} " if m.group(1) else " "
        if mark in ("\n", "\n\n"):
            return f"\x00{mark}\x00"
        return f"\x01{mark}\x01"

    def _header(m: "re.Match[str]") -> str:
        return f" \x02{_title_header(m.group(1))}\x03 "

    text = _repair_split_tokens(text)
    text = _SECTION_HEADER_RE.sub(_header, text)
    text = text.replace("[", " ").replace("]", " ")
    text = _FORMAT_TOKEN_RE.sub(_token, text)
    text = text.replace("{", " ").replace("}", " ")
    # A header is followed by a colon unless the speaker already said one.
    text = re.sub(r"\x02([^\x02\x03]*)\x03(?!\s*\x01:\x01)", r"\1:", text)
    text = text.replace("\x02", "").replace("\x03", "")
    # Line breaks: no spaces around them.
    text = re.sub(r"[ \t]*\x00(\n+)\x00[ \t]*", r"\1", text)
    # Attach punctuation: no space before . , : ; ? ! ) and after (
    text = re.sub(r"[ \t]*\x01([.,:;?!)])\x01", r"\1", text)
    text = re.sub(r"\x01\(\x01\s*", "(", text)
    text = re.sub(r"[ \t]*\x01/\x01[ \t]*", "/", text)
    # A spoken hyphen at a line start is a list bullet. Elsewhere it is kept
    # as a spaced dash: "follow - up" and "related - will evaluate" cannot be
    # told apart from the tokens, and gluing the second changes its meaning.
    text = re.sub(r"(^|\n)[ \t]*\x01-\x01[ \t]*", r"\1- ", text)
    text = re.sub(r"[ \t]*\x01-\x01[ \t]*", " - ", text)
    # A dash directly before a mark adds nothing (and "word-." would let
    # cleanup_asr_artifacts delete the word).
    text = re.sub(r"[ \t]+-[ \t]*(?=[.,;:?!])", "", text)
    # A mark said just after a line break belongs before it.
    text = re.sub(r"(\n+)[ \t]*([.,;:?!])", r"\2\1", text)
    # Repeated or stacked punctuation from a doubled command: "., " -> "."
    text = re.sub(r"([,;:])(?=[.?!])", "", text)
    text = re.sub(r"([.,;:?!])\1+", r"\1", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"([.,;:?!])(?=[A-Za-z(])", r"\1 ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    # Capitalise sentence starts.
    starts = r"^\s*|[.?!]\s+|\n\s*" if capitalise_start else r"[.?!]\s+|\n\s*"
    text = re.sub(
        rf"((?:{starts})(?:- )?)([a-z])",
        lambda m: m.group(1) + m.group(2).upper(),
        text,
    )
    return text.strip(" \t")


def _is_key_core(ch: str) -> bool:
    return unicodedata.category(ch)[0] in "LNM"


def _vocab_key(word: str) -> str:
    """A vocabulary key without the clicked word's edge punctuation; the same
    rule as the renderer's splitEdgePunctuation (src/renderer/src/lib/vocabKey.ts).
    Any character that is not a letter, number or combining mark is stripped
    from both edges, except a sign or decimal point directly before a leading
    digit ("-5", "−5", "–5", ".5", "-.5") and a percent sign directly after a
    trailing one ("5%"). A word with no letter or digit is returned unchanged."""
    start = next((i for i, ch in enumerate(word) if _is_key_core(ch)), -1)
    if start < 0:
        return word
    end = len(word) - 1
    while end > start and not _is_key_core(word[end]):
        end -= 1
    if unicodedata.category(word[start])[0] == "N":
        if start > 0 and word[start - 1] == ".":
            start -= 1
        if start > 0 and word[start - 1] in "-+\u2013\u2212":
            start -= 1
    if unicodedata.category(word[end])[0] == "N" and word[end + 1 : end + 2] == "%":
        end += 1
    return word[start : end + 1]


def postprocess_results(text: str, capitalise_start: bool = True) -> str:
    """Apply post-processing pipeline.
    Stage 0: Render MedASR format tokens ({comma}, {new paragraph}, [FINDINGS])
    Stage 1: User vocabulary (highest confidence — explicit user mappings)
    Stage 2: Abbreviation expansion — off unless OMSAT_ABBREVIATIONS=1
    Stage 3: Clinical spell correction — off unless OMSAT_SPELL_CORRECT=1
    Stage 4: ASR artifact cleanup (orphan dashes, stutters, formatting)
    Stages 1-4 run per line so the rendered line breaks survive.
    capitalise_start=False keeps the first word's case: the text continues
    a sentence from the previous window.
    """
    text = render_format_tokens(text, capitalise_start)
    # Older Training builds saved punctuation on keys. Prefer a clean key
    # and choose one rule per normalized case-insensitive key, as in Training.
    entries = [
        (wrong, _vocab_key(wrong) or wrong, right)
        for wrong, right in load_user_vocab().items()
        if isinstance(wrong, str) and isinstance(right, str)
    ]
    user_vocab = {}
    seen_keys = set()
    for wrong, normalized, right in sorted(entries, key=lambda entry: entry[0] != entry[1]):
        key = normalized.lower()
        if key not in seen_keys:
            user_vocab[normalized] = right
            seen_keys.add(key)
    abbrevs = load_abbreviations() if ENABLE_ABBREVIATION_EXPANSION else {}
    protected_target_tokens = {
        _token_core(token).casefold()
        for right in user_vocab.values()
        if right and len(right) <= MAX_TERM_LENGTH
        for token in right.split()
        if _token_core(token)
    }
    if protected_target_tokens:
        abbrevs = {
            key: value
            for key, value in abbrevs.items()
            if key.casefold() not in protected_target_tokens
        }
    lines = []
    for i, line in enumerate(text.split("\n")):
        # Stage 1 — User vocab (explicit corrections first)
        line = apply_user_vocab(line, user_vocab)
        # Stage 2 — Abbreviation expansion
        if ENABLE_ABBREVIATION_EXPANSION:
            line = expand_abbreviations(line, abbrevs)
        # Stage 3 — Spell correction
        if ENABLE_SPELL_CORRECTION:
            line = medical_spell_correct(
                line, protected_terms=protected_target_tokens
            )
        # Stage 4 — Clean up ASR artifacts (orphan dashes, duplicate punctuation, formatting)
        lines.append(cleanup_asr_artifacts(line, capitalise_start or i > 0))
    return "\n".join(lines)


# ── Overlapping-window decoding ───────────────────────────────────────────────
# The renderer sends overlapping windows (20 s every 18 s) and, with each, the
# span of the window whose words this request owns: from the midpoint of the
# overlap with the previous window to the midpoint of the overlap with the
# next. A word belongs to the window in which it STARTS inside that span, so
# every word is emitted exactly once and never from the edge of a window,
# where the model has the least context. Spoken commands ("{new paragraph}")
# and section headers ("[HISTORY OF PRESENT ILLNESS]") decode as several
# words; they are kept or dropped as one unit, by the start of their first
# word, so a cut never splits them.

# Longest bracketed unit merged into one: a header of up to five words plus
# its opening and closing pieces.
_MAX_BRACKET_UNIT_WORDS = 7


def _words_with_starts(tokens: List[str], timestamps: List[float]) -> List[List[Any]]:
    """Join sub-word tokens into words: a token with a leading space starts a
    new word, and so does any token after a closing "}" or "]" (the model can
    run a command straight into the next word, "{new paragraph}Dis", and the
    two must be kept or dropped on their own starts). Returns
    [start_seconds, word_text] pairs, text unstripped."""
    words: List[List[Any]] = []
    for token, start in zip(tokens, timestamps):
        if not words or token.startswith(" ") or words[-1][1].rstrip().endswith(("}", "]")):
            words.append([float(start), token])
        else:
            words[-1][1] += token
    return words


def _bracket_units(words: List[List[Any]]) -> List[List[Any]]:
    """Merge a word that opens "{" or "[" with the words up to its closer.
    An opener with no closer within _MAX_BRACKET_UNIT_WORDS stays a plain
    word (format-token rendering already handles stray brackets)."""
    units: List[List[Any]] = []
    i = 0
    while i < len(words):
        start, text = words[i]
        stripped = text.strip()
        closer = {"{": "}", "[": "]"}.get(stripped[:1])
        if closer and closer not in stripped:
            end = None
            for j in range(i + 1, min(len(words), i + _MAX_BRACKET_UNIT_WORDS)):
                if closer in words[j][1]:
                    end = j
                    break
            if end is not None:
                merged = " ".join(w[1].strip() for w in words[i : end + 1] if w[1].strip())
                units.append([start, merged])
                i = end + 1
                continue
        units.append([start, stripped])
        i += 1
    return [u for u in units if u[1]]


# A word that starts within this of the previous window's last kept word,
# with the same text, is that word decoded again (the two windows' contexts
# can move its start by a 40 ms frame across the cut).
SEAM_DEDUPE_SECONDS = 0.12


def _unit_key(text: str) -> str:
    return re.sub(r"[^0-9a-z]+", "", text.lower())


# Tail keys of the spoken commands that end a sentence or a line. A window
# whose previous window ended on one of these starts a sentence.
_SENTENCE_END_TAIL_KEYS = frozenset(
    _unit_key(name) for name, mark in _FORMAT_TOKENS.items() if mark in (".", "?", "!", "\n", "\n\n")
)


def window_starts_sentence(prev_tail: Optional[Tuple[str, float]]) -> bool:
    """Whether a window's first word should be capitalised. Only when the
    previous window's last kept unit is known to be an ordinary word does the
    window continue its sentence; with no tail, or a sentence-ending command,
    or an empty key, it starts one."""
    if prev_tail is None or not prev_tail[0]:
        return True
    return prev_tail[0] in _SENTENCE_END_TAIL_KEYS


def select_window_units(
    tokens: List[str],
    timestamps: List[float],
    keep_from_s: float,
    keep_to_s: float,
    prev_tail: Optional[Tuple[str, float]] = None,
) -> List[List[Any]]:
    """The [start, text] units whose first word starts in [keep_from_s,
    keep_to_s), timestamps measured from the start of the window. prev_tail is
    the previous window's last kept unit (its key and its start in THIS
    window's time); a first unit matching it at the seam is dropped."""
    units = _bracket_units(_words_with_starts(tokens, timestamps))
    kept = [u for u in units if keep_from_s <= u[0] < keep_to_s]
    if kept and prev_tail is not None:
        key, start = prev_tail
        first = kept[0]
        if key and _unit_key(first[1]) == key and abs(first[0] - start) <= SEAM_DEDUPE_SECONDS:
            kept = kept[1:]
    return kept


def select_window_text(
    tokens: List[str],
    timestamps: List[float],
    keep_from_s: float,
    keep_to_s: float,
    prev_tail: Optional[Tuple[str, float]] = None,
) -> str:
    """The text of the units select_window_units keeps."""
    return " ".join(
        text for _, text in select_window_units(tokens, timestamps, keep_from_s, keep_to_s, prev_tail)
    )


def _run_window_inference(
    audio: np.ndarray,
    keep_from_s: float,
    keep_to_s: float,
    prev_tail: Optional[Tuple[str, float]] = None,
) -> Dict[str, Any]:
    """Decode a whole window and return only the words it owns, plus its last
    kept unit as "tail" ({text: key, start_s}) for the next window's seam
    dedupe."""
    if INFERENCE_BACKEND != "sherpa":
        # The OpenVINO fallback has no token timestamps: decode just the owned
        # span of audio (a hard cut at the midpoints, like 18 s chunks).
        lo = max(0, int(keep_from_s * 16000))
        hi = len(audio) if keep_to_s == float("inf") else min(len(audio), int(keep_to_s * 16000))
        if hi - lo <= 0:
            return {"text": "", "confidence": None, "latency_ms": 0}
        return run_inference(audio[lo:hi])
    start_time = time.monotonic()
    try:
        if audio is None or len(audio) == 0:
            raise ValueError("Audio array is empty or None")
        audio = audio.astype(np.float32)
        if audio.ndim > 1:
            audio = np.mean(audio, axis=1).astype(np.float32)
        max_val = np.abs(audio).max()
        if max_val > 0.0:
            audio = audio / max_val
        stream = _recognizer.create_stream()
        stream.accept_waveform(16000, audio)
        _recognizer.decode_streams([stream])
        result = stream.result
        units = select_window_units(
            list(result.tokens), list(result.timestamps), keep_from_s, keep_to_s, prev_tail
        )
        latency_ms = int((time.monotonic() - start_time) * 1000)
        MetricsCollector.record_inference(latency_ms, success=True)
        out: Dict[str, Any] = {
            "text": " ".join(text for _, text in units),
            "confidence": None,
            "latency_ms": latency_ms,
        }
        if units and _unit_key(units[-1][1]):
            out["tail"] = {"text": _unit_key(units[-1][1])[:200], "start_s": float(units[-1][0])}
        return out
    except Exception as e:
        MetricsCollector.record_inference(0, success=False)
        ErrorTracker.record_error("INFERENCE", str(e), "INFERENCE_FAILED")
        logger.error(f"sherpa window inference failed: {e}")
        return {"error": str(e), "code": "INFERENCE_FAILED"}


def parse_keep_range(payload: Any) -> Tuple[Optional[Tuple[float, float]], Optional[str]]:
    """Read an optional keep range from an audio header's payload.

    Returns (range, None) for a valid range, (None, None) when the payload
    carries none (a plain chunk), or (None, message) when it is malformed.
    keep_to_s may be omitted or null for "to the end of the window"."""
    if not isinstance(payload, dict) or (
        "keep_from_s" not in payload and "keep_to_s" not in payload
    ):
        return None, None
    if "keep_from_s" not in payload:
        return None, "keep_to_s given without keep_from_s"
    lo = _finite_number(payload.get("keep_from_s"))
    if lo is None or lo < 0:
        return None, "keep_from_s must be a finite number >= 0"
    if payload.get("keep_to_s") is None:
        return (lo, float("inf")), None
    hi = _finite_number(payload.get("keep_to_s"))
    if hi is None or hi <= lo:
        return None, "keep_to_s must be a finite number greater than keep_from_s"
    return (lo, hi), None


def _finite_number(value: Any) -> Optional[float]:
    """value as a finite float, or None (bools, non-numbers, NaN/inf, and
    integers too large for a float are all rejected, never raised)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except (OverflowError, ValueError):
        return None
    return number if math.isfinite(number) else None


def parse_prev_tail(payload: Any) -> Tuple[Optional[Tuple[str, float]], Optional[str]]:
    """Read the optional previous-window tail (prev_tail_text, prev_tail_start_s)
    from an audio header's payload; both or neither."""
    if not isinstance(payload, dict) or (
        "prev_tail_text" not in payload and "prev_tail_start_s" not in payload
    ):
        return None, None
    text = payload.get("prev_tail_text")
    start = payload.get("prev_tail_start_s")
    if not isinstance(text, str) or len(text) > 200:
        return None, "prev_tail_text must be a string of at most 200 characters"
    start_s = _finite_number(start)
    if start_s is None:
        return None, "prev_tail_start_s must be a finite number"
    return (text, start_s), None


def transcribe(
    audio_path: Optional[str] = None,
    pcm_data: Optional[bytes] = None,
    audio_data: Optional["np.ndarray"] = None,
    keep_range: Optional[Tuple[float, float]] = None,
    prev_tail: Optional[Tuple[str, float]] = None,
) -> Dict[str, Any]:
    """Transcribe audio using LASR-CTC model via helper functions.
    Args:
        audio_path: Path to audio file (PCM data provided if None).
        pcm_data: Raw PCM audio data (path provided if None).
        audio_data: Preprocessed float32 mono 16 kHz array (protocol v2 binary
            frame path, issue #12 — skips preprocess_audio entirely).
        keep_range: (from_s, to_s) for an overlapping window: the whole window
            is decoded and only the words starting in that span are returned.
            Required: a request without one is rejected as
            INVALID_REQUEST_FORMAT. VAD only gates (never trims, which would
            shift the timestamps the span is measured in).
        prev_tail: for a window, the previous window's last kept unit (key,
            start in this window's seconds), so a word both windows own at the
            seam is emitted once.
    Returns:
        Dict with text, confidence, latency_ms, or error code.
        Structure: {"text": str, "confidence": float, "latency_ms": int}
        Or error response: {"error": str, "code": str}
    """
    # A window is decoded whole and carries its own context; there is no other
    # decode path (the legacy tail-prepend / stitch chunk path is gone), so a
    # request without a keep range is rejected before anything is decoded.
    if keep_range is None:
        return create_error_response(
            "transcription requires a keep range (keep_from_s)",
            error_type="INFERENCE",
            code="INVALID_REQUEST_FORMAT",
        )
    # ── Task 3.13: Request Tracing ───────────────────────────────────────────────
    request_id = RequestTracer.start_request(action="transcribe")
    start = time.monotonic()
    request_latency_ms = 0
    # Issue #41 (F-028): end_request is NOT stats-idempotent — every call
    # adds to _latency_distribution and _total_latency_ms even though the
    # record dict merely updates — so every path closes the request exactly
    # once through this helper, and the FATAL wrap below only closes when no
    # inner arm already did.
    request_closed = False

    def _close_request(
        success: bool, error: Optional[str] = None, latency_ms: Optional[int] = None
    ) -> None:
        nonlocal request_closed, request_latency_ms
        if request_closed:
            return
        request_closed = True
        if latency_ms is None:
            request_latency_ms = int((time.monotonic() - start) * 1000)
        else:
            request_latency_ms = latency_ms
        if error is not None:
            RequestTracer.record_error(request_id, error)
        RequestTracer.end_request(
            request_id, request_latency_ms, success=success, error=error
        )

    # Issue #41 (F-028): the whole post-start body is wrapped so an escape
    # from anywhere after start_request (e.g. vad_filter, which runs outside
    # any inner try) closes the tracer with success=False before propagating
    # to the dispatch loop's FATAL arm — a failed request can no longer stay
    # open at the seeded success=True / latency 0 defaults and bias
    # average_latency_ms.
    try:
        # Load model (lazy)
        try:
            load_model()
            _model_ready = (
                (_recognizer is not None)
                if INFERENCE_BACKEND == "sherpa"
                else (_tokenizer is not None and _model is not None)
            )
            if not _model_ready:
                _close_request(success=False, error="Model not loaded", latency_ms=0)
                return create_error_response(
                    "Model not loaded",
                    error_type="MODEL_LOAD",
                    code="MODEL_LOAD_FAILED",
                )
        except Exception as e:
            _close_request(success=False, error=str(e), latency_ms=0)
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
            _close_request(success=False, error=f"Audio load failed: {str(e)}")
            logger.error(f"[transcribe] Audio load failed: {e}")
            return create_error_response(
                f"Audio load failed: {str(e)}",
                error_type="AUDIO",
                code="AUDIO_LOAD_FAILED",
            )
        # VAD gate — skip transcription if no speech detected
        if vad_filter(audio) is None:
            _close_request(success=True)
            return {
                "text": "",
                "confidence": 0.0,
                "latency_ms": request_latency_ms,
                "backend": INFERENCE_BACKEND,
            }
        try:
            inference_result = _run_window_inference(
                audio, keep_range[0], keep_range[1], prev_tail
            )
        except Exception as e:
            _close_request(success=False, error=f"Inference failed: {str(e)}")
            logger.error(f"[transcribe] Window inference failed: {e}")
            return create_error_response(
                f"Inference failed: {str(e)}",
                error_type="INFERENCE",
                code="INFERENCE_FAILED",
            )
        if "error" in inference_result:
            _close_request(
                success=False,
                error=str(inference_result.get("error") or "inference failed"),
            )
            return inference_result
        window_text = inference_result["text"]
        try:
            final_text = postprocess_results(
                window_text, window_starts_sentence(prev_tail)
            )
        except Exception as e:
            logger.warning(f"[transcribe] Post-processing failed (non-fatal): {e}")
            final_text = window_text
        _close_request(success=True)
        window_response = {
            "text": final_text,
            "confidence": inference_result.get("confidence"),
            "latency_ms": request_latency_ms,
            "backend": INFERENCE_BACKEND,
        }
        if "tail" in inference_result:
            window_response["tail"] = inference_result["tail"]
        return window_response
    except Exception as e:
        # FATAL escape: close the tracer (no-op when an inner arm already
        # closed) before the dispatch loop's generic handler emits the
        # FATAL_ERROR envelope.
        _close_request(success=False, error=str(e))
        raise


def warmup() -> None:
    """Warm up the model with a dummy inference on a zero tensor.
    Skips warmup if already completed successfully in a previous run
    (indicated by existence of the warmup-complete flag file).

    Retry Logic (Task 4.1, 4.2):
    - Max 3 retries with exponential backoff on transient failures
    - Each retry logs progress with attempt number
    """
    import numpy as np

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
        start_time = time.monotonic()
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
            warmup_ms = int((time.monotonic() - start_time) * 1000)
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


def _openvino_weights_available() -> bool:
    """True when the optional OpenVINO weights (openvino_model.bin) are bundled.

    Release builds ship the sherpa-onnx engine only; the OpenVINO weights have
    no public non-gated source and are not bundled, so the OpenVINO engine
    (the explicit INFERENCE_BACKEND=openvino choice and the sherpa import
    fallback) is unavailable without them.
    """
    bin_path = MODEL_DIR / "openvino_model.bin"
    try:
        return bin_path.is_file() and bin_path.stat().st_size > 0
    except OSError:
        return False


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
        request: JSON request dict with audio_path and a keep range
            (keep_from_s, optional keep_to_s); without one the request is
            rejected as INVALID_REQUEST_FORMAT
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
    # The keep range (and optional previous tail) ride in the same request
    # dict as for an audio frame; transcribe() rejects a missing range.
    keep_range, keep_error = parse_keep_range(request)
    if keep_error is not None:
        return {"error": keep_error, "code": "INVALID_REQUEST_FORMAT"}
    prev_tail, tail_error = parse_prev_tail(request)
    if tail_error is not None:
        return {"error": tail_error, "code": "INVALID_REQUEST_FORMAT"}
    return transcribe(resolved_path, keep_range=keep_range, prev_tail=prev_tail)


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
    uptime = int(time.monotonic() - _worker_start_time) if _worker_start_time else 0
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
        # Issue #39 (F-037): confidence values are softmax probabilities in
        # [0, 1] on the openvino path (sherpa reports confidence: None); the
        # flag names the semantics so consumers never have to guess.
        "confidence_is_probability": True,
    }


# ── Worker protocol v2 (issue #12) ─────────────────────────────────────────
PROTOCOL_VERSION = 1
_WORKER_EVENT_ID = "worker"
_MAX_AUDIO_FRAME_BYTES = 100 * 1024 * 1024  # mirrors main's 100 MB guard
# Issue #39 (F-019): the wire error-code vocabulary. Single source of truth is
# src/shared/error-codes.ts (TS union + this frozenset mirror, same pattern as
# _MAX_AUDIO_FRAME_BYTES above); the emit-site literals below intentionally
# remain double-quoted strings and MUST stay members of this set.
TRANSCRIPTION_ERROR_CODES = frozenset({
    # worker-emitted
    "AUDIO_FRAME_SHORT_READ",
    "AUDIO_FRAME_TOO_LARGE",
    "AUDIO_LOAD_FAILED",
    "FATAL_ERROR",
    "FILE_NOT_FOUND",
    "INFERENCE_FAILED",
    "INVALID_ACTION",
    "INVALID_AUDIO_FRAME",
    "INVALID_AUDIO_PATH",
    "INVALID_ENVELOPE",
    "INVALID_REQUEST_FORMAT",
    "MODEL_LOAD_FAILED",
    "PATH_OUTSIDE_SANDBOX",
    "REQUEST_TOO_LARGE",
    "WORKER_CRASH",
    # synthesized by the Electron main process
    "BUSY_TRY_LATER",
    "INTERNAL_ERROR",
    "INVALID_AUDIO",
    "WORKER_EXITED",
    "WORKER_STARTUP_TIMEOUT",
})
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
    """Emit a backend-status event. Only the "error" state is emitted today."""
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
            "recent_errors_count": stats.get("recent_errors_count", 0),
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
    now = time.monotonic()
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


def _print_envelope_safely(obj: Dict[str, Any]) -> None:
    """Write one JSON envelope to stdout, never raising (issue #39, F-030).

    Every dispatch-loop envelope write goes through here: a print on a
    possibly-broken stdout pipe must not escape its (often except-arm) caller,
    mask the original error, and kill the message loop. The worker's own
    restart-on-exit path (main process) owns recovery when stdout is truly
    dead; the loop only needs to stop the blast radius of one failed write.
    """
    try:
        print(json.dumps(obj), flush=True)
    except Exception as e:
        logger.warning(f"Envelope could not be written to stdout: {e}")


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
    # Checked after the frame bytes are consumed, so a bad range never
    # desyncs the stream.
    keep_range, keep_error = parse_keep_range(request.get("payload"))
    if keep_error is not None:
        return {"error": keep_error, "code": "INVALID_REQUEST_FORMAT"}
    if keep_range is None:
        # The only decode path is a window with a keep range; nothing is decoded.
        return {
            "error": "audio request requires a keep range (payload.keep_from_s)",
            "code": "INVALID_REQUEST_FORMAT",
        }
    prev_tail, tail_error = parse_prev_tail(request.get("payload"))
    if tail_error is not None:
        return {"error": tail_error, "code": "INVALID_REQUEST_FORMAT"}
    try:
        audio = preprocess_audio(wav_bytes=audio_bytes)
    except (ValueError, OSError, RuntimeError) as e:
        return {
            "error": f"could not decode audio frame: {e}",
            "code": "INVALID_AUDIO_FRAME",
        }
    return transcribe(audio_data=audio, keep_range=keep_range, prev_tail=prev_tail)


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


def _preinit_optional_components() -> None:
    """Warm optional components and publish their actual initialization state."""
    global _vad_stage_state, _abbreviations_stage_state, _spelling_stage_state
    try:
        vad = _init_vad()
    except Exception as e:
        logger.debug(f"VAD pre-init note: {e}")
        _vad_stage_state = "failed"
        vad = None
    if _vad_stage_state == "unknown":
        _vad_stage_state = "active" if vad is not None else "missing"

    if ENABLE_ABBREVIATION_EXPANSION:
        try:
            abbrevs = load_abbreviations()
            if _abbreviations_stage_state == "unknown":
                _abbreviations_stage_state = (
                    "active" if isinstance(abbrevs, dict) else "failed"
                )
        except Exception as e:
            logger.debug(f"Abbreviation pre-init note: {e}")
            _abbreviations_stage_state = "failed"
    else:
        _abbreviations_stage_state = "disabled"

    if ENABLE_SPELL_CORRECTION:
        try:
            checker = _get_symspell()
            if _spelling_stage_state == "unknown":
                _spelling_stage_state = "active" if checker is not None else "missing"
        except Exception as e:
            logger.debug(f"Spelling pre-init note: {e}")
            _spelling_stage_state = "failed"
    else:
        _spelling_stage_state = "disabled"

    valid_states = {"active", "disabled", "missing", "failed", "unknown"}
    stages = {
        "vad": _vad_stage_state if _vad_stage_state in valid_states else "unknown",
        "abbreviations": (
            _abbreviations_stage_state
            if _abbreviations_stage_state in valid_states
            else "unknown"
        ),
        "spelling": (
            _spelling_stage_state
            if _spelling_stage_state in valid_states
            else "unknown"
        ),
    }
    _emit_event("stages", backend=INFERENCE_BACKEND, stages=stages)


def main() -> None:
    """Main entry point for the inference worker process.
    Runs message loop with extracted handlers. Registers the exit cleanup
    with atexit (single registration owner, issue #40 F-033) and calls it
    explicitly after the dispatch loop.
    """
    global _worker_start_time, INFERENCE_BACKEND
    _worker_start_time = time.monotonic()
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
    # Issue #40 (F-033): single registration owner. atexit covers abnormal
    # exits (stdin EOF/crash path) and main() calls _cleanup_on_exit
    # explicitly after the dispatch loop; the re-entrancy guard keeps it a
    # single execution. The historical CleanupManager.register_hook
    # (_cleanup_on_exit) self-registration is gone — the handler itself calls
    # execute_hooks(), so registering it as a hook was latent recursion.
    atexit.register(_cleanup_on_exit)
    logger.info("Exit cleanup registered (atexit)")

    # ── Task 3.17: Initialize Log Rotator ───────────────────────────────────────
    # Configure log rotation for the worker log file
    if "log_file" in globals() and log_file:
        LogRotator.set_log_path(log_file)
        LogRotator.set_max_log_size_mb(10.0)  # Rotate at 10MB
        # Issue #15: the rotator was configured but never invoked anywhere —
        # check it once at startup; the dispatch loop re-checks every 50 requests.
        LogRotator.rotate_if_needed()
        logger.info(f"[LOGROTATE] Log rotation configured: {log_file}")

    # Explicit INFERENCE_BACKEND=openvino on a sherpa-only build: fail with the
    # real cause BEFORE the dependency check (which would import openvino/torch
    # and report a misleading missing-package list) or any model load.
    if INFERENCE_BACKEND == "openvino" and not _openvino_weights_available():
        error_msg = (
            "INFERENCE_BACKEND=openvino was requested but the OpenVINO engine is "
            "not available in this build (openvino_model.bin is not bundled; "
            "release builds ship the sherpa-onnx engine only). Unset "
            "INFERENCE_BACKEND to use sherpa-onnx."
        )
        logger.critical(error_msg)
        _emit_backend_status("error", error_msg, error="IMPORT_FAILED")
        sys.exit(1)

    # Pre-flight dependency check
    dep_failures = _check_dependencies()
    # Graceful backend fallback: if sherpa_onnx is the ONLY missing package,
    # auto-switch to openvino instead of crashing the worker.
    # This lets the app run on systems where sherpa-onnx is not yet installed
    # while the model bundle is being deployed.
    if dep_failures and INFERENCE_BACKEND == "sherpa":
        failed_names = {n for n, _ in dep_failures}
        if failed_names == {"sherpa_onnx"} and not _openvino_weights_available():
            # Falling back would only trade this clear cause for a misleading
            # OpenVINO dependency/model-load failure: say what is actually wrong.
            sherpa_err = next((e for n, e in dep_failures if n == "sherpa_onnx"), "")
            error_msg = (
                f"The sherpa-onnx speech engine failed to load ({sherpa_err}) and the "
                f"OpenVINO fallback engine is not available in this build "
                f"(openvino_model.bin is not bundled). Reinstall the application."
            )
            logger.critical(error_msg)
            _emit_backend_status("error", error_msg, error="IMPORT_FAILED")
            sys.exit(1)
        if failed_names == {"sherpa_onnx"}:
            logger.warning(
                "sherpa_onnx not installed — automatically falling back to openvino "
                "backend. Install sherpa-onnx==1.13.8 into the python-runtime to "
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
        _preinit_optional_components()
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
            _print_envelope_safely(
                _error_envelope("unknown", "REQUEST_TOO_LARGE", "Request too large")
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
                    _print_envelope_safely(validation_error)
                else:
                    response = handle_v2_request(recovered)
                    _print_envelope_safely(response)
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
                _print_envelope_safely(validation_error)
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
                    _print_envelope_safely(
                        _error_envelope(req_id, "PATH_OUTSIDE_SANDBOX", f"Invalid request format: {e}")
                    )
                    continue
                except ValueError as e:
                    logger.warning(f"Request validation failed: {e}")
                    _print_envelope_safely(
                        _error_envelope(req_id, "INVALID_REQUEST_FORMAT", f"Invalid request format: {e}")
                    )
                    continue
            response = handle_v2_request(request)
            _print_envelope_safely(response)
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
                        _print_envelope_safely(validation_error)
                        continue
                    response = handle_v2_request(recovered)
                    _print_envelope_safely(response)
                    if isinstance(response.get("payload"), dict) and response[
                        "payload"
                    ].get("shutdown"):
                        break
        except json.JSONDecodeError as e:
            logger.error(f"Invalid request line received. Error: {e}")
            _print_envelope_safely(
                _error_envelope(
                    "unknown", "INVALID_ENVELOPE", f"Malformed request line: {e}"
                )
            )
        except Exception as e:
            logger.exception(f"Fatal error processing request: {e}")
            # Issue #39 (F-030): this write sits INSIDE the except arm — a
            # BrokenPipeError from the print itself used to escape the handler
            # (an exception raised in an except block is not caught by the
            # same try), killing the loop and masking the original error.
            _print_envelope_safely(
                _error_envelope(
                    req_id if isinstance(req_id, str) else "unknown",
                    "FATAL_ERROR",
                    str(e),
                )
            )
    # Issue #15 review (PRR-001): the cleanup hook was registered but nothing
    # ever invoked it (execute_hooks() lived only inside the function itself),
    # so the exit path never ran in production. Run it explicitly on the
    # graceful-exit path; the atexit registration in main() covers abnormal exits.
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
    registers it with atexit for abnormal exits; the guard below makes those
    two call paths a single execution (issue #40 F-033 removed the third,
    hook-based registration).
    """
    global _cleanup_completed
    if _cleanup_completed:
        return
    _cleanup_completed = True
    global _model
    logger.info("=" * 60)
    logger.info("Starting cleanup on exit...")
    # Section 1: caches (vocabulary / abbreviations)
    try:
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
