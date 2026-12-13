# OMSAT-C

**Operational Medicine Speech and Transcription - Clinical**

An offline-capable, secure medical transcription application built with Electron and Python (sherpa-onnx MedASR inference; an OpenVINO backend exists but its weights are not shipped in release builds), designed for clinical environments where privacy, security, and reliability are paramount.

## Features

- **Offline-First Architecture**: Full transcription capabilities without internet connectivity
- **sherpa-onnx MedASR Inference (default backend)**: INT8 ONNX CTC speech recognition. An OpenVINO backend (`INFERENCE_BACKEND`) is a secondary path that works only when `openvino_model.bin` is present; release builds do not ship it
- **Real-Time Audio Processing**: Live transcription with streaming audio capture
- **User Vocabulary Management**: Custom medical terminology taught in Training Mode
- **Spoken Formatting**: Dictated punctuation, line breaks and section headers are rendered as formatting
- **Secure Data Handling**: Local-only processing with no cloud data transmission
- **Platform Support**: Windows 10/11 x64 is the supported platform; macOS and Linux are unsupported (broken-by-construction at this release — see audit F-119)

## Architecture

### Frontend
- **Electron 44**: Desktop application framework (ASAR integrity binding via electron-builder `electronFuses`, sandboxed renderer)
- **React 18**: UI component library with hooks
- **Vite 7**: Fast build tool and dev server
- **Zustand 5**: Lightweight state management with persistence
- **Tailwind CSS**: Utility-first CSS framework
- **TypeScript**: Type-safe development

### Backend
- **Python Worker Process**: Isolated inference backend
- **sherpa-onnx MedASR (default backend)**: INT8 ONNX CTC model loaded via sherpa-onnx from `data/models/medasr-onnx/`
- **OpenVINO 2025.4 (secondary backend)**: Intel's inference runtime for the LASR-CTC path under `data/models/medasr-openvino/`, selected with `INFERENCE_BACKEND=openvino`
- **Optimum-Intel**: OpenVINO optimization library (secondary backend path)
- **SoundFile**: Audio I/O handling
- **SciPy**: Signal processing and resampling
- **Unbuffered I/O**: `-u` flag for real-time progress streaming

### Inference Backend

- **Default: sherpa-onnx MedASR.** The worker starts on the sherpa-onnx INT8 CTC
  path (`INFERENCE_BACKEND=sherpa`, the default) using
  `data/models/medasr-onnx/` (`model.int8.onnx`, `tokens.txt`).
- **Secondary: OpenVINO LASR-CTC (weights not shipped).** Set
  `INFERENCE_BACKEND=openvino` in the worker environment to select the
  OpenVINO path (`data/models/medasr-openvino/`). It needs
  `openvino_model.bin`, which has no public source and is not part of release
  builds (`openvino_model.xml`, the configs and the `openvino` package still
  ship). Without the weights, requesting it fails startup with a clear,
  non-retryable error.
- **Fallback only when the weights are present**: if the sherpa-onnx
  dependency is missing at worker startup, the worker falls back to the
  openvino backend and emits the `backend-changed` status event (worker →
  main → UI) only when `openvino_model.bin` exists and is non-empty. In a
  release build (no weights) it instead fails startup with an
  `IMPORT_FAILED` error that names the sherpa-onnx failure; reinstall the
  application.
- **Missing model files are a hard error, never a download**: the installed
  app is offline by construction (`TRANSFORMERS_OFFLINE=1`, `HF_HUB_OFFLINE=1`)
  and cannot download models at runtime; a missing or unreadable model raises
  a RuntimeError. Repair is build-time — restore the assets with
  `npm run fetch-assets` on the build machine (SHA256-verified) — or reinstall
  the application.

### IPC Communication
- **Secure contextBridge**: Namespaced channel isolation (`omsat:` prefix)
- **Type-Safe Handlers**: Runtime validation on all IPC messages
- **Error Propagation**: Structured error responses with codes
- **Worker Health Monitoring**: A worker that has answered a health ping and then misses 3 in a row (one every 30 s, 15 s to answer), or that leaves a stdin write undrained for 30 s, is treated as hung: the app kills its process tree, and the restart follows the worker's exit (if a process survives the kill, the worker has not exited and no restart happens), with jittered exponential backoff (1 s doubling to 16 s, at most 5 attempts). The attempt counter resets only after the worker completes a transcription or stays up 5 minutes after ready. A deterministic startup failure (`IMPORT_FAILED`, or any error the worker marks non-retryable) is not retried, and the status message names the cause, for example the missing packages.
- **restartBackend API**: Manual worker recovery via IPC

