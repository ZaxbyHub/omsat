# Medical Voice Transcription Application - Phase 2 Implementation Guide

**Project:** Radiology Transcriber  
**Phase:** 2 (Core Features)  
**Prerequisite:** Phase 1 complete (see `PHASE1_COMPLETION_REPORT.md`)  
**Primary Runtime:** Intel OpenVINO  
**Target:** Smaller LLM implementation

---

## Overview

Phase 2 transforms the scaffolded Tauri application into a functional medical transcription tool. Work is divided into **seven sequential tasks**. Complete each task fully before proceeding to the next.

**Critical Constraints:**
- All inference runs locally via OpenVINO on Intel hardware
- No network dependencies at runtime
- Plain text output only (PACS compatibility)
- Target latency: less than 2.5 seconds end-to-end

---

## Task Dependency Graph

```
TASK 1 (Model Export) ────────┐
                              │
TASK 2 (Audio Pipeline) ──────┼──► TASK 5 (Python Worker) ──┐
                              │                              │
TASK 3 (Language Model) ──────┘                              ├──► TASK 7 (Integration)
                                                             │
TASK 4 (Vocabulary) ─────────────────────────────────────────┘
                              
TASK 6 (Rust IPC) ───────────────────────────────────────────────► TASK 7 (Integration)

TASK 7 (Integration) ──► Complete
```

---

## TASK 1: Export MedASR to OpenVINO IR

**Goal:** Convert HuggingFace MedASR model to OpenVINO INT8 format.

**Input:** `google/medasr` from HuggingFace Hub  
**Output:** `data/models/medasr-openvino/` directory

### Step 1.1: Create Directory Structure

```bash
mkdir -p data/models/medasr-openvino
mkdir -p scripts
```

### Step 1.2: Create Export Requirements File

**File:** `scripts/requirements-export.txt`

```text
optimum-intel[openvino]>=1.17.0
transformers>=4.40.0
torch>=2.2.0
openvino>=2024.0
```

### Step 1.3: Create Export Script

**File:** `scripts/export_model.py`

```python
#!/usr/bin/env python3
"""
Export MedASR to OpenVINO IR format with INT8 quantization.
Run once during build, not at runtime.

Usage:
    pip install -r scripts/requirements-export.txt
    python scripts/export_model.py
"""

import sys
from pathlib import Path

def main():
    try:
        from optimum.intel import OVModelForCTC
        from transformers import AutoProcessor
    except ImportError as e:
        print(f"ERROR: Missing dependency: {e}", file=sys.stderr)
        print("Install: pip install -r scripts/requirements-export.txt", file=sys.stderr)
        sys.exit(1)

    MODEL_ID = "google/medasr"
    OUTPUT_DIR = Path(__file__).parent.parent / "data" / "models" / "medasr-openvino"
    
    print(f"Exporting {MODEL_ID} to {OUTPUT_DIR}")
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    
    print("Loading model and converting to OpenVINO IR (5-10 minutes)...")
    model = OVModelForCTC.from_pretrained(
        MODEL_ID,
        export=True,
        load_in_8bit=True,
        compile=False,
    )
    
    print("Saving model...")
    model.save_pretrained(OUTPUT_DIR)
    
    print("Saving processor...")
    processor = AutoProcessor.from_pretrained(MODEL_ID)
    processor.save_pretrained(OUTPUT_DIR)
    
    # Verify required files exist
    required = ["openvino_model.xml", "openvino_model.bin", "config.json", "preprocessor_config.json"]
    missing = [f for f in required if not (OUTPUT_DIR / f).exists()]
    if missing:
        print(f"ERROR: Missing files: {missing}", file=sys.stderr)
        sys.exit(1)
    
    size_mb = (OUTPUT_DIR / "openvino_model.bin").stat().st_size / (1024 * 1024)
    print(f"Export complete. Model size: {size_mb:.1f} MB")

if __name__ == "__main__":
    main()
```

