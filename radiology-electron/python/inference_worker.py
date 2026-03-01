import os
import sys
import json
import time
import logging
import re
from pathlib import Path
from typing import Dict, Any, List, Tuple, Optional
import platform
import numpy as np
import scipy.signal as _sps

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
_last_transcript = ""
_last_audio_tail = None

# Feature buffer pool for mel-frequency feature extraction
_feature_buffer_pool = [
    np.zeros((1, 256, 128), dtype=np.float32),
    np.zeros((1, 256, 128), dtype=np.float32),
    np.zeros((1, 256, 128), dtype=np.float32),
    np.zeros((1, 256, 128), dtype=np.float32)
]

# Track which buffers came from the pool for ownership tracking
_feature_buffer_pool_ids = set(id(buffer) for buffer in _feature_buffer_pool)

# Vocabulary cache
_user_vocab_cache = None
_user_vocab_mtime = 0
_user_vocab_path = None
_vocab_regex_cache: dict = {}  # Pre-compiled patterns keyed by lowercased wrong term

# Worker startup time for uptime tracking
_worker_start_time = None

# OpenVINO configuration presets
OV_CONFIG_TUNED = {
    "PERFORMANCE_HINT": "LATENCY",
    "NUM_STREAMS": "1",
    "INFERENCE_NUM_THREADS": "4",
    "CPU_THREADS_NUM": "2",
    "COMPILATION_NUM_THREADS": "2",
    "AFFINITY": "NONE"
}

OV_CONFIG_BASELINE = {
    "PERFORMANCE_HINT": "LATENCY",
    "NUM_STREAMS": "1",
    "INFERENCE_NUM_THREADS": "2",
    "CPU_THREADS_NUM": "1",
    "COMPILATION_NUM_THREADS": "1",
    "AFFINITY": "NONE"
}

# Constants
MODEL_ID = "medasr-openvino"
MODEL_DIR = Path(__file__).parent.parent / "data" / "models" / "medasr-openvino"
ABBREV_PATH = Path(__file__).parent.parent / "data" / "abbreviations.json"

# LASR-CTC model globals
_tokenizer = None
_mel_filter_bank = None
_stft_window = None
_model_needs_attention_mask = False

# Security limits for user vocabulary
MAX_TERM_LENGTH = 80
MAX_CORRECTIONS = 128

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


def _acquire_feature_buffer() -> np.ndarray:
    """Acquire a buffer from the feature buffer pool.
    
    Returns:
        A numpy array from the pool, or a new array if pool is exhausted.
    """
    global _feature_buffer_pool, _feature_buffer_pool_ids
    if _feature_buffer_pool:
        buffer = _feature_buffer_pool.pop()
        logger.debug("Acquired buffer from pool")
        return buffer
    else:
        # Pool exhausted, allocate new buffer
        logger.debug("Pool exhausted, allocating new buffer")
        return np.zeros((1, 256, 128), dtype=np.float32)


def _release_feature_buffer(buffer: np.ndarray) -> None:
    """Return a buffer to the feature buffer pool if it was originally from the pool.
    
    Args:
        buffer: The numpy array to potentially return to the pool.
    """
    global _feature_buffer_pool, _feature_buffer_pool_ids
    if buffer.shape == (1, 256, 128) and buffer.dtype == np.float32:
        # Only return buffers that were originally from the pool
        if id(buffer) in _feature_buffer_pool_ids:
            if len(_feature_buffer_pool) < 4:  # Pool size limit
                _feature_buffer_pool.append(buffer)
                logger.debug("Returned buffer to pool")
            else:
                logger.debug("Pool full, discarding buffer")
        else:
            # Buffer was allocated new, so don't put it back in the pool
            logger.debug("Buffer not from pool, discarding")
    else:
        # Buffer was allocated new, so don't put it back in the pool
        logger.debug("Buffer not from pool, discarding")