### Startup State Management
- **Unified Directory**: Electron and Python use the same `app_data_dir` for warmup flags
- **Phase 1 Migration**: Automatic migration from legacy fallback paths to unified directory
- **Rollback Safety**: Legacy warmup flags preserved during migration (can roll back safely)
- **Flag Validation**: Validates flag existence, content, and freshness before treating as ready
- **Model Change Detection**: Compares warmup flag mtime with model file mtimes to detect stale state

### Reliability Features
- **Unified Startup State**: Electron and Python share a single warmup flag directory for packaged builds
- **Phase 1 Migration**: Automatic migration from legacy startup state to unified directory (rollback-safe)
- **Startup State Validation**: Backend readiness is based on true warmup completion, not just worker process existence
- **First-Run Detection**: Validates warmup flag freshness (existence, content, modification time vs model files)
- **Dynamic Timeout Strategy**: 35 minutes for first-run, 3 minutes for subsequent runs (prevents premature failures)
- **Model Change Detection**: Automatic warmup recreation when model files are updated (mtime comparison)
- **Context-Aware Error Messages**: Different guidance for first-run vs recovery scenarios
- **Process Tree Management**: Comprehensive cleanup of worker and JIT processes
- **Cross-Session Orphan Cleanup**: Automatic PID-based cleanup between sessions
- **OpenVINO Cache Management**: Automatic cache validation and cleanup
- **CPU-Derived Thread Pools**: thread pools derive from the host CPU (clamped `max(2, min(cores, 8))`; `OMSAT_NUM_THREADS` overrides); the JIT-compile thread key runs at half the derived budget, bounded 1-2; device forced to "CPU"; cache validated at startup
- **Real-Time Progress**: Structured PROGRESS messages at key milestones
- **Retry Mechanism**: User-initiated backend restart via UI button
- **Vocabulary Regex Caching**: O(1) pre‑compiled regex lookup improves post‑processing speed
- **Overlapping 20-Second Windows**: Audio is decoded in 20 s windows every 18 s, each keeping only the words between the midpoints of its overlaps, with a live grey draft in between

## Project Structure

```
radiology-electron/
├── src/
│   ├── main/              # Electron main process
│   │   └── index.ts      # IPC handlers, worker management
│   ├── preload/          # Context bridge definitions
│   │   └── index.d.ts    # TypeScript interfaces for IPC
│   └── renderer/         # React frontend
│       ├── src/
│       │   ├── components/     # React components
│       │   │   ├── AudioVisualizer.tsx
│       │   │   ├── ControlBar.tsx
│       │   │   ├── RecordButton.tsx
│       │   │   ├── SettingsPanel.tsx
│       │   │   ├── StatusBar.tsx
│       │   │   ├── TrainingMode.tsx
│       │   │   └── TranscriptionPanel.tsx
│       │   ├── App.tsx          # Root component
│       │   └── main.tsx         # Entry point
│       └── index.html
├── python/               # Python inference worker
│   ├── inference_worker.py  # Main worker process
│   ├── test_inference.py    # Unit tests
│   └── requirements.txt     # Python dependencies
├── data/                 # User data (vocab, models)
├── resources/            # Static assets (icons, etc.)
└── out/                  # Build output directory
```

## Prerequisites

- **Node.js** 20.0.0 or higher
- **Python** 3.10 or higher
- **npm** 9.0.0 or higher
- **pip** (Python package manager)
- **Git** (for cloning the repository)
- **pytest** (for running Python tests)

### Hardware Requirements

- **CPU**: x86-64 processor with SSE4.2 support (Intel CPU recommended for OpenVINO)
- **RAM**: Minimum 8 GB (16 GB recommended)
- **Storage**: 2 GB free space for models and dependencies

## Installation

### 1. Clone the Repository

```bash
git clone https://github.com/your-org/omsat-c.git
cd omsat-c/radiology-electron
```

### 2. Install Node Dependencies

```bash
npm install
```

### 3. Install Python Dependencies

Navigate to the Python directory and install requirements:

```bash
cd python
pip install -r requirements.txt
```

**Key Python Dependencies:**
- `optimum-intel[openvino]==1.17.0` - OpenVINO optimization for Transformers
- `transformers==4.40.0` - Hugging Face Transformers library
- `openvino==2025.4.0` - Intel OpenVINO inference runtime
- `librosa==0.10.0` - Audio processing library
- `numpy==1.24.0` - Numerical computing
- `soundfile==0.12.0` - Audio file I/O
- `pyctcdecode==0.5.0` - CTC decoding for speech recognition

### 4. Provision the MedASR Model Assets

The repo does not carry large model binaries. The tracked assets are the
model configs/tokenizers under `data/models/medasr-onnx/` (primary
sherpa-onnx backend) and `data/models/medasr-openvino/` (optional OpenVINO
backend; its weights are not shipped in release builds);
the large binaries are provisioned at build time:

```bash
# Air-gapped: install from a provisioned directory (SHA256-verified)
npm run fetch-assets -- --from <provisioned-dir>

# Dev-time only: explicit network fetch (SHA256-verified)
npm run fetch-assets -- --url <asset-base-url>
```

`fetch-assets` installs only assets whose golden SHA-256 is recorded in
`models/MODEL_MANIFEST.md`. Both fetchable binaries are recorded now.
`data/models/medasr-onnx/model.int8.onnx` is the sherpa-onnx maintainer's
int8 export of the MedASR CTC model
(`https://huggingface.co/csukuangfj/sherpa-onnx-medasr-ctc-en-int8-2025-12-25` —
the file is served at that repository's root; see the manifest's
"Provisioning Sources" section): obtain it from that source into a
provisioned directory and install air-gapped with
`npm run fetch-assets -- --only model.int8.onnx --from <dir>`.
`openvino_model.bin` has no known public mirror — the MedASR upstream on
Hugging Face is access-gated and ships no OpenVINO artifacts — so it
installs only from a provisioned directory as well. Plain `--from`/`--url`
verify and install EVERY fetchable asset (the source must hold both
binaries); `--url <base>` is for a private mirror that serves every
fetchable asset at its repo-relative path (`<base>/data/models/...`), which
the recorded Hugging Face repository is not. After provisioning, verify
with `python ../scripts/verify_models.py` (commands in this section assume
the `radiology-electron/` working directory).

## Development

### Start Development Server

```bash
npm run dev
```

This launches:
1. Electron with hot-reload enabled
2. Vite dev server for React frontend
3. Python worker process for inference

### Development Debugging

**Check Worker Logs:**
```bash
# Main process logs
cat userData/logs/main.log

# Python worker logs
cat userData/worker.log
```

**View Real-Time Progress:**
The worker sends structured PROGRESS messages at 10, 20, 30, 40, 45, 50, 80, 90, 95, and 100 percent. Watch stdout/stderr for these messages.

**Testing Worker Health:**
Use the ping action in the worker:
```python
# In python/inference_worker.py, the worker supports:
# - "ping" action: Returns {"status": "pong", "timestamp": ...}
# - "status" action: Returns detailed health info (uptime, model_loaded, vocab_count)
```

**Force Model Reload:**
Delete the warmup completion flag from the unified userData directory:
```bash
# Development (same path for both modes)
rm userData/warmup-complete

# Installed app: Electron-managed userData directory
# Windows (the supported platform): %APPDATA%/OMSAT-C/warmup-complete
```

Then restart the application to trigger complete model warmup.

**View Warmup Flag Location:**
The warmup flag is stored in the unified app data directory:
```bash
# Development
cat userData/warmup-complete

# Installed app (Windows userData)
cat %APPDATA%/OMSAT-C/warmup-complete

# Legacy fallback tier (pre-Electron-env installs, Windows only)
cat %APPDATA%/radiology-electron/warmup-complete
```

### Project Configuration

- **TypeScript**: `tsconfig.json`, `tsconfig.node.json`, `tsconfig.web.json`
- **Vite**: `electron.vite.config.ts`
- **Tailwind**: `tailwind.config.js`
- **PostCSS**: `postcss.config.js`

### Logging

The application uses Winston for logging with configurable levels. Set the `LOG_LEVEL` environment variable:

```bash
# PowerShell
$env:LOG_LEVEL="debug"

# Git Bash (dev shell on the supported Windows platform)
export LOG_LEVEL=debug
```

## Building

### Windows (supported platform)

```bash
npm run build:win
```

Output: `release/1.0.24/OMSAT-C-1.0.24-setup.exe` — the real artifact name is
`OMSAT-C-<version>-setup.exe`, from the electron-builder `artifactName`
template `${productName}-${version}-setup.${ext}` (shown here with version
1.0.24 as the example).

### macOS — unsupported (broken-by-construction at this release; see audit F-119)

`npm run build:mac` exists, but macOS is unsupported at this release: the
packaging chain is broken-by-construction for macOS and no macOS artifact is
produced or tested (audit F-119).

### Linux — unsupported (broken-by-construction at this release; see audit F-119)

`npm run build:linux` exists, but Linux is unsupported at this release: the
packaging chain is broken-by-construction for Linux and no Linux artifact is
produced or tested (audit F-119).

### Build Configuration