### Step 1.4: Run Export

```bash
python -m venv .venv-export
# Windows: .venv-export\Scripts\activate
# Linux/Mac: source .venv-export/bin/activate
pip install -r scripts/requirements-export.txt
python scripts/export_model.py
```

### Validation Criteria

- [ ] `data/models/medasr-openvino/openvino_model.bin` exists (100-150 MB)
- [ ] `data/models/medasr-openvino/openvino_model.xml` exists
- [ ] `data/models/medasr-openvino/preprocessor_config.json` exists
- [ ] `data/models/medasr-openvino/vocab.json` or `tokenizer.json` exists

---

## TASK 2: Audio Pipeline (WAV File Output)

**Goal:** Modify Rust audio capture to write WAV files for inference.

**Files to Modify:**
- `src-tauri/Cargo.toml`
- `src-tauri/src/audio/mod.rs`
- `src-tauri/src/audio/capture.rs`

**New Files:**
- `src-tauri/src/audio/buffer.rs`

### Step 2.1: Add Dependencies

**Modify:** `src-tauri/Cargo.toml`

Add to `[dependencies]`:

```toml
hound = "3.5"
tempfile = "3.10"
```

### Step 2.2: Create Audio Buffer Module

**File:** `src-tauri/src/audio/buffer.rs`

```rust
//! Audio buffer that accumulates samples and writes WAV files.

use hound::{WavSpec, WavWriter};
use std::path::PathBuf;
use tempfile::NamedTempFile;

const SAMPLE_RATE: u32 = 16000;
const CHUNK_SAMPLES: usize = 16000 * 20; // 20 seconds
const OVERLAP_SAMPLES: usize = 16000 * 2; // 2 seconds overlap

pub struct AudioBuffer {
    samples: Vec<f32>,
    overlap_buffer: Vec<f32>,
}

impl AudioBuffer {
    pub fn new() -> Self {
        Self {
            samples: Vec::with_capacity(CHUNK_SAMPLES),
            overlap_buffer: Vec::new(),
        }
    }

    /// Add samples to buffer. Returns WAV file path if chunk is ready.
    pub fn push_samples(&mut self, new_samples: &[f32]) -> Option<PathBuf> {
        self.samples.extend_from_slice(new_samples);

        if self.samples.len() >= CHUNK_SAMPLES {
            Some(self.flush_chunk())
        } else {
            None
        }
    }

    /// Force flush current buffer to WAV file (for end of recording).
    pub fn flush(&mut self) -> Option<PathBuf> {
        if self.samples.is_empty() {
            return None;
        }
        Some(self.flush_chunk())
    }

    fn flush_chunk(&mut self) -> PathBuf {
        // Prepend overlap from previous chunk
        let mut full_samples = std::mem::take(&mut self.overlap_buffer);
        full_samples.append(&mut self.samples);

        // Save overlap for next chunk
        if full_samples.len() > OVERLAP_SAMPLES {
            let overlap_start = full_samples.len() - OVERLAP_SAMPLES;
            self.overlap_buffer = full_samples[overlap_start..].to_vec();
        }

        // Write WAV file
        self.write_wav(&full_samples)
    }

    fn write_wav(&self, samples: &[f32]) -> PathBuf {
        let temp_file = NamedTempFile::new().expect("Failed to create temp file");
        let path = temp_file.path().with_extension("wav");
        
        let spec = WavSpec {
            channels: 1,
            sample_rate: SAMPLE_RATE,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };

        let mut writer = WavWriter::create(&path, spec).expect("Failed to create WAV writer");
        
        for &sample in samples {
            let sample_i16 = (sample * 32767.0).clamp(-32768.0, 32767.0) as i16;
            writer.write_sample(sample_i16).expect("Failed to write sample");
        }
        
        writer.finalize().expect("Failed to finalize WAV");
        
        // Keep temp file from being deleted
        let _ = temp_file.into_temp_path();
        
        path
    }

    pub fn clear(&mut self) {
        self.samples.clear();
        self.overlap_buffer.clear();
    }

    pub fn sample_count(&self) -> usize {
        self.samples.len()
    }
}

impl Default for AudioBuffer {
    fn default() -> Self {
        Self::new()
    }
}
```

