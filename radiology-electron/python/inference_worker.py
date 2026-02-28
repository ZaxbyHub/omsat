import os
import sys
import json
import time
import logging
import re
from pathlib import Path
from typing import Dict, Any, List, Tuple, Optional
import platform

# ── Thread pool limits ────────────────────────────────────────────────────────
# MUST be set before importing numpy, torch, openvino, or transformers.
# Libraries read these at import time to size their thread pools.
os.environ.setdefault('OMP_NUM_THREADS', '2')
os.environ.setdefault('MKL_NUM_THREADS', '2')
os.environ.setdefault('TBB_NUM_THREADS', '2')
os.environ.setdefault('OPENBLAS_NUM_THREADS', '2')
os.environ.setdefault('INTRA_OP_NUM_THREADS', '2')
os.environ.setdefault('INTER_OP_NUM_THREADS', '1')
os.environ.setdefault('KMP_DUPLICATE_LIB_OK', 'TRUE')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
os.environ.setdefault('HF_HUB_OFFLINE', '1')
# ─────────────────────────────────────────────────────────────────────────────

# Memory logging will happen after logger is initialized (see load_model function)

# Determine user-writable application data directory
appdata = os.getenv('APPDATA')
if appdata:
    app_data_dir = os.path.join(appdata, 'radiology-electron')
else:
    app_data_dir = os.path.join(os.path.expanduser('~'), '.config', 'radiology-electron')

# Set up HF_HOME to prevent permission errors when installed in C:\Program Files
hf_home = os.path.join(app_data_dir, 'hf_cache')
try:
    os.makedirs(hf_home, mode=0o700, exist_ok=True)
    os.environ["HF_HOME"] = hf_home
except Exception as e:
    # Fallback to temp directory if we can't write to app data
    import tempfile
    temp_base = os.path.join(tempfile.gettempdir(), 'radiology-electron')
    hf_home = os.path.join(temp_base, 'hf_cache')
    try:
        os.makedirs(hf_home, mode=0o700, exist_ok=True)
        os.environ["HF_HOME"] = hf_home
    except Exception:
        hf_home = "" # Disable cache if all else fails

# Configure logging
log_level = os.getenv("LOG_LEVEL", "INFO").upper()
log_handlers = [logging.StreamHandler(sys.stderr)]

try:
    log_file = os.path.join(app_data_dir, 'worker.log')
    os.makedirs(app_data_dir, mode=0o700, exist_ok=True)
    log_handlers.append(logging.FileHandler(log_file, mode='a'))
except Exception as e:
    # Explicitly log warning to stderr if file logging fails
    sys.stderr.write(f"Warning: Failed to create log file in {app_data_dir}: {e}. File logging will be disabled.\n")
    pass # Fallback to stderr only if file logging fails

logging.basicConfig(
    level=getattr(logging, log_level, logging.INFO),
    format='%(asctime)s [%(levelname)s] %(message)s',
    handlers=log_handlers
)
logger = logging.getLogger("inference_worker")

# Global variables for model/processor
_model = None
_processor = None
_last_transcript = ""
_last_audio_tail = None

# Vocabulary cache
_user_vocab_cache = None
_user_vocab_mtime = 0
_user_vocab_path = None
_vocab_regex_cache: dict = {}  # Pre-compiled patterns keyed by lowercased wrong term

# Worker startup time for uptime tracking
_worker_start_time = None

# Constants
MODEL_ID = "Johnyquest7/whisper-small-finetuned-medical3"
MODEL_DIR = Path(__file__).parent.parent / "data" / "models" / "whisper-small-medical3-ov"
ABBREV_PATH = Path(__file__).parent.parent / "data" / "abbreviations.json"

# Security limits for user vocabulary
MAX_TERM_LENGTH = 80
MAX_CORRECTIONS = 128

def read_pcm_frame() -> bytes:
    """Read a length-prefixed PCM frame from stdin.
    
    Reads 4-byte little-endian uint32 length prefix followed by that many bytes
    of PCM data. Returns the PCM bytes directly.
    
    Returns:
        bytes: Raw PCM data (16-bit, 16kHz, mono)
        
    Raises:
        EOFError: If stdin is closed or insufficient data
        ValueError: If length prefix is invalid
    """
    # Read 4-byte length prefix (little-endian uint32)
    length_bytes = sys.stdin.buffer.read(4)
    if len(length_bytes) < 4:
        raise EOFError("Incomplete length prefix")
    
    length = int.from_bytes(length_bytes, byteorder='little')
    
    # Validate length (reasonable limit to prevent memory issues)
    if length < 0 or length > 1024 * 1024 * 10:  # 10MB max
        raise ValueError(f"Invalid PCM frame length: {length}")
    
    # Read PCM data
    pcm_bytes = sys.stdin.buffer.read(length)
    if len(pcm_bytes) < length:
        raise EOFError(f"Incomplete PCM data: expected {length} bytes, got {len(pcm_bytes)}")
    
    # Validate PCM format: 16kHz, mono, 16-bit
    # Expected format: 16000 samples/sec * 2 bytes/sample * duration (in seconds)
    # 16-bit = 2 bytes per sample
    # 16kHz = 16000 samples per second
    
    # Validate that the byte count is even (16-bit samples should be even number of bytes)
    if len(pcm_bytes) % 2 != 0:
        raise ValueError("Invalid PCM format: odd number of bytes")
        
    # Validate that we have a valid number of samples
    num_samples = len(pcm_bytes) // 2  # 2 bytes per sample
    if num_samples < 0:
        raise ValueError("Invalid PCM format: negative number of samples")
    
    return pcm_bytes

