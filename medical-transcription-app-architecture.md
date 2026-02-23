# Medical Voice Transcription Application - Architecture Plan

## Executive Summary

Windows desktop application enabling live voice transcription optimized for radiology dictation. Runs entirely offline using Google's MedASR model (105M parameters, 4.6% WER on radiology). CPU inference is the primary deployment target; GPU acceleration is an optional installer component. Designed for 10-20 users in clinical radiology environments.

---

## 1. Technology Stack

### 1.1 Application Framework: Tauri 2.x

**Rationale:**
- Installer size: ~3-10 MB (vs Electron's 100+ MB)
- Memory footprint: ~30-50 MB idle (vs Electron's 200-300 MB)
- Startup time: <500ms
- Uses Windows WebView2 (Edge-based, pre-installed on Windows 10/11)
- Rust backend provides memory safety and direct access to native APIs for audio capture
- MIT licensed for commercial use

**Architecture:**
```
┌─────────────────────────────────────────────────────┐
│                    Tauri Frontend                    │
│              (React + TypeScript + Vite)            │
│  ┌─────────────┐  ┌──────────────┐  ┌───────────┐  │
│  │ Transcription│  │   Training   │  │  Settings │  │
│  │    View      │  │     Mode     │  │   Panel   │  │
│  └─────────────┘  └──────────────┘  └───────────┘  │
└────────────────────────┬────────────────────────────┘
                         │ IPC (JSON-RPC)
┌────────────────────────┴────────────────────────────┐
│                    Tauri Backend                     │
│                      (Rust)                          │
│  ┌─────────────┐  ┌──────────────┐  ┌───────────┐  │
│  │   Audio     │  │   Inference  │  │ Clipboard │  │
│  │   Capture   │  │   Manager    │  │  Manager  │  │
│  └─────────────┘  └──────────────┘  └───────────┘  │
└────────────────────────┬────────────────────────────┘
                         │ FFI / Python subprocess
┌────────────────────────┴────────────────────────────┐
│              Inference Engine Layer                  │
│  ┌─────────────────────────────────────────────────┐│
│  │     ONNX Runtime + HuggingFace Transformers     ││
│  │         MedASR (Conformer, 105M params)         ││
│  │  ┌────────────────────┐  ┌──────────────────┐  ││
│  │  │   CPU (default)    │  │  CUDA (optional) │  ││
│  │  │  ONNX CPUProvider  │  │  CUDAProvider    │  ││
│  │  │    8+ threads      │  │  installer addon │  ││
│  │  └────────────────────┘  └──────────────────┘  ││
│  └─────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────┘
```

### 1.2 Speech-to-Text Engine: MedASR (Google Health AI)

**Rationale:**
- Purpose-built for medical dictation by Google Health AI (Dec 2024 release)
- 105M parameter Conformer architecture (lightweight vs Whisper large-v3's 1.55B)
- 4.6% WER on radiology dictation (vs Whisper v3 Large's 25.3% - **5x better**)
- Trained on 5,000+ hours de-identified physician dictations including radiology
- Accepts 16kHz mono audio, outputs text only
- Open weights, permissive Health AI Developer Foundations license
- Available on HuggingFace: `google/medasr`

**Performance Comparison (Radiology Dictation):**

| Model | Parameters | RAD-DICT WER | Notes |
|-------|------------|--------------|-------|
| **MedASR + LM** | 105M | **4.6%** | Optimal for radiology |
| MedASR greedy | 105M | 6.6% | Without language model |
| Gemini 2.5 Pro | - | 10.0% | Cloud-only |
| Whisper v3 Large | 1.55B | 25.3% | Generic ASR, unsuitable |
| distil-whisper | 166-394M | ~15-20%* | Medical terms problematic |

*Estimated; no published radiology-specific benchmarks

**MedASR Strengths for Radiology:**
- Anatomical terminology (vertebrae, organs, structures)
- Pathological findings (masses, nodules, effusions)
- Imaging modalities and protocols
- Measurement formats and laterality
- Common radiology phrases and report structures

**Known Limitations:**
- Date/time formatting inconsistent (training data was de-identified)
- New drugs/procedures post-training may need vocabulary expansion
- English only

### 1.3 Inference Strategy: OpenVINO for Intel Hardware

**Primary: Intel OpenVINO (CPU + iGPU)**

Since target systems are Intel-based, OpenVINO provides significant acceleration over generic ONNX Runtime:
- Leverages Intel AVX-512, AVX-VNNI, and AMX instructions automatically
- Supports Intel integrated GPUs (iGPU) for additional acceleration
- INT8 quantization with minimal accuracy loss
- 2-4x speedup over vanilla PyTorch/ONNX on Intel CPUs

**Target Hardware:**
- Intel Core i5/i7/i9 (8th gen+) with 8+ logical cores
- 16GB RAM
- Many systems will have Intel UHD/Iris iGPU (bonus acceleration)

**Inference Configuration:**

| Backend | Config | Expected Performance |
|---------|--------|---------------------|
| OpenVINO CPU (INT8) | 8 threads, AVX-512 | ~3-5x realtime |
| OpenVINO CPU+iGPU (AUTO) | Heterogeneous | ~5-8x realtime |
| OpenVINO iGPU only | Intel UHD/Iris | ~4-6x realtime |

**Memory Footprint:**

| Component | Memory | Notes |
|-----------|--------|-------|
| MedASR (OpenVINO IR, INT8) | ~120 MB | Quantized from 420MB fp32 |
| OpenVINO Runtime | ~80 MB | Lightweight vs PyTorch |
| Audio buffers | ~50 MB | 30s context window |
| **Total** | **~250-300 MB** | Excellent for 16GB systems |

**Model Export Pipeline:**
```bash
# Export MedASR to OpenVINO IR with INT8 quantization
optimum-cli export openvino \
    --model google/medasr \
    --task automatic-speech-recognition \
    --weight-format int8 \
    ./medasr-openvino-int8

# Result: model.xml, model.bin (~120MB)
```

**Runtime Device Selection:**
```python
from optimum.intel import OVModelForCTC

# AUTO mode: OpenVINO selects best available device
# Prioritizes: GPU > CPU with AVX-512 > CPU baseline
model = OVModelForCTC.from_pretrained(
    "./medasr-openvino-int8",
    device="AUTO"  # or "CPU", "GPU"
)
```

**Optional: Discrete NVIDIA GPU Support**

For the minority of systems with NVIDIA GPUs, provide an optional CUDA pack:
- Installer checkbox: "NVIDIA GPU Acceleration (requires CUDA 12)"
- Adds CUDA provider to ONNX Runtime (~500 MB)
- Falls back to OpenVINO CPU if CUDA unavailable

### 1.4 Radiology Vocabulary Enhancement

**Approach: 6-gram Language Model + Domain Vocabulary**

MedASR performs best with an external language model for beam search decoding. Google's benchmarks show 4.6% WER (with LM) vs 6.6% WER (greedy).

1. **Radiology-Specific N-gram Language Model:**
   - Train on RadReport corpus (public radiology report dataset)
   - ACR templates and structured reporting phrases
   - Common impression/findings patterns

2. **Supplementary Vocabulary Database:**
   - RadLex ontology (radiology-specific terminology, ~68,000 terms)
   - ACR Index (anatomy, pathology, procedures)
   - Contrast agents and imaging protocols
   - Common radiologist dictation patterns

3. **User Vocabulary Layer:**
   - Site-specific terminology
   - Radiologist-specific phrases and macros
   - Training mode corrections

**Data Sources (Free/Public):**
- RadLex (RSNA, free registration)
- MIMIC-CXR reports (PhysioNet, data use agreement)
- ACR reporting templates (publicly available)
- OpenRadiomics dictionaries

---

## 2. Detailed Component Specifications

### 2.1 Audio Capture Module (Rust)

```rust
// Pseudocode structure
pub struct AudioCapture {
    device: AudioDevice,
    sample_rate: u32,      // 16000 Hz (MedASR requirement)
    channels: u8,          // 1 (mono)
    buffer_ms: u32,        // 500ms chunks for streaming
    chunk_duration_s: u32, // 20s context window for MedASR
    vad_enabled: bool,     // Voice Activity Detection
}

impl AudioCapture {
    fn start(&mut self) -> Result<Receiver<AudioChunk>>;
    fn stop(&mut self);
    fn list_devices() -> Vec<AudioDevice>;
    fn set_device(&mut self, device: AudioDevice);
}
```

**Requirements:**
- Use `cpal` crate for cross-platform audio capture
- Silero VAD integration for silence detection (reduces unnecessary inference)
- Audio level meter exposed to frontend
- Configurable input device selection
- Headset/lapel microphone optimized (clinical dictation environment)

### 2.2 Inference Manager Module (Rust)

```rust
pub enum InferenceBackend {
    OpenVinoAuto,                    // Default: AUTO device selection
    OpenVinoCpu { threads: u32 },    // Force CPU only
    OpenVinoGpu,                     // Force Intel iGPU
    OnnxCuda { device_id: u32 },     // Optional NVIDIA support
}

pub struct InferenceManager {
    backend: InferenceBackend,
    model_path: PathBuf,
    language_model: Option<LanguageModel>,
}

impl InferenceManager {
    fn new(config: InferenceConfig) -> Result<Self>;
    fn detect_intel_gpu() -> bool;
    fn detect_nvidia_gpu() -> bool;
    fn get_backend_info() -> BackendInfo;
}
```

**Backend Selection Logic:**
```
1. Check if NVIDIA CUDA pack installed AND CUDA device present
   → Use OnnxCuda (for rare NVIDIA systems)
2. Otherwise use OpenVINO AUTO
   → OpenVINO automatically selects best Intel device
   → Prefers iGPU if available, falls back to optimized CPU
```

### 2.3 MedASR Inference Engine

**Integration Approach: OpenVINO via optimum-intel**

The cleanest path is using HuggingFace's `optimum-intel` library with pre-exported OpenVINO IR models:

1. **Pre-export MedASR to OpenVINO IR** at build time (not runtime)
2. **Bundle the IR model** (~120MB INT8 quantized)
3. **Use optimum-intel Python API** for inference

**Build-time Model Export:**
```python
# scripts/export_medasr_openvino.py
from optimum.intel import OVModelForCTC
from transformers import AutoProcessor

model_id = "google/medasr"
output_dir = "./data/models/medasr-openvino"

# Export with INT8 weight quantization
model = OVModelForCTC.from_pretrained(
    model_id,
    export=True,
    compile=False
)
model.half()  # FP16 for smaller size
model.save_pretrained(output_dir)

# Also save processor
processor = AutoProcessor.from_pretrained(model_id)
processor.save_pretrained(output_dir)
```

**Runtime Inference Script:**
```python
# python/inference_worker.py
import sys
import json
import librosa
from optimum.intel import OVModelForCTC
from transformers import AutoProcessor

# Load pre-exported OpenVINO model (fast cold start)
model = OVModelForCTC.from_pretrained(
    "./data/models/medasr-openvino",
    device="AUTO"  # OpenVINO selects best device
)
processor = AutoProcessor.from_pretrained("./data/models/medasr-openvino")

def transcribe(audio_path: str) -> dict:
    # Load and resample audio to 16kHz
    audio, sr = librosa.load(audio_path, sr=16000)
    
    # Preprocess
    inputs = processor(
        audio,
        sampling_rate=16000,
        return_tensors="pt"
    )
    
    # Inference (OpenVINO accelerated)
    logits = model(**inputs).logits
    
    # Decode (CTC greedy or with language model)
    predicted_ids = logits.argmax(dim=-1)
    transcription = processor.batch_decode(predicted_ids)
    
    return {"text": transcription[0]}

if __name__ == "__main__":
    audio_path = sys.stdin.readline().strip()
    result = transcribe(audio_path)
    print(json.dumps(result))
```

**Bundled Python Environment:**
- Python 3.11 embedded (~15 MB)
- `openvino` runtime (~60 MB)
- `optimum-intel` + `transformers` (~40 MB)
- `librosa` + `numpy` (~30 MB)
- **Total Python bundle: ~150 MB**

### 2.4 Radiology Vocabulary Processor

```rust
pub struct RadiologyVocab {
    radlex_trie: PhoneticTrie,      // RadLex ontology
    ngram_lm: NgramModel,           // 6-gram language model
    user_vocab: HashMap<String, String>,
    abbreviations: HashMap<String, String>,
}

impl RadiologyVocab {
    fn load_from_bundle(data_dir: &Path) -> Result<Self>;
    fn apply_language_model(&self, logits: &[f32]) -> Vec<Token>;
    fn expand_abbreviations(&self, text: &str) -> String;
    fn add_user_term(&mut self, spoken: &str, correct: &str);
    fn export_user_vocab(&self, path: &Path) -> Result<()>;
}
```

**Radiology Abbreviations (sample):**
```
"AP" → "anteroposterior"
"PA" → "posteroanterior"  
"CT" → "computed tomography"
"MRI" → "magnetic resonance imaging"
"w/o" → "without"
"c/w" → "consistent with"
"s/p" → "status post"
"R/O" → "rule out"
```

### 2.5 Clipboard Manager

```rust
pub struct ClipboardManager;

impl ClipboardManager {
    fn copy_plain_text(text: &str) -> Result<()>;
    fn sanitize_for_pacs(text: &str) -> String;
}
```

**Plain Text Sanitization for PACS/RIS:**
- Strip all Unicode beyond ASCII printable range
- Normalize line endings to `\r\n` (Windows convention)
- Collapse multiple whitespace to single space
- Remove zero-width characters
- Optional: UPPERCASE conversion (some PACS require)
- Preserve radiology-standard formatting (measurements, laterality)

---

## 3. Frontend Specification (React + TypeScript)

### 3.1 Component Hierarchy

```
<App>
├── <TitleBar /> (custom frameless window controls)
├── <MainView>
│   ├── <TranscriptionPanel>
│   │   ├── <AudioLevelMeter />
│   │   ├── <LiveTranscript />      (scrolling text display)
│   │   ├── <TranscriptHistory />   (completed segments)
│   │   └── <CorrectionOverlay />   (training mode highlights)
│   ├── <ControlBar>
│   │   ├── <RecordButton />        (large, prominent)
│   │   ├── <CopyButton />          (copy current session)
│   │   ├── <ClearButton />         (reset transcript)
│   │   └── <TrainingModeToggle />
│   └── <StatusBar>
│       ├── <BackendIndicator />    (GPU/NPU/CPU badge)
│       ├── <ModelIndicator />      (current model name)
│       └── <PerformanceMetrics />  (placeholder, hidden by default)
├── <SettingsPanel> (slide-out drawer)
│   ├── <AudioDeviceSelector />
│   ├── <ModelSelector />
│   ├── <VocabularyManager />
│   └── <OutputFormatOptions />
└── <TrainingMode> (conditional)
    ├── <TermHighlighter />         (click word to correct)
    ├── <CorrectionInput />         (manual entry)
    └── <VocabularyList />          (view/edit user terms)
```

### 3.2 UI/UX Requirements

**Design Principles:**
- **Clinical context:** Dark mode default (reduces eye strain during long sessions)
- **High contrast:** Text easily readable, minimum 4.5:1 contrast ratio
- **Large touch targets:** Buttons minimum 44x44px (tablet/touchscreen use)
- **Single-hand operation:** Core functions accessible via keyboard shortcuts

**Color Palette:**
```css
:root {
  --bg-primary: #1a1a2e;      /* Deep blue-black */
  --bg-secondary: #16213e;    /* Slightly lighter */
  --text-primary: #eaeaea;    /* Near white */
  --text-secondary: #a0a0a0;  /* Muted gray */
  --accent-record: #e63946;   /* Red for recording */
  --accent-success: #2ecc71;  /* Green for copied */
  --accent-info: #3498db;     /* Blue for info */
  --correction-highlight: #f1c40f;  /* Yellow for corrections */
}
```

**Typography:**
- Primary: `Inter` or `Segoe UI` (system-native Windows)
- Transcript: `Consolas` or `JetBrains Mono` (monospace for alignment)
- Size: 16px base, transcript 18px for readability

**Key Interactions:**
- `Space` - Toggle recording
- `Ctrl+C` - Copy current transcript (plain text)
- `Ctrl+Shift+C` - Copy with timestamps
- `Escape` - Clear current transcript
- `F2` - Toggle training mode

### 3.3 State Management

Use Zustand for lightweight state:

```typescript
interface AppState {
  // Recording state
  isRecording: boolean;
  audioLevel: number;
  
  // Transcript
  currentSegment: string;          // Live partial
  completedSegments: Segment[];    // Finalized
  
  // Hardware
  backend: 'cuda' | 'openvino-npu' | 'openvino-gpu' | 'cpu';
  currentModel: string;
  
  // Training mode
  trainingModeEnabled: boolean;
  pendingCorrections: Correction[];
  
  // Settings
  selectedDevice: string;
  outputFormat: OutputFormat;
}
```

---

## 4. Data Flow

### 4.1 Real-time Transcription Pipeline

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   Microphone │────▶│    Audio    │────▶│    VAD      │────▶│   MedASR    │
│    Input     │     │   Capture   │     │   Filter    │     │  Inference  │
└─────────────┘     └─────────────┘     └─────────────┘     └──────┬──────┘
                                                                    │
┌─────────────┐     ┌─────────────┐     ┌─────────────┐            │
│   Frontend  │◀────│   IPC       │◀────│  Radiology  │◀───────────┘
│   Display   │     │   Channel   │     │  Vocab/LM   │
└─────────────┘     └─────────────┘     └─────────────┘
```

**Timing Budget (target <2.5 second end-to-end latency with OpenVINO):**

| Stage | Duration | Notes |
|-------|----------|-------|
| Audio chunk capture | 500ms | Streaming buffer |
| VAD processing | ~10ms | Silero VAD |
| Audio accumulation | 0-20s | Wait for dictation pause |
| MedASR inference (OpenVINO INT8) | 1-2s | 20s audio, Intel CPU+iGPU |
| Language model decode | ~100ms | 6-gram beam search |
| Abbreviation expansion | ~20ms | Dictionary lookup |
| IPC + render | ~50ms | JSON over stdin/stdout |
| **Typical latency** | **1.5-2.5s** | After dictation pause detected |

*Note: OpenVINO with AUTO device selection on Intel Core i7 achieves 3-5x faster inference than vanilla ONNX Runtime CPU.*

**Streaming Strategy:**

MedASR processes 20-second chunks with 2-second stride overlap. For real-time dictation:

1. **Accumulate audio** until VAD detects 1.5s silence (dictation pause)
2. **Submit chunk** to inference worker
3. **Display partial result** while accumulating next chunk
4. **Finalize** when next chunk returns (overlap stitching)

### 4.2 Training Mode Flow

```
User clicks word → Frontend sends (word, position, timestamp) → 
Backend retrieves audio segment for that timestamp →
User types correction → 
Backend adds to user_vocab (maps spoken phonetics → correct spelling) →
Vocabulary persisted to disk (JSON)
```

---

## 5. File Structure

```
medical-transcriber/
├── src-tauri/                      # Rust backend
│   ├── src/
│   │   ├── main.rs                 # Entry point
│   │   ├── audio/
│   │   │   ├── capture.rs          # Audio input
│   │   │   └── vad.rs              # Voice activity detection
│   │   ├── inference/
│   │   │   ├── manager.rs          # Backend selection
│   │   │   ├── worker.rs           # Python subprocess management
│   │   │   └── ipc.rs              # JSON IPC protocol
│   │   ├── radiology/
│   │   │   ├── vocabulary.rs       # RadLex + user terms
│   │   │   ├── abbreviations.rs    # Expansion dictionary
│   │   │   └── formatting.rs       # Report formatting
│   │   ├── clipboard.rs            # Plain text copy
│   │   └── commands.rs             # Tauri IPC handlers
│   ├── Cargo.toml
│   └── tauri.conf.json
├── src/                            # React frontend
│   ├── components/
│   │   ├── TranscriptionPanel.tsx
│   │   ├── ControlBar.tsx
│   │   ├── SettingsPanel.tsx
│   │   ├── TrainingMode.tsx
│   │   └── common/
│   ├── hooks/
│   │   ├── useTranscription.ts
│   │   ├── useAudio.ts
│   │   └── useSettings.ts
│   ├── stores/
│   │   └── appStore.ts             # Zustand
│   ├── styles/
│   │   └── globals.css
│   ├── App.tsx
│   └── main.tsx
├── python/                         # Bundled Python environment
│   ├── python-3.11-embed/          # Embedded Python (~15 MB)
│   ├── site-packages/              # Pre-installed dependencies
│   │   ├── transformers/
│   │   ├── onnxruntime/
│   │   ├── librosa/
│   │   └── numpy/
│   └── inference_worker.py         # MedASR inference script
├── data/                           # Bundled resources
│   ├── models/
│   │   └── medasr-openvino/        # Pre-exported OpenVINO IR
│   │       ├── openvino_model.xml  # Model graph
│   │       ├── openvino_model.bin  # Weights (INT8, ~120MB)
│   │       ├── config.json
│   │       ├── preprocessor_config.json
│   │       └── tokenizer files...
│   └── vocabulary/
│       ├── radlex-core.json        # RadLex ontology subset
│       ├── radiology-ngram.bin     # 6-gram language model
│       └── abbreviations.json      # Radiology abbreviations
├── nvidia-pack/                    # Optional NVIDIA GPU support
│   ├── onnxruntime_providers_cuda.dll
│   ├── cudart64_12.dll
│   ├── cublas64_12.dll
│   ├── cudnn64_9.dll
│   └── install.ps1
├── scripts/
│   ├── download-medasr.py          # Model download script
│   ├── build-ngram.py              # Language model training
│   └── package-python.ps1          # Bundle Python environment
├── package.json
├── vite.config.ts
└── README.md
```

---

## 6. Build & Distribution

### 6.1 Build Process

```powershell
# Prerequisites
# - Rust 1.75+
# - Node.js 20+
# - Python 3.11 (for model export and bundling)
# - Visual Studio Build Tools 2022 (C++ workload)

# Clone and setup
git clone <repo>
cd medical-transcriber
npm install

# Export MedASR to OpenVINO IR format (one-time, ~5 min)
python scripts/export_medasr_openvino.py

# Package embedded Python + OpenVINO environment
.\scripts\package-python.ps1

# Development
npm run tauri dev

# Production build (Intel OpenVINO - default)
npm run tauri build

# Production build (with NVIDIA GPU pack)
npm run tauri build -- --features nvidia
```

### 6.2 Installer Configuration

**Tauri bundler settings (tauri.conf.json):**
```json
{
  "bundle": {
    "active": true,
    "targets": ["msi", "nsis"],
    "identifier": "com.yourorg.radiologytranscriber",
    "icon": ["icons/icon.ico"],
    "resources": [
      "python/**/*",
      "data/models/**/*",
      "data/vocabulary/*"
    ],
    "windows": {
      "wix": {
        "language": "en-US",
        "template": "installer/main.wxs"
      },
      "nsis": {
        "installerIcon": "icons/icon.ico",
        "installMode": "perUser",
        "customPages": ["installer/nvidia-option.nsh"]
      }
    }
  }
}
```

**Installer Variants:**

| Variant | Contents | Size |
|---------|----------|------|
| Standard (Intel OpenVINO) | App + Python + OpenVINO + MedASR IR + Vocabulary | ~350 MB |
| NVIDIA GPU Pack (addon) | CUDA/cuDNN DLLs + ONNX CUDA provider | ~500 MB |

**NSIS Custom Page (NVIDIA Option):**
```nsis
; installer/nvidia-option.nsh
!define NVIDIA_PACK_SIZE "500 MB"

Function nvidiaOptionPage
  nsDialogs::Create 1018
  ${NSD_CreateCheckbox} 0 0 100% 12u "Install NVIDIA GPU Support (for systems with NVIDIA graphics cards)"
  ${NSD_CreateLabel} 0 20u 100% 36u "Most Intel-based systems do not need this. Only select if you have an NVIDIA GPU and want maximum performance. Adds ${NVIDIA_PACK_SIZE}."
  nsDialogs::Show
FunctionEnd
```

### 6.3 Runtime Dependencies

**Bundled:**
- Embedded Python 3.11 + site-packages
- OpenVINO Runtime 2025.x (Intel optimized)
- optimum-intel library
- MedASR model (OpenVINO IR format, INT8 quantized)
- Radiology vocabulary databases

**System requirements:**
- Windows 10 version 1803+ or Windows 11
- Intel CPU (8th gen Core or newer recommended for best performance)
- 8+ logical CPU cores
- 16 GB RAM minimum
- WebView2 runtime (auto-installed if missing)
- Visual C++ Redistributable 2015-2022 (bundled)

**Automatic acceleration (no user action required):**
- Intel AVX-512/AVX-VNNI/AMX instructions (detected automatically)
- Intel integrated GPU via OpenVINO AUTO device (if present)

**Optional (NVIDIA Pack):**
- NVIDIA GPU with Compute Capability 6.0+
- CUDA 12.x drivers
- Adds: CUDA runtime, cuDNN 9, ONNX CUDA provider

---

## 7. Performance Monitoring (Framework Only)

**Placeholder metrics structure:**

```typescript
interface PerformanceMetrics {
  // Inference
  inferenceLatencyMs: number;
  modelLoadTimeMs: number;
  tokensPerSecond: number;
  
  // Audio
  audioBufferUnderruns: number;
  vadTriggerCount: number;
  
  // System
  cpuUsagePercent: number;
  memoryUsageMb: number;
  gpuUsagePercent?: number;
  gpuMemoryMb?: number;
}
```

**Implementation:** Expose metrics via IPC command, frontend can poll and display if enabled. No persistent storage or reporting in initial release.

---

## 8. Security Considerations

- **No network access:** Application is fully offline after installation
- **No telemetry:** No data collection or transmission
- **Local storage only:** Transcripts and vocabulary stored in user's AppData
- **No elevation required:** Per-user installation, no admin rights needed
- **Code signing:** MSI/NSIS installers should be signed for distribution

---

## 9. Testing Strategy

### 9.1 Unit Tests

- Phonetic matching algorithms (Rust)
- Medical vocabulary lookup (Rust)
- Transcript sanitization (Rust)
- UI component rendering (React Testing Library)

### 9.2 Integration Tests

- Audio capture → Inference → Correction pipeline
- Hardware detection on various configurations
- Model loading for each backend type

### 9.3 Manual Testing Checklist

- [ ] Fresh install on Windows 10 (CPU only)
- [ ] Fresh install on Windows 11 (CPU only)
- [ ] GPU pack installation on NVIDIA system
- [ ] GPU pack graceful failure on non-NVIDIA system
- [ ] Microphone device switching (headset, USB mic)
- [ ] Copy/paste into PACS workstation (verify plain text)
- [ ] Copy/paste into PowerScribe or similar dictation system
- [ ] Training mode: add 10 radiology terms, restart, verify persistence
- [ ] 30-minute continuous dictation (memory stability)
- [ ] Radiology abbreviation expansion (CT, MRI, AP, PA, etc.)
- [ ] Complex anatomical terms (vertebrae names, vessel anatomy)
- [ ] Measurement dictation ("3.2 centimeters", "15 Hounsfield units")
- [ ] Contrast agent names (Omnipaque, gadolinium)
- [ ] Latency measurement: time from speech end to text display

---

## 10. Future Enhancements (Out of Scope for v1)

- **Multi-speaker diarization** (for resident/attending discussions)
- **PACS/RIS integration** (HL7, DICOM SR)
- **PowerScribe direct integration** (if API available)
- **Report template macros** (structured reporting shortcuts)
- **Voice commands** ("new paragraph", "period", "comma")
- **Custom model fine-tuning** on site-specific dictation patterns
- **Other specialties** (cardiology, pathology, emergency)
- **Mobile companion** for quick dictation capture

---

## 11. Implementation Sequence

### Phase 1: Foundation (Week 1-2)
1. Tauri project scaffolding with React/TypeScript
2. whisper.cpp integration and FFI bindings
3. Basic audio capture with device selection
4. CPU inference working end-to-end

### Phase 2: Core Features (Week 3-4)
5. GPU/NPU hardware detection and backend switching
6. Real-time streaming transcription pipeline
7. Medical vocabulary database integration
8. Post-processing correction engine

### Phase 3: UI/UX (Week 5-6)
9. Complete frontend implementation
10. Clipboard integration with plain text sanitization
11. Settings panel and persistence
12. Training mode for vocabulary expansion

### Phase 4: Polish (Week 7-8)
13. Installer packaging (MSI/NSIS)
14. Performance optimization and memory profiling
15. Documentation and user guide
16. Testing across hardware configurations

---

## Appendix A: Radiology Vocabulary Data Sources

| Source | License | Content | Update Frequency |
|--------|---------|---------|------------------|
| RadLex | RSNA (free registration) | Radiology-specific ontology, ~68k terms | Annually |
| MIMIC-CXR | PhysioNet DUA | Chest X-ray reports for LM training | Static |
| ACR Index | Public | Anatomy, pathology, procedures | Annually |
| RxNorm | Public Domain | Contrast agents, medications | Weekly |
| LOINC Imaging | Free license | Imaging procedure codes | Biannually |

**Radiology-Specific Terms (sample categories):**

- **Anatomy:** vertebrae (C1-C7, T1-T12, L1-L5), organs, vessels
- **Pathology:** nodule, mass, effusion, consolidation, atelectasis
- **Measurements:** mm, cm, Hounsfield units, SUV
- **Modalities:** CT, MRI, PET, ultrasound, fluoroscopy
- **Contrast:** Omnipaque, Visipaque, gadolinium, barium
- **Findings:** unremarkable, stable, interval change, new, resolved

---

## Appendix B: MedASR OpenVINO Export & Configuration

**HuggingFace Model Card:** `google/medasr`

**Model Architecture:**
- Type: Conformer (Convolution-augmented Transformer)
- Parameters: 105M
- Input: 16kHz mono audio, int16 waveform
- Output: Text tokens (CTC decoding)
- Max input length: Streaming with 20s chunks, 2s stride

**OpenVINO Export Script:**
```python
# scripts/export_medasr_openvino.py
from optimum.intel import OVModelForCTC
from transformers import AutoProcessor
from pathlib import Path

model_id = "google/medasr"
output_dir = Path("./data/models/medasr-openvino")

print(f"Exporting {model_id} to OpenVINO IR format...")

# Export model with INT8 weight quantization
model = OVModelForCTC.from_pretrained(
    model_id,
    export=True,
    compile=False,
    load_in_8bit=True  # INT8 quantization
)

# Save OpenVINO IR files
model.save_pretrained(output_dir)

# Save processor (tokenizer, feature extractor)
processor = AutoProcessor.from_pretrained(model_id)
processor.save_pretrained(output_dir)

print(f"✓ Model exported to {output_dir}")
print(f"  - openvino_model.xml: {(output_dir / 'openvino_model.xml').stat().st_size / 1e6:.1f} MB")
print(f"  - openvino_model.bin: {(output_dir / 'openvino_model.bin').stat().st_size / 1e6:.1f} MB")
```

**Runtime Inference Configuration:**
```python
from optimum.intel import OVModelForCTC
from transformers import AutoProcessor
import librosa

# Load pre-exported model with AUTO device selection
model = OVModelForCTC.from_pretrained(
    "./data/models/medasr-openvino",
    device="AUTO",  # OpenVINO selects best: GPU > CPU with AVX-512 > CPU
    ov_config={
        "PERFORMANCE_HINT": "LATENCY",  # Optimize for low latency
        "NUM_STREAMS": "1",              # Single stream for real-time
        "INFERENCE_NUM_THREADS": "8"     # Match CPU core count
    }
)
processor = AutoProcessor.from_pretrained("./data/models/medasr-openvino")

# Inference
audio, sr = librosa.load("dictation.wav", sr=16000)
inputs = processor(audio, sampling_rate=16000, return_tensors="pt")
logits = model(**inputs).logits
predicted_ids = logits.argmax(dim=-1)
transcription = processor.batch_decode(predicted_ids, skip_special_tokens=True)
```

**OpenVINO Device Priority (AUTO mode):**
1. Intel GPU (if available and faster for model)
2. Intel CPU with AVX-512/AMX
3. Intel CPU baseline

**Performance Tuning:**
```python
# For maximum throughput (batch processing)
ov_config = {"PERFORMANCE_HINT": "THROUGHPUT"}

# For minimum latency (real-time dictation) - RECOMMENDED
ov_config = {"PERFORMANCE_HINT": "LATENCY"}

# Force specific device
model = OVModelForCTC.from_pretrained(..., device="CPU")  # CPU only
model = OVModelForCTC.from_pretrained(..., device="GPU")  # Intel iGPU only
```

---

## Appendix C: Sample Tauri Commands

```rust
#[tauri::command]
async fn start_transcription(
    state: State<'_, AppState>,
    device_id: Option<String>
) -> Result<(), String> {
    // Start audio capture and inference pipeline
    // Spawns Python inference worker subprocess
}

#[tauri::command]
async fn stop_transcription(state: State<'_, AppState>) -> Result<String, String> {
    // Stop pipeline, finalize pending audio, return complete transcript
}

#[tauri::command]
async fn get_audio_devices() -> Result<Vec<AudioDevice>, String> {
    // Enumerate available input devices via cpal
}

#[tauri::command]
async fn add_vocabulary_term(
    state: State<'_, AppState>,
    spoken: String,
    correct: String
) -> Result<(), String> {
    // Add to user vocabulary, persist to disk
}

#[tauri::command]
async fn copy_transcript(
    text: String,
    format: OutputFormat
) -> Result<(), String> {
    // Copy sanitized plain text to clipboard (PACS-safe)
}

#[tauri::command]
fn get_backend_info() -> BackendInfo {
    // Return OpenVINO device info and model status
    BackendInfo {
        runtime: "OpenVINO 2025.x".into(),
        device: "AUTO (CPU + Intel UHD Graphics)".into(),  // or "CPU", "GPU"
        model: "MedASR (105M, INT8)".into(),
        threads: 8,
        intel_gpu_available: true,
        nvidia_gpu_available: false,
        nvidia_pack_installed: false,
    }
}

#[tauri::command]
async fn expand_abbreviations(
    text: String
) -> Result<String, String> {
    // Expand radiology abbreviations in-place
}
```

---

## Appendix D: Language Model Training for Radiology

**Objective:** Train 6-gram language model on radiology reports to improve MedASR beam search decoding.

**Data Sources:**
1. MIMIC-CXR (free-text radiology reports, ~227k)
2. OpenI (chest X-ray reports from Indiana University)
3. Synthetic reports generated from RadLex templates

**Training Pipeline:**
```bash
# 1. Preprocess reports (lowercase, normalize punctuation)
python scripts/preprocess_reports.py \
    --input mimic-cxr-reports/ \
    --output processed_reports.txt

# 2. Train KenLM n-gram model
lmplz -o 6 < processed_reports.txt > radiology.arpa

# 3. Binarize for fast loading
build_binary radiology.arpa radiology-ngram.bin
```

**Integration with MedASR:**
```python
# Use pyctcdecode for language model fusion
from pyctcdecode import build_ctcdecoder
from transformers import AutoProcessor

processor = AutoProcessor.from_pretrained("google/medasr")
vocab = processor.tokenizer.get_vocab()

decoder = build_ctcdecoder(
    labels=list(vocab.keys()),
    kenlm_model_path="radiology-ngram.bin",
    alpha=0.5,  # LM weight
    beta=1.0    # Word insertion bonus
)

# Decode with language model
logits = model(audio).logits
text = decoder.decode(logits[0].cpu().numpy())
```

---

**Document Version:** 2.1  
**Last Updated:** 2026-01-29  
**Status:** Ready for Implementation Review  
**Changes from v2.0:** 
- Switched from generic ONNX Runtime to Intel OpenVINO for CPU acceleration
- OpenVINO AUTO device selection leverages Intel iGPU when available
- INT8 quantized model reduces size from 420MB to ~120MB
- Expected 2-4x speedup on Intel CPUs vs vanilla ONNX
- NVIDIA GPU support moved to optional installer addon (minority use case)
- Reduced installer size from ~450MB to ~350MB

**Changes from v1.0:**
- Switched from Whisper to MedASR (5x better radiology WER)
- Added radiology-specific vocabulary (RadLex)
- Added 6-gram language model for beam search
- Embedded Python runtime for HuggingFace/OpenVINO integration