### Step 2.3: Update Audio Module Exports

**Modify:** `src-tauri/src/audio/mod.rs`

Add at top of file:

```rust
pub mod buffer;
pub use buffer::AudioBuffer;
```

### Step 2.4: Integrate Buffer into AudioCapture

**Modify:** `src-tauri/src/audio/capture.rs`

Add imports and update struct:

```rust
use super::buffer::AudioBuffer;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::path::PathBuf;

pub struct AudioCapture {
    // ... existing fields ...
    buffer: Arc<Mutex<AudioBuffer>>,
    wav_sender: Option<Sender<PathBuf>>,
}
```

Add methods:

```rust
impl AudioCapture {
    pub fn new() -> Result<Self, String> {
        // ... existing initialization ...
        
        Ok(Self {
            // ... existing fields ...
            buffer: Arc::new(Mutex::new(AudioBuffer::new())),
            wav_sender: None,
        })
    }
    
    /// Create channel for receiving completed WAV file paths.
    pub fn create_wav_channel(&mut self) -> Receiver<PathBuf> {
        let (tx, rx) = channel();
        self.wav_sender = Some(tx);
        rx
    }
    
    /// Get reference to audio buffer.
    pub fn buffer(&self) -> &Arc<Mutex<AudioBuffer>> {
        &self.buffer
    }
}
```

In the audio callback, push samples to buffer:

```rust
// Inside the audio stream callback function:
let buffer = self.buffer.clone();
let sender = self.wav_sender.clone();

// Convert samples to f32 and push to buffer
let samples_f32: Vec<f32> = data.iter()
    .map(|s| cpal::Sample::to_float_sample(*s))
    .collect();

if let Ok(mut buf) = buffer.lock() {
    if let Some(wav_path) = buf.push_samples(&samples_f32) {
        if let Some(ref tx) = sender {
            let _ = tx.send(wav_path);
        }
    }
}
```

### Validation Criteria

- [ ] `cargo build` succeeds with new dependencies
- [ ] `AudioBuffer::push_samples` returns `Some(path)` after 20 seconds
- [ ] WAV files are valid 16kHz mono 16-bit PCM
- [ ] 2-second overlap preserved between chunks

---

## TASK 3: Language Model Setup (KenLM)

**Goal:** Create 6-gram language model for beam search decoding.

**Output:** `data/vocabulary/radiology-6gram.bin`

**Note:** This task is optional. If KenLM is unavailable, the Python worker will use greedy decoding instead of beam search with a language model.

### Step 3.1: Create Training Data Script

**File:** `scripts/prepare_lm_data.py`

```python
#!/usr/bin/env python3
"""Prepare training data for radiology language model."""

import random
from pathlib import Path

TEMPLATES = [
    "no acute cardiopulmonary abnormality",
    "heart size is normal",
    "lungs are clear bilaterally",
    "no pleural effusion",
    "no pneumothorax",
    "the mediastinal contours are normal",
    "no focal consolidation",
    "stable appearance of the chest",
    "no interval change",
    "findings are consistent with",
    "there is no evidence of",
    "mild degenerative changes",
    "unremarkable examination",
    "within normal limits",
]

ANATOMY = ["liver", "spleen", "kidneys", "pancreas", "aorta", "heart", "lungs"]
FINDINGS = ["normal", "unremarkable", "stable", "unchanged", "nodule", "mass"]

def generate_sentence():
    template = random.choice(TEMPLATES)
    if random.random() < 0.3:
        template = f"the {random.choice(ANATOMY)} is {random.choice(FINDINGS[:4])}"
    return template

def main():
    output_dir = Path(__file__).parent.parent / "data" / "vocabulary"
    output_dir.mkdir(parents=True, exist_ok=True)
    output_file = output_dir / "training_corpus.txt"

    with open(output_file, "w") as f:
        for _ in range(100000):
            f.write(generate_sentence() + "\n")
    
    print(f"Generated corpus: {output_file}")
    print("Build with: lmplz -o 6 < training_corpus.txt > radiology.arpa")

if __name__ == "__main__":
    main()
```