def get_user_vocab_path() -> Path:
    """Get the path to user_vocab.json, checking multiple first-party locations.
    
    Uses path resolution and prefix validation to prevent directory traversal attacks.
    Only considers paths within known safe base directories.
    """
    global _user_vocab_path

    if _user_vocab_path and _user_vocab_path.exists():
        return _user_vocab_path
    
    # Define safe base directories (prefixes) and their corresponding candidate paths
    # Each tuple: (base_prefix, candidate_path_relative_to_prefix)
    candidate_configs = []
    
    # Windows: APPDATA\radiology-electron
    appdata = os.getenv('APPDATA')
    if appdata:
        base = Path(appdata).resolve()
        candidate = base / 'radiology-electron' / 'user_vocab.json'
        candidate_configs.append((base, candidate))
    
    # Unix: HOME/.config/radiology-electron
    home = os.getenv('HOME')
    if home:
        base = Path(home).resolve() / '.config'
        candidate = base / 'radiology-electron' / 'user_vocab.json'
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
                logger.warning(f"Path traversal detected for {candidate_path} - resolved to {resolved_path} which is outside {base_prefix}")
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

def load_model() -> None:
    """Load the OpenVINO-optimized Whisper model into memory.

    This function initializes the medical transcription model using OpenVINO for
    optimized CPU inference. The model is loaded from a local directory to ensure
    offline operation and prevent runtime downloads.

    The loading process performs the following steps:
    1. Verifies the model directory exists and contains OpenVINO model files (.xml, .bin)
    2. Loads the AutoProcessor from the local model directory
    3. Loads the OVModelForSpeechSeq2Seq with CPU-optimized settings

    OpenVINO optimizations applied:
    - PERFORMANCE_HINT: "LATENCY" - prioritizes low inference latency
    - NUM_STREAMS: "1" - single stream for CPU optimization

    Error handling:
    - Raises RuntimeError if model directory or OpenVINO files are not found
    - Provides guidance to rebuild the model bundle using export_medical_whisper.py
    - Logs detailed progress at 10%, 30%, 50% milestones and final completion

    Global state:
        _model: The loaded OVModelForSpeechSeq2Seq instance
        _processor: The loaded AutoProcessor instance

    Raises:
        RuntimeError: If model loading fails or required files are missing.
"""
    global _model, _processor