Build settings are defined in `electron-builder.yml`:
- **App ID**: `com.omsat.clinical`
- **Product Name**: `OMSAT-C`
- **ASAR**: Enabled (archives application code)
- **Electron Fuses**: ASAR integrity binding (`onlyLoadAppFromAsar` + `enableEmbeddedAsarIntegrityValidation`), capability disables (`runAsNode`, `enableNodeCliInspectArguments`, `enableNodeOptionsEnvironmentVariable`), cookie encryption; `grantFileProtocolExtraPrivileges` stays enabled because the renderer is served via file:// (disabling it blanks the packaged window — proven during the issue-24 review)
- **Renderer Sandbox**: Enabled (`sandbox: true` in the main window factory)
- **Signing Readiness**: `afterSign` hook (`build/afterSign.js`, env-driven no-op; see `docs/CODE_SIGNING.md`)
- **Output Directory**: `release/${version}/`
- **Extra Resources**: Python worker and data files bundled automatically

## Security Features

### 0. Binary Hardening (electronFuses + sandboxed renderer)
The packaged executable binds itself to its ASAR archive and disables unused Electron capability surfaces; the renderer runs sandboxed. See [Build Configuration](#build-configuration) for the full fuse list and `docs/CODE_SIGNING.md` for the env-driven signing-readiness flow.

### 1. Offline-Only Model Loading
- Models are loaded from local filesystem only
- No network requests for model inference
- No telemetry or analytics transmission

### 2. Path Traversal Prevention
The Python worker implements robust path validation:
- `Path.resolve()` + `relative_to()` validation
- Multiple safe base directories (APPDATA, HOME, project/userData)
- Warnings logged for blocked path traversal attempts
- Only resolves paths passing prefix validation

### 3. Content Security Policy (CSP)
- Restricts sources for scripts, styles, and other resources
- Prevents XSS attacks through inline scripts
- Enforces HTTPS for any external resources

### 4. Input Validation & Sanitization
- Type-safe IPC interfaces with runtime validation
- Vocabulary size limits (MAX_TERM_LENGTH: 80 chars, MAX_CORRECTIONS: 128)
- Regex error handling to prevent DoS
- Word boundary matching to prevent substring replacement attacks

### 5. Isolated Python Worker
- Separate process prevents renderer process crashes
- Limited IPC surface with namespaced channels
- No direct file system access from renderer
- Process tree management ensures complete cleanup

### 6. Secure IPC Communication
- `contextBridge` exposes only necessary APIs
- `omsat:` namespaced channels prevent confusion
- Structured error responses with codes
- Worker health monitoring with automatic restart
- Manual restart API for controlled recovery

### 7. Process Isolation & Reliability
- **Process Tree Management**: Parent worker and all JIT child processes are properly terminated
- **Cross-Session Cleanup**: PID-based orphan detection and cleanup
- **Thread Pool Throttling**: Prevents CPU resource exhaustion
- **First-Run Detection**: Dynamic timeouts prevent premature failures
- **Cache Management**: Automatic OpenVINO cache validation and cleanup

## Reliability & Process Management

### v1.0.10 Reliability Highlights

The application has been enhanced with comprehensive worker process management and reliability features to ensure stable operation in clinical environments.

### Worker Process Management

- **Process Tree Cleanup**: The worker process kills not just the parent Python process but also all child OpenVINO JIT processes, ensuring complete cleanup.
- **Cross-Session Orphan Cleanup**: Automatically detects and terminates any orphaned worker processes from previous sessions using PID tracking in `userData/worker.pid`.
- **Unified Startup State**: Electron and Python share a single warmup flag directory for packaged builds, determined by validated `ELECTRON_USER_DATA_PATH` environment variable.
- **Phase 1 Migration**: Automatic migration from the legacy fallback tier (pre-Electron-env installs: `%APPDATA%/radiology-electron` on Windows) to the unified Electron userData directory (`%APPDATA%/OMSAT-C` on Windows). Legacy warmup flags are preserved (not deleted) for rollback safety.
- **First-Run Detection**: Validates warmup flag freshness using three checks:
  1. Flag must exist
  2. Flag must have non-empty content (protects against partial/corrupted writes)
  3. Flag must be newer than model files (detects stale warmup state)
  - **First Run**: 35 minutes (allowing JIT compilation and model warmup on first launch)
  - **Subsequent Runs**: 3 minutes (optimistic timeout after initial setup)
- **Model Change Detection**: Automatically detects when model files are updated (via modification time comparison) and re-runs warmup to ensure optimal performance.

### Thread Pool Throttling

Scales thread pools with the host CPU instead of pinning every machine to the same counts (issue #25):

- `OMP_NUM_THREADS` / `MKL_NUM_THREADS` / `TBB_NUM_THREADS` / `OPENBLAS_NUM_THREADS` / `INTRA_OP_NUM_THREADS` — default to a CPU-derived budget clamped to `max(2, min(cores, 8))`. The packaged app derives it in the Electron main from LOGICAL cores and exports the resolved value to the worker (all sites follow one number); standalone worker runs derive physical-first via psutil. On SMT hosts with 5-15 logical cores the two paths can disagree until `OMSAT_NUM_THREADS` pins one value.
- `INTER_OP_NUM_THREADS=1` — deliberate constant: inter-op parallelism degrades single-stream latency for this workload
- `OMSAT_NUM_THREADS` — explicit override (positive integer); the Electron main exports the resolved value to the worker, so every config site agrees

### Progress Monitoring

Structured progress updates at key milestones:
- 10% - Initializing AI engine
- 20% - AI libraries imported
- 30% - Loading speech recognition model
- 40% - Processor loaded - compiling neural network
- 45% - OpenVINO kernel cache active
- 50% - Loading neural network
- 80% - Warming up engine
- 90% - Warming up inference engine
- 95% - Warmup complete (writes warmup-complete flag)
- 100% - Ready

### Warmup Flag Testing

Run Python unit tests for warmup flag functionality:
```bash
cd python
pytest test_warmup_flag.py -v
```

Tests cover:
- Warmup flag creation on successful warmup
- Migration from legacy 'warmup_completed' to 'warmup-complete' format
- Skipping warmup when flag exists and model is unchanged
- Rerunning warmup when model is updated after flag
- Retry logic on failure (up to 3 retries)
- Edge cases (model not loaded, flag path validation, etc.)

Run renderer integration tests:
```bash
cd src/renderer
npm test task-4.2-renderer-integration.test.tsx
```

Tests cover:
- Loading screen initial state and DOM visibility
- Loading screen exit on success (backend-ready event)
- Loading screen persistence on failure (error state)
- Loading screen retry button functionality
- Multiple status transitions (initializing → ready → error → ready)
- Event handler registration and cleanup

### OpenVINO Cache Management

- **Automatic Cache Validation**: Detects and removes corrupted cache files (zero-byte files, unreadable files) before each launch
- **Cache Location**: Electron-managed userData directory — `userData/hf_cache/ov_cache` (`%APPDATA%/OMSAT-C/hf_cache/ov_cache` on Windows); legacy fallback tier for pre-Electron-env installs: `%APPDATA%/radiology-electron/hf_cache/ov_cache`
- **Cleanup Benefits**: First run takes 5-15 minutes; subsequent runs are 10-30x faster after cache is established

### Audio Processing Improvements

- **Overlapping Windows**: Audio is decoded in 20-second windows every 18 seconds. Each window keeps only the words that start between the midpoints of its overlaps with its neighbours, so every word is decoded with context on both sides and emitted once. On the Corti medical-dictation set, the raw model on 8-second chunks scored 12.9% word error rate and the app as previously shipped (8-second chunks plus its old post-processing) 18.5%; with windows and the new formatting the app scores 8.0%. A draft of the pending window is shown about every 6 seconds so text still appears while you speak.
- **Vocabulary Regex Caching**: Pre-compiled regex patterns for vocabulary corrections to improve post-processing performance.

### User Recovery Options

- **Retry Button**: Loading screen includes a Retry button to manually restart the backend worker when errors occur
- **Manual Restart API**: `window.electronAPI.restartBackend()` IPC call for programmatic worker recovery

### Logging & Diagnostics

- **Structured Logging**: Main process logs to `userData/logs/main.log`, worker process logs to `userData/worker.log`
- **System Info Logging**: Worker logs detailed system information at startup (OS, Python version, CPU count, OpenVINO version, thread settings)
- **File-based Logging**: Enhanced error handling with both console and file output for crash diagnostics

### Startup Diagnostics

**Check Warmup Flag Status:**
```bash
# Check if warmup flag exists and its content
cat userData/warmup-complete

# Check flag file modification time
ls -l userData/warmup-complete

# Compare with model file modification times
ls -l data/models/medasr-openvino/openvino_model.xml
ls -l data/models/medasr-openvino/openvino_model.bin   # optional: absent in release builds
```

**Validate Migration:**
Check the main log for migration messages:
```bash
grep "migrated" userData/logs/main.log
grep "migration" userData/logs/main.log
```

**Common Issues:**

**Stale Warmup Flag:**
If you see "Model files newer than warmup flag" in logs:
```bash
# Delete the warmup flag to trigger fresh warmup
rm userData/warmup-complete
# Restart application
```

**Migration Failure:**
If migration logs show warnings:
```bash
# Check legacy directory for old warmup flags
# These are preserved for rollback safety
# If you want to clean them up, manually delete after confirming unified directory has the flag
```

### Performance Improvements (v1.0.9)

- **Warmup Skip on Subsequent Runs**: The app creates a flag file after successful warmup. Subsequent launches automatically skip the warmup step, saving 5-30 seconds. The flag file is stored in the user's app data folder (`OMSAT-C/warmup-complete`).
- **Audio Level Updates Throttled**: The audio level visualizer now updates at 10Hz (every 100ms) instead of approximately 4Hz, significantly reducing CPU usage during recording while maintaining smooth visual feedback.
- **Non-Blocking File I/O**: Temporary audio files are now written asynchronously, preventing UI freezes during recording on slower systems and improving overall responsiveness.
- **Thread Limits**: Added `OPENBLAS_NUM_THREADS=2` environment variable to match existing `OMP_NUM_THREADS` and `MKL_NUM_THREADS` limits, ensuring optimal CPU resource allocation and preventing thread contention.

These optimizations and reliability features work together to provide a stable, efficient experience for clinicians in busy environments.

## Usage

### Basic Transcription

1. Click the **Record** button to start audio capture
2. Speak clearly into your microphone
3. The transcription appears in real-time in the Transcription Panel
4. Click **Stop** to end the recording

### Vocabulary Management

Open Settings (gear button, or `Ctrl+,`) and go to Settings → Training & Vocabulary (turn on Training Mode there, or press `F2`). Select a term in Training Mode. With the keyboard, Tab to the transcript, use the arrow keys to move between terms, and press Enter to select one. **Apply once** changes only the selected occurrence. **Remember** shows the rule for future notes before saving it to `user_vocab.json` and applies the edit to the selected occurrence if it is still current. If the note changes, select the term again before editing that note.

### Keyboard Shortcuts

- `Space` - Toggle recording
- `Escape` - Stop recording; when idle, arms the New Session confirm (press again within 3s to clear — issue #18)
- `Ctrl+,` - Open settings

## API Documentation

### Electron API (Renderer Process)

All Electron APIs are exposed via `window.electronAPI` with namespaced `omsat:` channels.

#### Backend Control

**`restartBackend()`**
- **Returns:** `Promise<IpcResult<{ success: boolean }>>` — `{ success }` on acceptance or an IpcFailure envelope; check with `isIpcFailure` (issue #18)
- **Description:** Manually restarts the Python worker process
- **Use Case:** Recovery from worker errors, after model updates
- **Example:**
  ```typescript
  try {
    await window.electronAPI.restartBackend();
    console.log('Backend restarted successfully');
  } catch (error) {
    console.error('Failed to restart backend:', error);
  }
  ```

#### Audio Recording

**`startRecording()`**
- **Returns:** `Promise<void>`
- **Description:** Starts audio capture with high-pass filtering (user setting, 50-500 Hz, default 100 — issue #18); the renderer selects the input device itself via `navigator.mediaDevices`
- **Example:**
  ```typescript
  await window.electronAPI.startRecording();
  ```

**`stopRecording()`**
- **Returns:** `Promise<{ success: boolean }>`
- **Description:** Acknowledges the stop request and keeps the worker running; transcription arrives per audio chunk via `transcribeAudio` while recording
- **Example:**
  ```typescript
  await window.electronAPI.stopRecording();
  ```

#### Backend Status

**`getBackendInfo()`**
- **Returns:** `Promise<BackendInfo>`
- **Returns:** Object with `runtime`, `device`, `model`, `ready`, `status`, `message` fields
- **Example:**
  ```typescript
  const info = await window.electronAPI.getBackendInfo();
  console.log(`Ready: ${info.ready}, Model: ${info.model}`);
  ```

#### Transcription

**`transcribeAudio(audioBuffer: Uint8Array, keepRange: KeepRange): Promise<InferenceResult>`**
- **Parameters:** `audioBuffer` as WAV-encoded Uint8Array; `keepRange` (`{ keepFromS, keepToS }`, required) is the part of the window to keep, `keepToS: null` meaning the end
- **Returns:** `Promise<InferenceResult>` with optional `text`, `confidence`, `latency_ms`, or `error`
- **Example:**
  ```typescript
  const result = await window.electronAPI.transcribeAudio(audioBuffer, { keepFromS: 0, keepToS: null });
  if (result.text) {
    console.log(`Transcribed: ${result.text}`);
  }
  ```

#### Vocabulary Management

**`addVocabularyTerm(spoken: string, correct: string): Promise<IpcResult<true>>`**
- **Parameters:** `spoken` (wrong term), `correct` (right term)
- **Description:** Adds custom vocabulary correction; returns `true` or an IpcFailure envelope — check with `isIpcFailure` (issue #18)

**`deleteVocabularyTerm(spoken: string): Promise<IpcResult<boolean>>`**
- **Parameters:** `spoken` (wrong term to remove)
- **Description:** Removes vocabulary correction; `true` deleted, `false` not found, or an IpcFailure envelope (issue #18)

**`getVocabularyTerms(): Promise<IpcResult<VocabularyData>>`**
- **Returns:** Object with `version` and `corrections` dictionary, or an IpcFailure envelope / a payload carrying `error` — check before trusting `corrections` (issue #18)

### Event Listeners

**`on(event: string, callback: (event, ...args) => void): () => void`**

Valid event channels (the only ones the main process emits; audio levels are computed renderer-side from WebAudio):
- `backend-status` - Backend status updates
- `backend-progress` - Progress updates with percent and message

**Example:**
```typescript
const unsubscribe = window.electronAPI.on('backend-progress', (event, data) => {
  console.log(`Progress: ${data.percent}% - ${data.message}`);
});
// ...later, stop listening (there is no off(): the returned function is the only way)
unsubscribe();
```

## Troubleshooting

### Worker Fails to Start

**Check Python Worker Log:**
```bash
cat worker.log
```

**Ensure Python Dependencies Are Installed:**
```bash
cd python
pip install -r requirements.txt --upgrade
```

**Check System Information:**
- Verify CPU support (x86-64 with SSE4.2 recommended)
- Check available RAM (minimum 8 GB, 16 GB recommended)
- Ensure Python 3.10+ is installed

**First-Run Considerations:**
- First launch may take 10-35 minutes for AI engine compilation (depending on hardware)
- Subsequent launches are much faster after warmup completes
- Monitor progress through the Loading Screen
- **Context-Aware Messages**: If startup exceeds timeout, you'll see different guidance:
  - First-run: "Close and reopen the app — compilation will resume where it left off"
  - Recovery: "Close and reopen the app to start fresh"

### Application Freezes or Hangs

**Check Logs:**
```bash
# Main process logs
cat userData/logs/main.log

# Worker process logs
cat userData/worker.log
```

**Restart the Backend:**
- Click the **Retry** button on the Loading Screen when errors occur
- Use the `restartBackend()` API programmatically:
  ```typescript
  await window.electronAPI.restartBackend();
  ```

### Audio Not Capturing

Verify microphone permissions in your OS settings. The app requires microphone access for audio capture. Windows is the supported platform.

**Windows:**
- Windows 11: Windows Settings → Privacy & security → Microphone
- Windows 10: Windows Settings → Privacy → Microphone
- Ensure the microphone access setting for apps is ON

### Model Loading Errors

Ensure the MedASR model files are in the correct location:
- Primary backend (sherpa-onnx): `data/models/medasr-onnx/` (`model.int8.onnx`, `tokens.txt`)
- Optional OpenVINO backend: `data/models/medasr-openvino/` (`openvino_model.xml` ships; `openvino_model.bin` is optional and not shipped in release builds, so the OpenVINO backend is unavailable without it)

A missing model in an installed app is a repair/reinstall situation: the installed app is offline by construction and never downloads models. Restore missing model binaries on the build machine (or reinstall the application):

```bash
npm run fetch-assets -- --from <provisioned-dir>
```

### High CPU Usage During Startup

**Cause:** First-run JIT compilation and OpenVINO kernel compilation

**Solution:** Wait for the initial warmup to complete. Subsequent launches will use cached kernels.

**Forcing Model Reload:**
- Delete the warmup completion flag: `userData/warmup-complete`
- Restart the application to force complete model reload

**OpenVINO Cache Issues:**
- Check if cache is writable: `userData/hf_cache/ov_cache/` (`%APPDATA%/OMSAT-C/hf_cache/ov_cache` in the installed app)
- Application automatically cleans corrupted cache files
- Delete cache directory manually if persistent issues:
  ```bash
  rm -rf userData/hf_cache/ov_cache/
  ```

## Testing

Run Python unit tests:
```bash
cd python
python test_inference.py
```

Tests cover:
- User vocabulary application
- Abbreviation expansion
- Error handling

## Contributing

Contributions are welcome! Please follow these guidelines:

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

MIT License - See LICENSE file for details.

## Support

For issues, questions, or contributions:
- GitHub Issues: [https://github.com/your-org/omsat-c/issues](https://github.com/your-org/omsat-c/issues)
- Documentation: [https://github.com/your-org/omsat-c/wiki](https://github.com/your-org/omsat-c/wiki)

## Recent Changes

### v1.0.11
**Packaged Startup Reliability**
- ✨ Unified startup-state directory for warmup flags (Electron and Python share single location)
- ✨ Phase 1: Automatic migration from legacy startup state to unified directory (rollback-safe)
- ✨ Backend readiness based on true warmup completion (validation checks: existence, content, freshness)
- ✨ First-run classification validates warmup flag freshness vs model file modification times
- ✨ Context-aware timeout/failure messaging (different guidance for first-run vs recovery)
- ✨ Added Python tests for warmup flag creation/migration/test_warmup_flag.py
- ✨ Added renderer integration tests for loading-screen transitions (task-4.2-renderer-integration.test.tsx)
- ✨ Enhanced app_data_dir validation with path traversal and security checks
- 📝 Documentation updated: unified directory structure, migration behavior, warmup flag debugging

### v1.0.10
**Reliability & Process Management**
- ✨ Added worker process tree killing (kills parent + OpenVINO JIT workers)
- ✨ Implemented cross-session PID cleanup with worker.pid tracking
- ✨ Added first-run detection with dynamic timeouts (35 min first, 3 min subsequent)
- ✨ Implemented model change detection via mtime comparison
- ✨ Added OpenVINO cache validation and cleanup on startup
- ✨ Structured system info logging (OS, Python, CPU, OpenVINO, thread settings)
- ✨ Added PROGRESS messages at 10,20,30,40,45,50,80,90,95,100 percent
- ✨ Increased audio chunk interval to 8 seconds for better context capture
- ✨ Implemented vocabulary regex caching for improved performance
- ✨ Added retry button in LoadingScreen for manual recovery
- ✨ Added restartBackend API for programmatic worker recovery
- 🐛 Fixed: OpenVINO cache now validated and cleaned on startup

### v1.0.9
**Performance Optimizations**
- ⚡ Warmup skip on subsequent runs (saves 5-30 seconds)
- ⚡ Audio level updates throttled to 10Hz (reduced CPU usage)
- ⚡ Non-blocking file I/O for temporary audio files
- ⚡ Thread limits for CPU saturation prevention

## Environment Variables

### Python Worker Environment Variables

The Python worker respects these environment variables:

- `LOG_LEVEL` - Logging verbosity (default: INFO)
- `INFERENCE_BACKEND` - Inference backend selection: `sherpa` (default; sherpa-onnx MedASR) or `openvino` (OpenVINO LASR-CTC secondary; requires the optional `openvino_model.bin`, which release builds do not ship. The worker falls back to it when sherpa-onnx is missing only if those weights are present, emitting `backend-changed`)
- `OMP_NUM_THREADS` - OpenMP thread pool size (default: CPU-derived, `max(2, min(cores, 8))`)
- `MKL_NUM_THREADS` - Intel MKL thread pool size (default: same derived budget)
- `TBB_NUM_THREADS` - Intel TBB thread pool size (default: same derived budget)
- `OPENBLAS_NUM_THREADS` - OpenBLAS thread pool size (default: same derived budget)
- `INTRA_OP_NUM_THREADS` - ONNX Runtime intra-op threads (default: same derived budget)
- `OMSAT_NUM_THREADS` - explicit thread-budget override (positive integer; blank/invalid falls back to the derivation)
- `INTER_OP_NUM_THREADS` - ONNX Runtime inter-op threads (default: 1, deliberate)
- `KMP_DUPLICATE_LIB_OK` - MKL duplicate library flag (default: TRUE)
- `TRANSFORMERS_OFFLINE` - Disable online mode (default: 1)
- `HF_HUB_OFFLINE` - Disable Hugging Face hub (default: 1)

### Electron Main Process Environment Variables

- `LOG_LEVEL` - Same as Python worker (affects both processes)

---

## Documentation Summary

### Key Changes in v1.0.11

**Unified Startup Architecture:**
- Electron and Python now share a single `warmup-complete` flag directory
- Flag location is determined by validated `ELECTRON_USER_DATA_PATH` environment variable
- Automatic migration from legacy paths to unified directory (rollback-safe)

**Enhanced Validation:**
- Backend readiness requires three validation checks (not just existence)
- Flag must have non-empty content (protects against corrupted writes)
- Flag must be newer than model files (detects stale warmup state)
- First-run vs recovery scenarios receive context-aware error messages

**Testing Coverage:**
- Python tests: 933 lines covering flag creation, migration, skip logic, retries
- Renderer tests: 362 lines covering loading screen transitions, event handling

**Migration Safety:**
- Legacy warmup flags are preserved (not deleted) after migration
- Allows safe rollback to older versions
- Migration logs success/failure for audit purposes

### Architecture Updates

**Before:**
- Separate flag file locations for Electron and Python
- Reliance on worker process existence to determine readiness
- Simple existence check for first-run detection

**After:**
- Single unified directory for all startup state
- True warmup completion validation (existence + content + freshness)
- Sophisticated first-run detection with model file mtime comparison

### Performance Impact

**First Launch:**
- Same behavior as v1.0.10 (35 min timeout, full warmup)
- No performance regression

**Subsequent Launches:**
- Same warmup skip behavior (3 min timeout)
- Faster if flag is valid (backend ready immediately)

**Recovery Scenarios:**
- More accurate detection of stale warmup state
- Prevents premature backend failures
- Better user guidance on recovery

---

**OMSAT-C** - Secure, private medical transcription for clinical environments.