### Step 3.2: Build Language Model (if KenLM available)

```bash
python scripts/prepare_lm_data.py
cd data/vocabulary
lmplz -o 6 < training_corpus.txt > radiology.arpa
build_binary radiology.arpa radiology-6gram.bin
rm radiology.arpa training_corpus.txt
```

### Validation Criteria

- [ ] `data/vocabulary/radiology-6gram.bin` exists OR task marked as skipped

---

## TASK 4: Vocabulary Database

**Goal:** Create radiology abbreviation expansion dictionary.

**Output:** 
- `data/vocabulary/abbreviations.json`
- `data/vocabulary/radlex-core.json`

### Step 4.1: Create Abbreviations Dictionary

**File:** `data/vocabulary/abbreviations.json`

```json
{
  "version": "1.0",
  "abbreviations": {
    "AP": "anteroposterior",
    "PA": "posteroanterior",
    "CT": "computed tomography",
    "MRI": "magnetic resonance imaging",
    "MR": "magnetic resonance",
    "PET": "positron emission tomography",
    "US": "ultrasound",
    "XR": "X-ray",
    "CXR": "chest X-ray",
    "w/o": "without",
    "w/": "with",
    "c/w": "consistent with",
    "s/p": "status post",
    "r/o": "rule out",
    "h/o": "history of",
    "f/u": "follow up",
    "pt": "patient",
    "dx": "diagnosis",
    "hx": "history",
    "fx": "fracture",
    "nl": "normal",
    "wnl": "within normal limits",
    "bilat": "bilateral",
    "rt": "right",
    "lt": "left",
    "ant": "anterior",
    "post": "posterior",
    "sup": "superior",
    "inf": "inferior",
    "lat": "lateral",
    "med": "medial",
    "prox": "proximal",
    "dist": "distal",
    "mm": "millimeters",
    "cm": "centimeters",
    "hu": "Hounsfield units"
  }
}
```

### Step 4.2: Create RadLex Core Terms

**File:** `data/vocabulary/radlex-core.json`

```json
{
  "version": "1.0",
  "anatomy": [
    "aorta", "ascending aorta", "descending aorta", "aortic arch",
    "pulmonary artery", "pulmonary vein", "vena cava",
    "liver", "spleen", "pancreas", "gallbladder", "kidney",
    "lung", "trachea", "bronchus", "pleura", "mediastinum",
    "cervical spine", "thoracic spine", "lumbar spine",
    "C1", "C2", "C3", "C4", "C5", "C6", "C7",
    "T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12",
    "L1", "L2", "L3", "L4", "L5", "S1"
  ],
  "pathology": [
    "nodule", "mass", "lesion", "tumor", "cyst", "abscess",
    "effusion", "consolidation", "atelectasis", "pneumothorax",
    "edema", "emphysema", "fibrosis", "calcification",
    "stenosis", "occlusion", "thrombosis", "aneurysm",
    "fracture", "dislocation", "degenerative"
  ],
  "descriptors": [
    "normal", "unremarkable", "stable", "unchanged",
    "new", "resolved", "improved", "worsened",
    "mild", "moderate", "severe",
    "focal", "diffuse", "bilateral", "unilateral"
  ],
  "contrast_agents": [
    "Omnipaque", "Isovue", "Visipaque",
    "gadolinium", "Magnevist", "MultiHance",
    "barium", "Gastrografin"
  ]
}
```

### Validation Criteria