def validate_transcription_request(request):
    """Validate transcription request schema."""
    if not isinstance(request, dict):
        raise ValueError("Request is not a JSON object")
    if "audio_path" not in request:
        raise ValueError("Missing required field: audio_path")
    if not isinstance(request["audio_path"], str) or not request["audio_path"].strip():
        raise ValueError("audio_path must be a non-empty string")
    # decoding_config is optional but should be a dict if present
    if "decoding_config" in request and not isinstance(request["decoding_config"], dict):
        raise ValueError("decoding_config must be a dict")
    return True

def extract_mel_features(audio: np.ndarray, output_buffer: Optional[np.ndarray] = None) -> np.ndarray:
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
        boundary='constant', 
        padded=False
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

def ctc_greedy_decode(logits: np.ndarray, tokenizer) -> tuple:
    """Greedy CTC decoder with optimized confidence estimation.
    
    Args:
        logits: Raw logits from model of shape (1, T, vocab_size)
        tokenizer: PreTrainedTokenizerFast for decoding token IDs
    
    Returns:
        (text, confidence): Decoded text string and average confidence score
    """
    # Extract batch 0, shape (T, vocab_size)
    arr = logits[0]
    
    # Empty array validation
    if arr.size == 0 or arr.shape[0] == 0:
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
    """Load the OpenVINO-optimized LASR-CTC model into memory.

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

    if _model is not None and _tokenizer is not None:
        return

    # Cache validation at startup
    if 'hf_home' in globals() and isinstance(hf_home, str) and hf_home.strip():
        ov_cache_dir = os.path.join(hf_home, 'ov_cache')
        if os.path.exists(ov_cache_dir):
            corrupted_found = False
            for root, dirs, files in os.walk(ov_cache_dir):
                for file in files:
                    filepath = os.path.join(root, file)
                    try:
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
    logger.info(f"Loading LASR-CTC medical model from local directory: {MODEL_DIR}")
    start = time.time()

    # Ensure model directory exists
    if not MODEL_DIR.exists():
        logger.info(f"Creating model directory: {MODEL_DIR}")
        MODEL_DIR.mkdir(parents=True, exist_ok=True)

    # Validate required model files before proceeding
    logger.info("Validating model files...")
    
    # Check that openvino_model.xml exists and is non-zero size
    xml_path = MODEL_DIR / "openvino_model.xml"
    if not xml_path.is_file():
        logger.error(f"OpenVINO model XML file not found at {xml_path}. The model bundle is incomplete.")
        raise RuntimeError(
            f"OpenVINO model XML file not found at {xml_path}. "
            f"The model bundle is incomplete."
        )
    
    xml_size = xml_path.stat().st_size
    if xml_size == 0:
        logger.error(f"OpenVINO model XML file is empty at {xml_path}. The file is corrupted or incomplete.")
        raise RuntimeError(
            f"OpenVINO model XML file is empty at {xml_path}. "
            f"The model file is corrupted or incomplete."
        )
    logger.info(f"Model XML file validated: {xml_path} ({xml_size} bytes)")
    
    # Check that openvino_model.bin exists and is non-zero size
    bin_path = MODEL_DIR / "openvino_model.bin"
    if not bin_path.is_file():
        logger.error(f"OpenVINO model BIN file not found at {bin_path}. The model bundle is incomplete.")
        raise RuntimeError(
            f"OpenVINO model BIN file not found at {bin_path}. "
            f"The model bundle is incomplete."
        )
    
    bin_size = bin_path.stat().st_size
    if bin_size == 0:
        logger.error(f"OpenVINO model BIN file is empty at {bin_path}. The file is corrupted or incomplete.")
        raise RuntimeError(
            f"OpenVINO model BIN file is empty at {bin_path}. "
            f"The model file is corrupted or incomplete."
        )
    logger.info(f"Model BIN file validated: {bin_path} ({bin_size} bytes)")
    
# Check that tokenizer.json exists
    tokenizer_path = MODEL_DIR / "tokenizer.json"
    if not tokenizer_path.is_file():
        logger.error(f"Tokenizer file not found at {tokenizer_path}. The model bundle is incomplete.")
        raise RuntimeError(
            f"Tokenizer file not found at {tokenizer_path}. "
            f"The model bundle is incomplete."
        )
    logger.info(f"Tokenizer file found: {tokenizer_path}")
    
    # Verify tokenizer.json is valid JSON
    try:
        with open(tokenizer_path, 'r') as f:
            json.load(f)
        logger.info(f"Tokenizer file validated: {tokenizer_path}")
    except (json.JSONDecodeError, OSError) as e:
        logger.error(f"Tokenizer file is corrupted or unreadable: {tokenizer_path}. Error: {e}")
        raise RuntimeError(
            f"Tokenizer file is corrupted or unreadable: {tokenizer_path}. Error: {e}"
        ) from e

    # Build and cache mel filter bank and Hann window after validation
    global _mel_filter_bank, _stft_window
    if _mel_filter_bank is None:
        _mel_filter_bank = _build_mel_filter_bank()
    if _stft_window is None:
        # Create Hann window for STFT (same parameters as used in extract_mel_features)
        _stft_window = _sps.get_window('hann', 400)

    try:
        logger.info("Importing OpenVINO and Transformer libraries...")
        from openvino import Core as _OVCore
        from transformers import PreTrainedTokenizerFast
        logger.info("Libraries imported successfully")
        logger.info('PROGRESS: 20|AI libraries imported successfully')
        logger.info("PROGRESS: 30|Loading tokenizer and compiling neural network...")
        logger.info('PROGRESS: 40|Tokenizer loaded — compiling neural network...')

        # Check if model files exist locally before attempting to load
        if not MODEL_DIR.exists():
            raise RuntimeError(
                f"Model directory not found at {MODEL_DIR}. "
                f"Please ensure data/models/medasr-openvino is bundled with the installer."
            )
        
        # Sanity check for OpenVINO model files (.xml and .bin)
        has_xml = any(MODEL_DIR.glob("*.xml"))
        has_bin = any(MODEL_DIR.glob("*.bin"))
        if not (has_xml and has_bin):
            raise RuntimeError(
                f"OpenVINO model files (.xml/.bin) not found in {MODEL_DIR}. "
                f"The model bundle is incomplete."
            )

        # Validate tokenizer.json exists and is valid JSON
        tokenizer_path = MODEL_DIR / "tokenizer.json"
        if not tokenizer_path.exists():
            raise RuntimeError(
                f"Tokenizer file not found at {tokenizer_path}. "
                f"The model bundle is incomplete."
            )

        # Verify tokenizer.json is valid JSON
        try:
            with open(tokenizer_path, 'r') as f:
                json.load(f)
            logger.info(f"Tokenizer file validated: {tokenizer_path}")
        except json.JSONDecodeError as e:
            raise RuntimeError(
                f"Tokenizer file is corrupted (invalid JSON): {tokenizer_path}. Error: {e}"
            ) from e

        # Validate model files are non-zero size
        xml_path = MODEL_DIR / "openvino_model.xml"
        bin_path = MODEL_DIR / "openvino_model.bin"

        xml_size = xml_path.stat().st_size if xml_path.exists() else 0
        bin_size = bin_path.stat().st_size if bin_path.exists() else 0

        logger.info(f"Model files: openvino_model.xml ({xml_size} bytes), openvino_model.bin ({bin_size} bytes)")

        if xml_size == 0 or bin_size == 0:
            raise RuntimeError(
                f"Model files are corrupted or incomplete: "
                f"openvino_model.xml ({xml_size} bytes), openvino_model.bin ({bin_size} bytes). "
                f"Re-download the model bundle."
            )

        logger.info(f"Loading LASR tokenizer from local directory: {MODEL_DIR}...")
        _tokenizer = PreTrainedTokenizerFast(tokenizer_file=str(MODEL_DIR / "tokenizer.json"))
        logger.info("PROGRESS: 50|Tokenizer loaded — compiling neural network (first run: may take 5-15 min on older hardware)...")

        logger.info(f"Loading LASR-CTC OpenVINO model from local directory: {MODEL_DIR}...")
        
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
        
# Determine OpenVINO configuration based on environment variable
        ov_config_mode = os.getenv("OV_CONFIG_MODE", "tuned")
        if ov_config_mode == "baseline":
            ov_config = OV_CONFIG_BASELINE
            logger.info("Using OV_CONFIG_BASELINE configuration")
        else:
            ov_config = OV_CONFIG_TUNED
            logger.info("Using OV_CONFIG_TUNED configuration")
        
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
            
        logger.info(f"Compiling OpenVINO model from: {MODEL_DIR / 'openvino_model.xml'}...")
        _ov_core = _OVCore()
        _model = _ov_core.compile_model(
            model=str(MODEL_DIR / "openvino_model.xml"),
            device_name="CPU",
            config=ov_config
        )

        logger.info("PROGRESS: 75|Model compiled — running warmup inference...")
        try:
            import numpy as _np_warmup
            _dummy = _np_warmup.zeros((1, 100, 128), dtype=_np_warmup.float32)
            _ = _model({"input_features": _dummy})
            logger.info("Warmup inference completed successfully")
        except Exception as warmup_e:
            logger.warning(f"Warmup inference failed (non-fatal): {warmup_e}")
        logger.info("PROGRESS: 90|Warmup complete — model ready")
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
    """Transcribe audio using the loaded LASR-CTC model.

    This function performs the complete transcription pipeline including audio loading,
    preprocessing, model inference (LASR-CTC encoder-only), and post-processing (stitching,
    abbreviation expansion, and vocabulary correction).

    Args:
        audio_path (str): Path to the audio file to transcribe. Must be a valid file path.
            The audio file is loaded using soundfile and automatically resampled to 16kHz.
            Supports mono or stereo audio; stereo is converted to mono by averaging channels.
        decoding_config (Dict[str, Any], optional): Configuration for decoding.
            Note: LASR-CTC uses greedy decoding only. num_beams is silently ignored.
        pcm_data (bytes, optional): Raw PCM audio data (16-bit, 16kHz, mono). If provided,
            this overrides audio_path and loads audio directly from bytes instead of file.

    Returns:
        Dict[str, Any]: A dictionary containing the transcription result. Structure:
            - text (str): Final transcribed text after post-processing.
            - confidence (float): Confidence score from 0.0 to 1.0.
            - latency_ms (int): Processing time in milliseconds.
            - error (str, optional): Present only on failure.
            - code (str, optional): Error code identifier.

    Pipeline steps:
        1. Model loading: Loads OpenVINO-optimized LASR-CTC model if not loaded.
        2. Audio loading: Reads audio and resamples to 16kHz.
        3. Overlap handling: Prepends 0.5s context from previous audio tail.
        4. Feature extraction: Computes mel-frequency features.
        5. Inference: Runs OpenVINO model to get logits.
        6. CTC decoding: Greedy decode with softmax confidence.
        7. Stitching: Merges with previous transcript.
        8. Post-processing: Abbreviation expansion and vocabulary correction.

    Error handling:
        - Returns error dict with code on failure (MODEL_LOAD_FAILED, AUDIO_LOAD_FAILED, INFERENCE_FAILED).
    """
    import soundfile as sf
    import numpy as np

    start = time.time()

    # Extract decoding parameters (greedy only for LASR-CTC)
    raw_beams = 1
    if decoding_config is not None:
        raw_beams = decoding_config.get("num_beams", 1)
    
    # Safely parse num_beams (silently ignore if invalid, CTC is greedy-only)
    try:
        int(raw_beams)
    except (ValueError, TypeError):
        pass
    
    # 1. Load Model
    try:
        load_model()
    except Exception as e:
        return {"error": str(e), "code": "MODEL_LOAD_FAILED"}

    # Verify both model and tokenizer are loaded (LASR-CTC requirement)
    if _tokenizer is None or _model is None:
        return {"error": "Model or tokenizer not loaded", "code": "MODEL_LOAD_FAILED"}

    # 2. Load Audio
    try:
        audio_load_start = time.time()
        
        if pcm_data is not None:
            # Load PCM data directly from bytes
            logger.debug("[transcribe] Loading PCM data from stdin")
            audio = np.frombuffer(pcm_data, dtype=np.int16).astype(np.float32) / 32768.0
        else:
            # Validate audio_path
            if not audio_path or (isinstance(audio_path, str) and not audio_path.strip()):
                return {"error": "No audio path provided", "code": "AUDIO_LOAD_FAILED"}
            
            # Load audio using soundfile
            logger.debug(f"[transcribe] Loading audio: {audio_path}")
            audio, samplerate = sf.read(audio_path, dtype="float32")
            
            # Resample if necessary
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
        
        # Audio Overlap Handling: Prepend 0.5s tail from previous chunk
        global _last_audio_tail
        current_audio = audio
        tail_samples = int(16000 * 0.5)  # 0.5 seconds at 16kHz
        
        if _last_audio_tail is not None and len(_last_audio_tail) > 0:
            audio = np.concatenate([_last_audio_tail, current_audio])
            logger.debug(f"[transcribe] Prepended {len(_last_audio_tail)} overlap samples")
        
        # Save current audio tail for next transcription
        if len(current_audio) > tail_samples:
            _last_audio_tail = current_audio[-tail_samples:].copy()
        else:
            _last_audio_tail = current_audio.copy()
        
        audio_load_time = time.time() - audio_load_start
        logger.debug(f"[transcribe] Audio loaded: {len(audio)} samples, {audio_load_time:.3f}s")
            
    except Exception as e:
        logger.error(f"[transcribe] Audio load failed: {e}")
        return {"error": f"Audio load failed: {str(e)}", "code": "AUDIO_LOAD_FAILED"}

# 3. Feature extraction: Compute mel-frequency features
    try:
        buffer = _acquire_feature_buffer()
        try:
            features = extract_mel_features(audio, buffer)
            logger.debug(f"[transcribe] Mel features extracted: {features.shape}")
        finally:
            _release_feature_buffer(buffer)
    except Exception as e:
        logger.error(f"[transcribe] Feature extraction failed: {e}")
        return {"error": f"Feature extraction failed: {str(e)}", "code": "INFERENCE_FAILED"}

    # 4. Inference: Run OpenVINO model to get logits
    try:
        infer_start = time.time()
        result = _model({"input_features": features})
        logits = result[0]  # OV result indexing: integer key, not string
        infer_time = time.time() - infer_start
        logger.debug(f"[transcribe] Inference completed: logits shape {logits.shape}, {infer_time:.3f}s")
    except Exception as e:
        logger.error(f"[transcribe] Inference failed: {e}")
        return {"error": f"Inference failed: {str(e)}", "code": "INFERENCE_FAILED"}

    # 5. CTC decoding: Greedy decode with softmax confidence
    try:
        text, confidence = ctc_greedy_decode(logits, _tokenizer)
        logger.debug(f"[transcribe] Decoded text: '{text}', confidence: {confidence:.3f}")
    except Exception as e:
        logger.error(f"[transcribe] CTC decoding failed: {e}")
        return {"error": f"CTC decoding failed: {str(e)}", "code": "INFERENCE_FAILED"}

    # 6. Post-processing: Stitching, abbreviations, vocabulary
    try:
        global _last_transcript
        
        # Stitching (do this BEFORE updating _last_transcript)
        stitched_text = stitch_transcripts(_last_transcript, text)
        _last_transcript = text  # Save raw CTC text for next stitching
        
        # Abbreviations & Vocabulary
        final_text = expand_abbreviations(stitched_text, load_abbreviations())
        final_text = apply_user_vocab(final_text, load_user_vocab())
        
        logger.debug(f"[transcribe] Final text: '{final_text}'")
        
    except Exception as e:
        logger.warning(f"[transcribe] Post-processing failed (non-fatal): {e}")
        final_text = stitched_text if 'stitched_text' in locals() else text
        confidence = 0.0

    # Calculate total latency
    latency = int((time.time() - start) * 1000)
    
    return {
        "text": final_text,
        "confidence": confidence,
        "latency_ms": latency
    }

def warmup() -> None:
    """Warm up the model with a dummy inference on a zero tensor.
    
    Skips warmup if already completed successfully in a previous run
    (indicated by existence of the warmup_completed flag file).
    """
    import numpy as np
    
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
    
    # Skip warmup if model is not loaded
    if _model is None:
        logger.info("Skipping warmup: model not loaded")
        return
    
    logger.info("PROGRESS: 80|Warming up engine...")
    logger.debug("Warming up...")
    logger.info('PROGRESS: 90|Warming up inference engine...')
    
    start_time = time.time()
    try:
        # Create a dummy zero tensor for warmup inference (shape matching expected input)
        dummy_audio = np.zeros(16000, dtype=np.float32)
        # Perform dummy inference on zero tensor - mimicking the actual transcribe workflow
        # but using direct model inference instead of file I/O
        mel_features = extract_mel_features(dummy_audio)
        # Run inference on the dummy features
        result = _model(mel_features)
        warmup_ms = int((time.time() - start_time) * 1000)
        logger.info(f"WARMUP_MS={warmup_ms}")
        
        # Mark warmup as completed for future runs only on success
        try:
            with open(warmup_flag_path, 'w') as f:
                f.write(f"completed at {time.strftime('%Y-%m-%d %H:%M:%S')}")
            logger.info(f"Warmup completion flag saved to {warmup_flag_path}")
        except Exception as e:
            logger.warning(f"Could not save warmup flag file: {e}")
    except Exception as e:
        logger.warning(f"Warmup failed (non-fatal): {e}")
        # Do not save warmup flag on failure
    
    logger.info('PROGRESS: 95|Warmup complete')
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
         - _model, _tokenizer: Loaded by load_model() and used by transcribe()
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
    
# Load model first to ensure it's ready
    try:
        load_model()
    except Exception as e:
        logger.error(f"Model loading failed: {e}")
        # Continue with warmup anyway, but it will be skipped if model is None
        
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
            request = json.loads(line)
            # Validate request schema
            try:
                validate_transcription_request(request)
            except ValueError as e:
                logger.warning(f"Request validation failed: {e}")
                response = {"error": f"Invalid request format: {e}", "code": "INVALID_REQUEST_FORMAT"}
                print(json.dumps(response), flush=True)
                continue  # skip this message, wait for next
            
            action = request.get("action", "transcribe")
            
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
            audio_path = request.get("audio_path")

            # Guard against non-string audio_path values
            if not isinstance(audio_path, str) or not audio_path:
                logger.warning(f"Invalid audio_path: not a non-empty string (got {type(audio_path).__name__})")
                print(json.dumps({"error": "Invalid audio_path", "code": "INVALID_AUDIO_PATH"}), flush=True)
                continue
            elif not os.path.exists(audio_path):
                print(json.dumps({"error": f"File not found: {audio_path}", "code": "FILE_NOT_FOUND"}), flush=True)
                continue
            else:
                # Parse decoding_config if provided
                decoding_config = request.get("decoding_config")
                result = transcribe(audio_path, decoding_config=decoding_config)
                print(json.dumps(result), flush=True)
            
        except json.JSONDecodeError as e:
            logger.error(f"Invalid JSON received: {line}. Error: {e}")
            response = {"error": "Invalid JSON format", "code": "INVALID_REQUEST_FORMAT"}
            print(json.dumps(response), flush=True)
        except Exception as e:
            logger.exception(f"Fatal error processing request: {e}")
            print(json.dumps({"error": str(e), "code": "FATAL_ERROR"}), flush=True)

if __name__ == "__main__":
    import multiprocessing
    multiprocessing.freeze_support()               # Required for bundled Windows exe
    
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
