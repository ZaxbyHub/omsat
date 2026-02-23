import sys
import json
import time
import logging
import re
from pathlib import Path
from typing import Dict, Any, List, Tuple, Optional
import os

# Enforce offline mode - prevent any model downloads at runtime
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_OFFLINE"] = "1"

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
    # Use a more secure method for temp directory creation
    temp_base = os.path.join(tempfile.gettempdir(), 'radiology-electron')
    hf_home = os.path.join(temp_base, 'hf_cache')
    try:
        os.makedirs(temp_base, mode=0o700, exist_ok=True)
        os.makedirs(hf_home, mode=0o700, exist_ok=True)
        os.environ["HF_HOME"] = hf_home
    except Exception:
        hf_home = "" # Disable cache if all else fails

# Configure logging
log_level = os.getenv("LOG_LEVEL", "INFO").upper()
log_handlers = [logging.StreamHandler(sys.stderr)]

log_file = os.path.join(app_data_dir, 'worker.log')
try:
    os.makedirs(app_data_dir, exist_ok=True)
    log_handlers.append(logging.FileHandler(log_file, mode='a'))
except Exception as e:
    # Explicitly log warning to stderr if file logging fails
    logging.getLogger("inference_worker").warning(f"Failed to create log file at {log_file}: {e}. File logging will be disabled.")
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

# Worker startup time for uptime tracking
_worker_start_time = None

# Constants
MODEL_ID = "Johnyquest7/whisper-small-finetuned-medical3"
MODEL_DIR = Path(__file__).parent.parent / "data" / "models" / "whisper-small-medical3-ov"
ABBREV_PATH = Path(__file__).parent.parent / "data" / "abbreviations.json"

# Security limits for user vocabulary
MAX_TERM_LENGTH = 80
MAX_CORRECTIONS = 128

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

    logger.info("=" * 60)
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
        logger.info("PROGRESS: 30|Loading speech recognition model...")

        # Check if model files exist locally before attempting to load
        model_files = list(MODEL_DIR.glob("*.xml"))
        if not model_files:
            raise RuntimeError(f"Model directory {MODEL_DIR} does not contain OpenVINO model files (.xml)")
        
        logger.info("PROGRESS: 50|Loading neural network...")

        logger.info(f"Loading medical OpenVINO model from local directory: {MODEL_DIR}...")
        # local_files_only=True ensures we never download at runtime
        # export=False ensures we use pre-exported OpenVINO files
        
        # Set OpenVINO cache dir to user-writable location
        ov_config = {"PERFORMANCE_HINT": "LATENCY", "NUM_STREAMS": "1"}
        
        if 'hf_home' in globals() and isinstance(hf_home, str) and hf_home.strip():
            ov_cache_dir = os.path.join(hf_home, 'ov_cache')
            try:
                os.makedirs(ov_cache_dir, exist_ok=True)
                # Validate that the directory is writable before setting CACHE_DIR
                import tempfile
                with tempfile.TemporaryFile(dir=ov_cache_dir): pass
                ov_config["CACHE_DIR"] = ov_cache_dir
            except Exception as e:
                logger.warning(f"OpenVINO will run without a cache: {e}")
        
        _model = OVModelForSpeechSeq2Seq.from_pretrained(
            str(MODEL_DIR),
            local_files_only=True,
            export=False,
            device="CPU",
            ov_config=ov_config
        )
        
        logger.info("Model loaded successfully")
        _processor = AutoProcessor.from_pretrained(
            str(MODEL_DIR),
            local_files_only=True
        )
        
        logger.info("Processor loaded successfully")
        logger.info("PROGRESS: 100|Initialization complete")
        logger.info(f"Model initialization completed in {time.time() - start:.2f} seconds")
        
    except Exception as e:
        logger.error(f"Failed to load model: {e}")
        raise RuntimeError(f"Failed to load model: {e}")