- [ ] `data/vocabulary/abbreviations.json` is valid JSON
- [ ] `data/vocabulary/radlex-core.json` is valid JSON

---

## TASK 5: Python Inference Worker

**Goal:** Implement full MedASR inference with OpenVINO.

### Step 5.1: Create Requirements File

**File:** `python/requirements.txt`

```text
optimum-intel[openvino]>=1.17.0
transformers>=4.40.0
openvino>=2024.0
librosa>=0.10.0
numpy>=1.24.0
soundfile>=0.12.0
pyctcdecode>=0.5.0
```

### Step 5.2: Implement Inference Worker

**File:** `python/inference_worker.py`

```python
#!/usr/bin/env python3
"""
MedASR inference worker for Radiology Transcriber.

Protocol:
  Input (stdin):  {"audio_path": "/path/to/audio.wav"}
  Output (stdout): {"text": "...", "confidence": 0.95, "latency_ms": 1234}
  Errors (stderr): Logged with timestamp
"""

import json
import logging
import sys
import time
from pathlib import Path

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    stream=sys.stderr,
)
logger = logging.getLogger(__name__)

_model = None
_processor = None
_decoder = None

SCRIPT_DIR = Path(__file__).parent
MODEL_DIR = SCRIPT_DIR.parent / "data" / "models" / "medasr-openvino"
VOCAB_DIR = SCRIPT_DIR.parent / "data" / "vocabulary"
LM_PATH = VOCAB_DIR / "radiology-6gram.bin"
ABBREV_PATH = VOCAB_DIR / "abbreviations.json"


def load_model():
    global _model, _processor
    if _model is not None:
        return
    
    logger.info(f"Loading model from {MODEL_DIR}")
    start = time.time()
    
    from optimum.intel import OVModelForCTC
    from transformers import AutoProcessor
    
    if not MODEL_DIR.exists():
        raise FileNotFoundError(f"Model not found: {MODEL_DIR}")
    
    _model = OVModelForCTC.from_pretrained(
        str(MODEL_DIR),
        device="AUTO",
        ov_config={"PERFORMANCE_HINT": "LATENCY", "NUM_STREAMS": "1"},
    )
    _processor = AutoProcessor.from_pretrained(str(MODEL_DIR))
    logger.info(f"Model loaded in {time.time() - start:.2f}s")


def load_decoder():
    global _decoder, _processor
    if _decoder is not None:
        return
    if _processor is None:
        load_model()
    
    try:
        from pyctcdecode import build_ctcdecoder
    except ImportError:
        logger.warning("pyctcdecode unavailable, using greedy decoding")
        return
    
    vocab = _processor.tokenizer.get_vocab()
    kenlm_path = str(LM_PATH) if LM_PATH.exists() else None
    
    try:
        _decoder = build_ctcdecoder(
            labels=list(vocab.keys()),
            kenlm_model_path=kenlm_path,
            alpha=0.5,
            beta=1.0,
        )
    except Exception as e:
        logger.warning(f"CTC decoder failed: {e}")


def load_abbreviations():
    if not ABBREV_PATH.exists():
        return {}
    try:
        with open(ABBREV_PATH) as f:
            return json.load(f).get("abbreviations", {})
    except:
        return {}


def expand_abbreviations(text, abbrevs):
    if not abbrevs:
        return text
    words = text.split()
    result = []
    for word in words:
        lower = word.lower().rstrip(".,;:")
        punct = word[len(lower):]
        result.append(abbrevs.get(lower, word.rstrip(".,;:")) + punct)
    return " ".join(result)


def transcribe(audio_path):
    import librosa
    
    start = time.time()
    load_model()
    load_decoder()
    
    audio, _ = librosa.load(audio_path, sr=16000, mono=True)
    inputs = _processor(audio, sampling_rate=16000, return_tensors="pt")
    
    outputs = _model(**inputs)
    logits = outputs.logits
    
    if _decoder:
        text = _decoder.decode(logits[0].cpu().numpy())
    else:
        ids = logits.argmax(dim=-1)
        text = _processor.batch_decode(ids, skip_special_tokens=True)[0]
    
    text = expand_abbreviations(text.strip(), load_abbreviations())
    
    probs = logits.softmax(dim=-1).max(dim=-1).values
    confidence = float(probs.mean())
    
    return {
        "text": text,
        "confidence": round(confidence, 3),
        "latency_ms": int((time.time() - start) * 1000),
    }


def warmup():
    import numpy as np
    import tempfile
    import soundfile as sf
    
    logger.info("Warming up...")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as f:
        sf.write(f.name, np.zeros(16000, dtype=np.float32), 16000)
        try:
            transcribe(f.name)
        except:
            pass
    logger.info("Warmup complete")


def main():
    logger.info("Starting inference worker...")
    
    try:
        load_model()
        warmup()
    except Exception as e:
        logger.error(f"Init failed: {e}")
    
    logger.info("Ready")
    
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        
        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            print(json.dumps({"error": f"Invalid JSON: {e}"}), flush=True)
            continue
        
        audio_path = req.get("audio_path")
        if not audio_path:
            print(json.dumps({"error": "Missing audio_path"}), flush=True)
            continue
        
        try:
            result = transcribe(audio_path)
            print(json.dumps(result), flush=True)
        except Exception as e:
            logger.exception(f"Transcription failed: {e}")
            print(json.dumps({"error": str(e)}), flush=True)


if __name__ == "__main__":
    main()
```