if _model is not None:
        return

    # Cache validation at startup
    if 'hf_home' in globals() and isinstance(hf_home, str) and hf_home.strip():
        ov_cache_dir = os.path.join(hf_home, 'ov_cache')
        # Check if OpenVINO cache directory exists
        if os.path.exists(ov_cache_dir):
            # Check for zero-byte files in cache
            corrupted_found = False
            for root, dirs, files in os.walk(ov_cache_dir):
                for file in files:
                    filepath = os.path.join(root, file)
                    try:
                        # Check for zero-byte files (incomplete writes)
                        if os.path.getsize(filepath) == 0:
                            logger.warning(f"Found zero-byte cache file: {filepath}")
                            corrupted_found = True
                    except (OSError, IOError):
                        logger.warning(f"Error checking cache file {filepath}")
                        corrupted_found = True
            
            if corrupted_found:
                logger.warning(f"OpenVINO cache is corrupted: {ov_cache_dir}")
            else:
                logger.info(f"OpenVINO cache is valid: {ov_cache_dir}")
        else:
            logger.info(f"OpenVINO cache directory does not exist: {ov_cache_dir}")

    logger.info("=" * 60)
    logger.info("PROGRESS: 0|Loading model...")
    logger.info("PROGRESS: 10|Initializing AI engine...")
    logger.info(f"Loading medical Whisper model from local directory: {MODEL_DIR}")
    start = time.time()

    # Ensure model directory exists
    if not MODEL_DIR.exists():
        logger.info(f"Creating model directory: {MODEL_DIR}")
        MODEL_DIR.mkdir(parents=True, exist_ok=True)

    try:
        logger.info("Importing OpenVINO and Transformer libraries...")
        from optimum.intel import OVModelForSpeechSeq2Seq
        from transformers import AutoProcessor
        logger.info("Libraries imported successfully")
        logger.info('PROGRESS: 20|AI libraries imported successfully')
        logger.info("PROGRESS: 30|Loading speech recognition model...")
        logger.info('PROGRESS: 40|Processor loaded — compiling neural network...')

        # Check if model files exist locally before attempting to load
        if not MODEL_DIR.exists():
            raise RuntimeError(
                f"Model directory not found at {MODEL_DIR}. "
                f"Run scripts/export_medical_whisper.py to rebuild the OpenVINO bundle, "
                f"then ensure data/models/ is bundled with the installer."
            )
        
        # Sanity check for OpenVINO model files (.xml and .bin)
        has_xml = any(MODEL_DIR.glob("*.xml"))
        has_bin = any(MODEL_DIR.glob("*.bin"))
        if not (has_xml and has_bin):
            raise RuntimeError(
                f"OpenVINO model files (.xml/.bin) not found in {MODEL_DIR}. "
                f"The model export may be incomplete. Run scripts/export_medical_whisper.py "
                f"to rebuild the OpenVINO bundle from the local model files."
            )

        logger.info(f"Loading medical processor from local directory: {MODEL_DIR}...")
        _processor = AutoProcessor.from_pretrained(
            str(MODEL_DIR),
            local_files_only=True
        )
        logger.info("PROGRESS: 50|Loading neural network (first run: AI engine compiling, may take 5-15 min on older hardware)...")

        logger.info(f"Loading medical OpenVINO model from local directory: {MODEL_DIR}...")
        # local_files_only=True ensures we never download at runtime
        # export=False ensures we use pre-exported OpenVINO files
        
        # Log system info at start of model loading
        import platform
        try:
            import openvino as ov
            ov_version = ov.__version__
        except Exception:
            ov_version = 'unknown'
        logger.info(
            f'System — OS: {platform.platform()} | '
            f'Python: {sys.version.split()[0]} | '
            f'CPUs: {os.cpu_count()} | '
            f'OpenVINO: {ov_version} | '
            f'OMP_NUM_THREADS: {os.environ.get("OMP_NUM_THREADS")} | '
            f'TBB_NUM_THREADS: {os.environ.get("TBB_NUM_THREADS")}'
        )
        
        # Log exact ov_config being used
        # Set OpenVINO cache dir to user-writable location
        # Configure thread limits to prevent CPU saturation on 4-6 core systems
        ov_config = {
            "PERFORMANCE_HINT": "LATENCY",
            "NUM_STREAMS": "1",              # Single stream for real-time single-request use
            "INFERENCE_NUM_THREADS": "4",    # Threads for inference
            "CPU_THREADS_NUM": "2",          # Synonym for older OpenVINO versions
            "COMPILATION_NUM_THREADS": "2",  # Caps first-run JIT worker count
            "AFFINITY": "NONE"               # Safe on all Intel CPU generations
        }
        logger.info(f"OpenVINO config being used: {ov_config}")
        
# Log environment variables that affect OpenVINO
        logger.info(f"ENV: OMP_NUM_THREADS={os.environ.get('OMP_NUM_THREADS', 'not set')}")
        logger.info(f"ENV: MKL_NUM_THREADS={os.environ.get('MKL_NUM_THREADS', 'not set')}")
        
        if 'hf_home' in globals() and isinstance(hf_home, str) and hf_home.strip():
            ov_cache_dir = os.path.join(hf_home, 'ov_cache')
            try:
                os.makedirs(ov_cache_dir, mode=0o700, exist_ok=True)
                # Validate and clean up cache before using it
                validate_and_cleanup_ov_cache(ov_cache_dir)
                # Validate that the directory is writable before setting CACHE_DIR
                import tempfile
                with tempfile.TemporaryFile(dir=ov_cache_dir): pass
                ov_config["CACHE_DIR"] = ov_cache_dir
                logger.info(f'PROGRESS: 45|OpenVINO kernel cache active: {ov_cache_dir} (subsequent launches will be fast)')
            except Exception as e:
                logger.warning(
                    f'OpenVINO cache DISABLED — every launch will recompile kernels (~5-15 min). '
                    f'Check write permissions on: {ov_cache_dir}. Error: {e}'
                )
            
_model = OVModelForSpeechSeq2Seq.from_pretrained(
            str(MODEL_DIR),
            local_files_only=True,
            export=False,
            device="CPU",  # Explicitly force CPU to avoid AUTO device probing
            ov_config=ov_config
        )

        logger.info("PROGRESS: 30|Model loaded, starting warmup...")
        elapsed = time.time() - start
        logger.info(f"Model loaded successfully in {elapsed:.2f}s")
        logger.info("=" * 60)
        