### Validation Criteria

- [ ] Worker starts without import errors
- [ ] Outputs valid JSON to stdout
- [ ] Logs to stderr
- [ ] Returns transcription in less than 5 seconds for 20-second audio

---

## TASK 6: Rust IPC and Worker Management

**Goal:** Implement subprocess management for Python inference worker.

### Step 6.1: Update Worker Module

**File:** `src-tauri/src/inference/worker.rs`

```rust
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

#[derive(Debug, Serialize)]
struct InferenceRequest {
    audio_path: String,
}

#[derive(Debug, Deserialize, Clone)]
pub struct InferenceResult {
    pub text: Option<String>,
    pub confidence: Option<f32>,
    pub latency_ms: Option<u32>,
    pub error: Option<String>,
}

pub struct InferenceWorker {
    child: Option<Child>,
    python_path: PathBuf,
    script_path: PathBuf,
}

impl InferenceWorker {
    pub fn new() -> Result<Self, String> {
        let exe_dir = std::env::current_exe()
            .map_err(|e| e.to_string())?
            .parent().ok_or("No parent")?
            .to_path_buf();

        let python_path = if cfg!(windows) {
            let bundled = exe_dir.join("python/python.exe");
            if bundled.exists() { bundled } else { PathBuf::from("python") }
        } else {
            let bundled = exe_dir.join("python/bin/python3");
            if bundled.exists() { bundled } else { PathBuf::from("python3") }
        };

        Ok(Self {
            child: None,
            python_path,
            script_path: exe_dir.join("python/inference_worker.py"),
        })
    }

    pub fn start(&mut self) -> Result<(), String> {
        if self.child.is_some() { return Ok(()); }

        let child = Command::new(&self.python_path)
            .arg(&self.script_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| e.to_string())?;

        self.child = Some(child);
        std::thread::sleep(Duration::from_millis(500));
        Ok(())
    }

    pub fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn transcribe(&mut self, audio_path: &str) -> Result<InferenceResult, String> {
        if self.child.is_none() { self.start()?; }

        let child = self.child.as_mut().ok_or("No worker")?;

        let req = serde_json::to_string(&InferenceRequest {
            audio_path: audio_path.to_string(),
        }).map_err(|e| e.to_string())?;

        let stdin = child.stdin.as_mut().ok_or("No stdin")?;
        writeln!(stdin, "{}", req).map_err(|e| e.to_string())?;
        stdin.flush().map_err(|e| e.to_string())?;

        let stdout = child.stdout.as_mut().ok_or("No stdout")?;
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).map_err(|e| e.to_string())?;

        serde_json::from_str(&line).map_err(|e| e.to_string())
    }

    pub fn is_running(&mut self) -> bool {
        self.child.as_mut().map_or(false, |c| c.try_wait().ok().flatten().is_none())
    }
}

impl Drop for InferenceWorker {
    fn drop(&mut self) { self.stop(); }
}

impl Default for InferenceWorker {
    fn default() -> Self { Self::new().unwrap() }
}
```

### Step 6.2: Update Inference Manager

**File:** `src-tauri/src/inference/manager.rs`

```rust
use super::worker::{InferenceResult, InferenceWorker};
use serde::Serialize;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize)]
pub struct BackendInfo {
    pub runtime: String,
    pub device: String,
    pub model: String,
    pub ready: bool,
}

pub struct InferenceManager {
    worker: Mutex<InferenceWorker>,
}

impl InferenceManager {
    pub fn new() -> Self {
        Self { worker: Mutex::new(InferenceWorker::default()) }
    }

    pub fn start_worker(&self) -> Result<(), String> {
        self.worker.lock().map_err(|e| e.to_string())?.start()
    }

    pub fn stop_worker(&self) {
        if let Ok(mut w) = self.worker.lock() { w.stop(); }
    }

    pub fn transcribe(&self, path: &str) -> Result<InferenceResult, String> {
        self.worker.lock().map_err(|e| e.to_string())?.transcribe(path)
    }

    pub fn get_backend_info(&self) -> BackendInfo {
        let ready = self.worker.lock().map(|mut w| w.is_running()).unwrap_or(false);
        BackendInfo {
            runtime: "OpenVINO".into(),
            device: "AUTO".into(),
            model: "MedASR (105M, INT8)".into(),
            ready,
        }
    }
}

impl Default for InferenceManager {
    fn default() -> Self { Self::new() }
}
```

### Step 6.3: Add Commands

**Modify:** `src-tauri/src/commands.rs`

Add:

```rust
#[tauri::command]
pub fn transcribe_audio(
    audio_path: String,
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, String> {
    let mgr = state.inference_manager.lock().map_err(|e| e.to_string())?;
    let result = mgr.transcribe(&audio_path)?;
    
    if let Some(err) = result.error { return Err(err); }
    
    Ok(serde_json::json!({
        "text": result.text.unwrap_or_default(),
        "confidence": result.confidence.unwrap_or(0.0),
        "latency_ms": result.latency_ms.unwrap_or(0),
    }))
}

#[tauri::command]
pub fn start_inference_worker(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    state.inference_manager.lock().map_err(|e| e.to_string())?.start_worker()
}

#[tauri::command]
pub fn stop_inference_worker(state: State<'_, Arc<AppState>>) {
    if let Ok(mgr) = state.inference_manager.lock() { mgr.stop_worker(); }
}
```

### Step 6.4: Register Commands in main.rs

Add to `invoke_handler`:

```rust
commands::transcribe_audio,
commands::start_inference_worker,
commands::stop_inference_worker,
```

### Validation Criteria

- [ ] `cargo build` succeeds
- [ ] Worker spawns Python process
- [ ] Transcription returns JSON
- [ ] Stop terminates cleanly

---

## TASK 7: End-to-End Integration

**Goal:** Connect audio → WAV → inference → UI.

### Step 7.1: Update start_recording Command