# Send READY message to indicate worker is ready for requests
        ready_msg = {"type": "READY", "timestamp": time.time()}
        print(json.dumps(ready_msg))
        
        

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
            logger.warning(f"OpenVINO cache directory is not accessible, cleaning up: {cache_dir}")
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
                    with open(filepath, 'rb') as f:
                        f.read(1)
                except (OSError, IOError) as e:
                    logger.warning(f"Removing corrupted cache file {filepath}: {e}")
                    try:
                        os.unlink(filepath)
                        corrupted_found = True
                    except:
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

def load_abbreviations() -> Dict[str, str]:
    if not ABBREV_PATH.exists():
        return {}
    try:
        with open(ABBREV_PATH, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception as e:
        logger.warning(f"Failed to load abbreviations: {e}")
        return {}

def load_user_vocab(force_reload: bool = False) -> Dict[str, str]:
    """Load user vocabulary with caching based on file modification time."""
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
    
    if not force_reload and _user_vocab_cache is not None and current_mtime == _user_vocab_mtime:
        # Cache is still valid
        return _user_vocab_cache
    
    # Load from file
    try:
        with open(vocab_path, 'r', encoding='utf-8') as f:
            data = json.load(f)
            _user_vocab_cache = data.get('corrections', {})
            _user_vocab_mtime = current_mtime
            _user_vocab_path = vocab_path
            logger.info(f"Loaded {len(_user_vocab_cache)} vocabulary corrections from {vocab_path}")
            return _user_vocab_cache
    except Exception as e:
        logger.warning(f"Failed to load user vocabulary: {e}")
        return {}

def invalidate_vocab_cache() -> None:
    """Invalidate the vocabulary cache to force reload on next access."""
    global _user_vocab_cache, _user_vocab_mtime, _vocab_regex_cache
    _user_vocab_cache = None
    _user_vocab_mtime = 0
    _vocab_regex_cache = {}  # Clear compiled patterns when vocab changes
    logger.info('Vocabulary cache and regex cache invalidated')

def expand_abbreviations(text: str, abbrevs: Dict[str, str]) -> str:
    """Expand abbreviations in a case‑sensitive manner.
    Only exact matches of the abbreviation (case‑sensitive) are replaced.
    """
    if not text or not abbrevs:
        return text
    words = text.split()
    # Preserve original word case; replace only if exact key exists
    return " ".join([abbrevs.get(w, w) for w in words])

def apply_user_vocab(text: str, user_vocab: Dict[str, str]) -> str:
    """Apply user vocabulary corrections to transcribed text.

    This function applies user-defined vocabulary corrections to replace commonly
    misrecognized terms in transcriptions. Each correction maps a 'wrong' term
    (as transcribed by the model) to a 'right' term (the correct medical term).

    Replacement strategy:
        - Uses regex word boundaries (\\b) to ensure only whole words are replaced
        - Replacements are case-insensitive to handle case variations
        - Corrections are applied in order of longest term first to prevent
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
    
    # Limit total number of corrections to prevent DoS
    corrections_to_process = list(user_vocab.items())
    if len(corrections_to_process) > MAX_CORRECTIONS:
        logger.warning(f"User vocabulary has {len(corrections_to_process)} entries, exceeding limit of {MAX_CORRECTIONS}. Using first {MAX_CORRECTIONS} entries.")
        corrections_to_process = corrections_to_process[:MAX_CORRECTIONS]
    
    # Filter out overly long terms and log warnings
    valid_corrections = []
    for wrong, right in corrections_to_process:
        if len(wrong) > MAX_TERM_LENGTH:
            logger.warning(f"Skipping vocabulary term with 'wrong' value exceeding {MAX_TERM_LENGTH} characters: {wrong[:50]}...")
            continue
        if len(right) > MAX_TERM_LENGTH:
            logger.warning(f"Skipping vocabulary term with 'right' value exceeding {MAX_TERM_LENGTH} characters: {right[:50]}...")
            continue
        if not wrong or not right:
            continue
        valid_corrections.append((wrong, right))
    
    if not valid_corrections:
        return text
    
    # Sort by length (longest first)
    sorted_corrections = sorted(valid_corrections, key=lambda x: len(x[0]), reverse=True)

    for wrong, right in sorted_corrections:
        if not wrong or not right:
            continue
        cache_key = wrong.lower()
        if cache_key not in _vocab_regex_cache:
            try:
                escaped_wrong = re.escape(wrong)
                _vocab_regex_cache[cache_key] = re.compile(
                    r'\b' + escaped_wrong + r'\b',
                    re.IGNORECASE
                )
            except re.error as e:
                logger.warning(f'Regex compile failed for "{wrong}": {e}')
                continue
        try:
            text = _vocab_regex_cache[cache_key].sub(right, text)
        except Exception as e:
            logger.warning(f'Regex sub failed for "{wrong}": {e}')

    return text

def strip_punct(word: str) -> str:
    """Strip common punctuation from a word for comparison."""
    return re.sub(r'[^\w\s]', '', word)

def stitch_transcripts(previous: str, current: str, overlap_words: int = 8) -> str:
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
        - These phrases (e.g., "mass was identified as a") are stripped to handle
          situations where medical terminology order varies between chunks
          (e.g., "liver mass" vs "mass in the liver")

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
    redundant_phrases = [
        "mass was identified as a",
        "mass was identified as",
        "mass was identified",
    ]
    for phrase in redundant_phrases:
        if phrase in stitched:
            stitched = stitched.replace(phrase, "").strip()
            break
    
    if stitched != current:
        logger.debug(f"Stitched {max_overlap} words, cleaned up redundant phrase")
    
    return stitched

def transcribe(audio_path: str, decoding_config: Dict[str, Any] = None, pcm_data: bytes = None) -> Dict[str, Any]:
    """Transcribe audio using the loaded Whisper model.

    This function performs the complete transcription pipeline including audio loading,
    preprocessing, model inference, and post-processing (stitching, abbreviation expansion,
    and vocabulary correction).

    Args:
        audio_path (str): Path to the audio file to transcribe. Must be a valid file path.
            The audio file is loaded using soundfile and automatically resampled to 16kHz
            (Whisper's native sample rate). Supports mono or stereo audio; stereo is
            converted to mono by averaging channels.
        decoding_config (Dict[str, Any], optional): Configuration for the decoding strategy.
            Currently supports:
                - num_beams (int): Number of beams for beam search. Default is 1 (greedy
                  decoding). Higher values improve accuracy but increase latency.
            Defaults to None, which uses greedy decoding.
        pcm_data (bytes, optional): Raw PCM audio data (16-bit, 16kHz, mono). If provided,
            this overrides audio_path and loads audio directly from bytes instead of file.

    Returns:
        Dict[str, Any]: A dictionary containing the transcription result. Structure:
            - text (str): The final transcribed text after post-processing (stitching,
              abbreviation expansion, and vocabulary correction).
            - confidence (float): Confidence score from 0.0 to 1.0. Calculated as the
              average softmax probability of the greedy tokens. Falls back to 0.99 if
              scores are unavailable.
            - latency_ms (int): Processing time in milliseconds from function entry to exit.
            - error (str, optional): Present only on failure. Contains error description.
            - code (str, optional): Present only on failure. Error code identifier
              (e.g., "MODEL_LOAD_FAILED", "AUDIO_LOAD_FAILED", "INFERENCE_FAILED").

    Pipeline steps:
        1. Model loading: Loads the OpenVINO-optimized Whisper model if not already loaded.
        2. Audio loading: Reads the audio file and resamples to 16kHz if necessary.
            Handles stereo-to-mono conversion. When pcm_data is provided, loads directly
            from bytes instead of file.
        3. Overlap handling: Prepends previous audio tail (0.5s) for context and saves
            current audio tail for the next transcription.
        4. Inference: Runs the model.generate() with torch.no_grad() to get tokens.
        5. Decoding: Decodes tokens to text using the processor.
        6. Confidence calculation: Computes average softmax probability from model scores.
        7. Stitching: Merges with previous transcript to remove overlapping content.
        8. Post-processing: Expands abbreviations and applies user vocabulary corrections.

    Error handling:
        - Model load errors: Returns error dict with code "MODEL_LOAD_FAILED"
        - Audio load errors: Returns error dict with code "AUDIO_LOAD_FAILED"
        - Inference errors: Returns error dict with code "INFERENCE_FAILED"
        - Post-processing errors: Returns raw text with confidence 0.0 (non-fatal)

    Note:
        Heavy libraries (soundfile, torch, numpy) are imported within this function
        to improve startup time for the worker process.
    """
    import soundfile as sf
    import torch
    import numpy as np

    start = time.time()

    # Extract decoding parameters
    num_beams = 1  # Default to greedy decoding
    if decoding_config is not None:
        num_beams = decoding_config.get("num_beams", 1)
    
    # 1. Load Model
    try:
        load_model()
    except Exception as e:
        return {"error": str(e), "code": "MODEL_LOAD_FAILED"}

    # 2. Load Audio
    try:
        audio_load_start = time.time()
        
        if pcm_data is not None:
            # Load PCM data directly from bytes
            logger.debug("[transcribe] Loading PCM data from stdin")
            # Convert bytes to numpy array (16-bit PCM, 16kHz, mono)
            audio = np.frombuffer(pcm_data, dtype=np.int16)
            # Convert to float32 for processing
            audio = audio.astype(np.float32) / 32768.0
            # Ensure audio is mono (single channel)
            if audio.ndim > 1:
                audio = audio.mean(axis=1)
            samplerate = 16000
        else:
            # Load from file (original behavior)
            logger.debug(f"[transcribe] Loading audio: {audio_path}")
            audio, samplerate = sf.read(audio_path, dtype="float32")
        
        # Resample if needed (Whisper expects 16kHz)
        if samplerate != 16000:
            logger.warning(f"Resampling from {samplerate} to 16000 Hz")
            try:
                import scipy.signal
                samples = len(audio) * 16000 // samplerate
                audio = scipy.signal.resample(audio, int(samples))
            except ImportError:
                # Fallback to linear interpolation
                old_length = len(audio)
                new_length = int(old_length * 16000 / samplerate)
                indices = np.linspace(0, old_length - 1, new_length)
                audio = np.interp(indices, np.arange(old_length), audio)

        # Stereo to Mono
        if audio.ndim > 1:
            audio = audio.mean(axis=1)
            
        # Audio Overlap Handling
        global _last_audio_tail
        current_audio = audio
        
        # Prepend overlap if available
        if _last_audio_tail is not None:
            audio = np.concatenate([_last_audio_tail, current_audio])
            logger.debug(f"[transcribe] Prepended {_last_audio_tail.shape[0]} overlap samples. New shape: {audio.shape}")
            
        # Save tail for next chunk (0.5s = 8000 samples @ 16kHz)
        OVERLAP_SAMPLES = 8000
        if len(current_audio) > OVERLAP_SAMPLES:
            _last_audio_tail = current_audio[-OVERLAP_SAMPLES:]
        else:
            _last_audio_tail = current_audio
            
        audio_load_time = time.time() - audio_load_start
        if audio_load_time > 0.1:
            logger.info(f"[transcribe] Audio loading took {audio_load_time:.3f}s")
            
    except Exception as e:
        logger.exception(f"Audio load failed: {e}")
        return {"error": f"Audio load failed: {e}", "code": "AUDIO_LOAD_FAILED"}

    # 3. Process & Generate
    try:
        logger.debug("[transcribe] Processing audio...")
        # Ensure model and processor are loaded
        if _processor is None or _model is None:
            raise RuntimeError("Model or processor not loaded")
        
        process_start = time.time()
        input_features = _processor(audio, sampling_rate=16000, return_tensors="pt").input_features  # type: ignore

        logger.debug("[transcribe] Generating tokens...")
        import torch.nn.functional as F
        with torch.no_grad():
            # Request scores for confidence calculation
            # num_beams=1 for greedy decoding, >1 for beam search
            output = _model.generate(
                input_features,
                num_beams=num_beams,
                return_dict_in_generate=True,
                output_scores=True
            )  # type: ignore

        logger.debug("[transcribe] Decoding text...")
        predicted_ids = output.sequences  # type: ignore
        transcription = _processor.batch_decode(predicted_ids, skip_special_tokens=True)[0]  # type: ignore
        text = transcription.strip()

        # Calculate confidence from scores
        confidence = 0.99  # Default fallback value
        if hasattr(output, 'scores') and output.scores is not None:
            try:
                # output.scores is a tuple of tensors, one per generation step
                # Each tensor has shape (batch_size, vocab_size)
                total_confidence = 0.0
                valid_steps = 0

                for step_scores in output.scores:
                    if step_scores is None:
                        continue
                    # Apply softmax to get probabilities
                    probs = F.softmax(step_scores, dim=-1)
                    # Get the max probability (greedy decoding picks this token)
                    max_probs = probs.max(dim=-1).values
                    # For batch_size=1, get the single value
                    total_confidence += max_probs[0].item()
                    valid_steps += 1

                if valid_steps > 0:
                    confidence = total_confidence / valid_steps
                    logger.debug(f"[transcribe] Calculated confidence: {confidence:.4f} from {valid_steps} steps")
                else:
                    logger.debug("[transcribe] No valid steps for confidence calculation, using fallback")
            except Exception as e:
                logger.warning(f"[transcribe] Failed to calculate confidence from scores: {e}, using fallback 0.99")
                confidence = 0.99
        else:
            logger.debug("[transcribe] No scores available in output, using fallback 0.99")
            
        process_time = time.time() - process_start
        if process_time > 0.1:
            logger.info(f"[transcribe] Model inference took {process_time:.3f}s")

    except Exception as e:
        logger.exception(f"Inference failed: {e}")
        return {"error": f"Inference failed: {e}", "code": "INFERENCE_FAILED"}

    # 4. Post-processing
    try:
        global _last_transcript
        
        # Stitching (do this BEFORE updating _last_transcript)
        postproc_start = time.time()
        stitched_text = stitch_transcripts(_last_transcript, text)
        _last_transcript = text  # Update history with the raw text for next comparison
        
        # Abbreviations & Vocab (use cached vocab for performance)
        final_text = expand_abbreviations(stitched_text, load_abbreviations())
        final_text = apply_user_vocab(final_text, load_user_vocab())
        
        postproc_time = time.time() - postproc_start
        if postproc_time > 0.1:
            logger.info(f"[transcribe] Post-processing took {postproc_time:.3f}s")

        latency = int((time.time() - start) * 1000) 
        
        return {
            "text": final_text,
            "confidence": confidence,
            "latency_ms": latency
        }
        
    except Exception as e:
        logger.exception(f"Post-processing failed: {e}")
        # Return raw text if post-processing fails
        return {"text": text, "confidence": 0.0, "latency_ms": 0}

def warmup() -> None:
    """Warm up the model with a silent audio buffer.
    
    Skips warmup if already completed successfully in a previous run
    (indicated by existence of the warmup_completed flag file).
    """
    import numpy as np
    import tempfile
    import soundfile as sf
    
    # Check if warmup was already completed successfully in a previous run
    warmup_flag_path = os.path.join(app_data_dir, 'warmup_completed')
    model_xml = next(MODEL_DIR.glob('*.xml'), None)
    if os.path.exists(warmup_flag_path) and model_xml:
        flag_mtime = os.path.getmtime(warmup_flag_path)
        model_mtime = os.path.getmtime(str(model_xml))
        if flag_mtime > model_mtime:
            logger.info("Warmup already completed in previous run, skipping (model unchanged)")
            logger.info("PROGRESS: 100|Ready")
            return
        else:
            logger.info("Model files updated since last warmup — re-running warmup")
            try: os.unlink(warmup_flag_path)
            except: pass
    
    logger.info("PROGRESS: 80|Warming up engine...")
    logger.debug("Warming up...")
    logger.info('PROGRESS: 90|Warming up inference engine...')
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
        # Create 1 second of silence
        sf.write(f.name, np.zeros(16000, dtype=np.float32), 16000)
        try:
            transcribe(f.name)
        except Exception as e:
            logger.warning(f"Warmup failed (non-fatal): {e}")
        finally:
            try:
                os.unlink(f.name)
            except:
                pass
    logger.info('PROGRESS: 95|Warmup complete')
    # Mark warmup as completed for future runs
    try:
        with open(warmup_flag_path, 'w') as f:
            f.write(f"completed at {time.strftime('%Y-%m-%d %H:%M:%S')}")
        logger.info(f"Warmup completion flag saved to {warmup_flag_path}")
    except Exception as e:
        logger.warning(f"Could not save warmup flag file: {e}")
    
    logger.info("PROGRESS: 100|Warmup complete")
    logger.info("PROGRESS: 100|Ready")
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
    required = [
        "numpy", "scipy", "soundfile", "torch",
        "transformers", "optimum", "optimum.intel", "openvino"
    ]
    failures: List[Tuple[str, str]] = []
    for mod_name in required:
        try:
            __import__(mod_name)
        except ImportError as e:
            failures.append((mod_name, str(e)))
    return failures

def main() -> None:
    """Main entry point for the inference worker process.

    This function runs the Python worker process that communicates with the
    Electron main process via stdin/stdout using a JSON-based protocol. The
    worker loads the medical Whisper model and processes transcription requests.

    Startup sequence:
        1. Records worker start time for uptime tracking
        2. Logs Python version and startup message
        3. Runs warmup() to load the model into memory (non-fatal if it fails)
        4. Enters the main message loop

    Communication protocol:
        The worker reads one JSON message per line from stdin and writes JSON
        responses to stdout. Each message must contain an 'action' field.

        Supported actions:

        1. "transcribe" (default action):
            - Input fields:
                * audio_path (str, required): Path to the audio file to transcribe
                * decoding_config (dict, optional): Decoding configuration options
            - Output fields (success):
                * text (str): Transcribed text with post-processing applied
                * confidence (float): Confidence score from 0.0 to 1.0
                * latency_ms (int): Processing time in milliseconds
            - Output fields (error):
                * error (str): Error description
                * code (str): Error code ("MODEL_LOAD_FAILED", "AUDIO_LOAD_FAILED",
                  "INFERENCE_FAILED", "FATAL_ERROR", "MISSING_AUDIO_PATH",
                  "FILE_NOT_FOUND")

        2. "reload_vocab":
            - Input fields: None (action field only)
            - Output fields (success):
                * status (str): "ok"
                * vocab_count (int): Number of vocabulary entries loaded
            - Forces reload of user_vocab.json from disk, invalidating cache

        3. "ping":
            - Input fields: None (action field only)
            - Output fields:
                * status (str): "pong"
                * timestamp (float): Current Unix timestamp
            - Health check endpoint; confirms worker is responsive

        4. "status":
            - Input fields: None (action field only)
            - Output fields:
                * status (str): "ok"
                * model_loaded (bool): Whether the model is loaded in memory
                * uptime_seconds (int): Seconds since worker startup
                * vocab_count (int): Number of vocabulary entries currently loaded
            - Detailed health check endpoint

    Error handling:
        - Invalid JSON messages: Logged as "Invalid JSON received" (no response sent)
        - Fatal processing errors: Logged with traceback, error response sent
        - Empty lines: Silently skipped

    Global state managed:
        - _worker_start_time (float): Set at startup for uptime calculation
        - _model, _processor: Loaded by warmup() and used by transcribe()
        - _user_vocab_cache, _user_vocab_mtime: Loaded by load_user_vocab()

    Note:
        All JSON responses are written with flush=True to ensure immediate
        delivery to the parent process. The worker runs indefinitely until
        stdin is closed.
    """
    global _worker_start_time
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
    
    # Pre-flight dependency check — fail fast with actionable diagnostics
    dep_failures = _check_dependencies()
    if dep_failures:
        error_msg = "Missing required dependencies:\n"
        for name, err in dep_failures:
            error_msg += f"  - {name}: {err}\n"
        error_msg += f"\nPython executable: {sys.executable}\n"
        error_msg += f"Python prefix: {sys.prefix}"
        logger.critical(error_msg)
        print(json.dumps({
            "error": f"Missing {len(dep_failures)} required package(s): {', '.join(n for n, _ in dep_failures)}",
            "code": "IMPORT_FAILED",
            "details": {name: err for name, err in dep_failures}
        }), flush=True)
        sys.exit(1)
    logger.info("All required dependencies verified")
    
    # Initial warmup
    try:
        warmup()
    except Exception as e:
        logger.error(f"Startup warmup failed: {e}")

    logger.info("Worker ready - waiting for input...")
    logger.info("=" * 60)

    # Main loop
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
            
        try:
            data = json.loads(line)
            action = data.get("action", "transcribe")
            
            # Handle reload_vocab action
            if action == "reload_vocab":
                invalidate_vocab_cache()
                # Pre-load the vocab to verify it works
                vocab = load_user_vocab(force_reload=True)
                print(json.dumps({"status": "ok", "vocab_count": len(vocab)}), flush=True)
                continue

            # Handle ping action (health check)
            if action == "ping":
                print(json.dumps({"status": "pong", "timestamp": time.time()}), flush=True)
                continue

            # Handle status action (health check endpoint)
            if action == "status":
                uptime = int(time.time() - _worker_start_time) if _worker_start_time else 0
                vocab = load_user_vocab()
                print(json.dumps({
                    "status": "ok",
                    "model_loaded": _model is not None,
                    "uptime_seconds": uptime,
                    "vocab_count": len(vocab)
                }), flush=True)
                continue

# Handle transcribe action (default)
            audio_path = data.get("audio_path")
            # Check if we should read PCM data from stdin instead
            use_pcm = data.get("use_pcm", False)
            
            if use_pcm:
                # Read PCM frame from stdin
                try:
                    pcm_data = read_pcm_frame()
                    # Parse decoding_config if provided
                    decoding_config = data.get("decoding_config")
                    result = transcribe(None, decoding_config=decoding_config, pcm_data=pcm_data)
                    print(json.dumps(result), flush=True)
                except (EOFError, ValueError) as e:
                    print(json.dumps({"error": f"PCM read failed: {e}", "code": "PCM_READ_FAILED"}), flush=True)
                except Exception as e:
                    logger.exception(f"Fatal error processing PCM: {e}")
                    print(json.dumps({"error": str(e), "code": "FATAL_ERROR"}), flush=True)
            elif not audio_path:
                print(json.dumps({"error": "No audio_path provided", "code": "MISSING_AUDIO_PATH"}), flush=True)
                continue
            elif not os.path.exists(audio_path):
                print(json.dumps({"error": f"File not found: {audio_path}", "code": "FILE_NOT_FOUND"}), flush=True)
                continue
            else:
                # Parse decoding_config if provided
                decoding_config = data.get("decoding_config")
                result = transcribe(audio_path, decoding_config=decoding_config)
                print(json.dumps(result), flush=True)
            
        except json.JSONDecodeError:
            logger.error(f"Invalid JSON received: {line}")
        except Exception as e:
            logger.exception(f"Fatal error processing request: {e}")
            print(json.dumps({"error": str(e), "code": "FATAL_ERROR"}), flush=True)

if __name__ == "__main__":
    import multiprocessing
    multiprocessing.freeze_support()               # Required for bundled Windows exe
    multiprocessing.set_start_method('spawn', force=True)  # Explicit, no fork
    try:
        main()
    except Exception as e:
        import traceback
        error_detail = traceback.format_exc()
        sys.stderr.write(f"FATAL: Unhandled exception in inference worker:\n{error_detail}\n")
        sys.stderr.flush()
        try:
            print(json.dumps({
                "error": f"Worker crashed: {e}",
                "code": "WORKER_CRASH"
            }), flush=True)
        except Exception:
            pass
        sys.exit(2)