```rust
#[tauri::command]
pub fn start_recording(
    device_id: Option<String>,
    state: State<'_, Arc<AppState>>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    state.inference_manager.lock().map_err(|e| e.to_string())?.start_worker()?;
    
    let mut guard = state.audio_capture.lock().map_err(|e| e.to_string())?;
    
    if guard.is_none() {
        *guard = Some(AudioCapture::new()?);
    }
    
    if let Some(ref mut capture) = *guard {
        let rx = capture.create_wav_channel();
        let state_clone = state.inner().clone();
        let app_clone = app.clone();
        
        std::thread::spawn(move || {
            for path in rx {
                let path_str = path.to_string_lossy().to_string();
                if let Ok(mgr) = state_clone.inference_manager.lock() {
                    if let Ok(r) = mgr.transcribe(&path_str) {
                        if let Some(text) = r.text {
                            let _ = app_clone.emit("transcription-chunk", 
                                serde_json::json!({"text": text}));
                        }
                    }
                }
                let _ = std::fs::remove_file(path);
            }
        });
        
        capture.start(device_id)?;
    }
    Ok(())
}
```

### Step 7.2: Update Frontend Store

**File:** `src/stores/appStore.ts`

```typescript
import { create } from 'zustand';

interface AppState {
  isRecording: boolean;
  fullTranscript: string;
  setRecording: (r: boolean) => void;
  appendTranscript: (text: string) => void;
  clearTranscript: () => void;
}

export const useAppStore = create<AppState>((set) => ({
  isRecording: false,
  fullTranscript: '',
  setRecording: (r) => set({ isRecording: r }),
  appendTranscript: (text) => set((s) => ({
    fullTranscript: s.fullTranscript + (s.fullTranscript ? ' ' : '') + text
  })),
  clearTranscript: () => set({ fullTranscript: '' }),
}));
```

### Step 7.3: Update useTranscription Hook

**File:** `src/hooks/useTranscription.ts`

```typescript
import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useAppStore } from '../stores/appStore';

export function useTranscription() {
  const { isRecording, setRecording, appendTranscript, clearTranscript, fullTranscript } = useAppStore();

  useEffect(() => {
    const unlisten = listen<{text: string}>('transcription-chunk', (e) => {
      appendTranscript(e.payload.text);
    });
    return () => { unlisten.then(fn => fn()); };
  }, [appendTranscript]);

  const startRecording = async (deviceId?: string) => {
    clearTranscript();
    await invoke('start_recording', { deviceId });
    setRecording(true);
  };

  const stopRecording = async () => {
    const text = await invoke<string>('stop_recording');
    setRecording(false);
    if (text) appendTranscript(text);
  };

  const copyToClipboard = () => invoke('copy_to_clipboard', { text: fullTranscript });

  return { isRecording, fullTranscript, startRecording, stopRecording, copyToClipboard, clearTranscript };
}
```

### Validation Criteria

- [ ] Application starts without errors
- [ ] Record button starts capture
- [ ] Text appears within 3 seconds of speech
- [ ] Stop finalizes transcript
- [ ] Copy and Clear buttons work

---

## Testing Checklist

- [ ] AudioBuffer chunks correctly at 20 seconds
- [ ] WAV files are valid format
- [ ] Full pipeline works end-to-end
- [ ] Model loads in less than 3 seconds
- [ ] Latency under 2.5 seconds
- [ ] Memory under 300 MB

---

## Troubleshooting

**Model fails to load:** Check `data/models/medasr-openvino/` exists with 100-150 MB bin file.

**No output:** Test worker standalone with `echo '{"audio_path":"test.wav"}' | python python/inference_worker.py`

**High latency:** Check CPU usage, verify OpenVINO AUTO device selection in logs.

---

## Summary

Complete these seven tasks in order:

1. **Model Export** - MedASR to OpenVINO IR
2. **Audio Pipeline** - WAV output from Rust
3. **Language Model** - KenLM 6-gram (optional)
4. **Vocabulary** - Abbreviations database
5. **Python Worker** - Full inference implementation
6. **Rust IPC** - Subprocess management
7. **Integration** - Connect all components

Each task has validation criteria. Complete all before proceeding to next task.

---

**End of Phase 2 Implementation Guide**
