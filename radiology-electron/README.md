# OMSAT-C

**Operational Medicine Speech and Transcription - Clinical**

An offline-capable, secure medical transcription application built with Electron and Python (Whisper + OpenVINO), designed for clinical environments where privacy, security, and reliability are paramount.

## Features

- **Offline-First Architecture**: Full transcription capabilities without internet connectivity
- **OpenVINO-Optimized Whisper**: Intel-optimized inference for efficient CPU/GPU usage
- **Real-Time Audio Processing**: Live transcription with streaming audio capture
- **User Vocabulary Management**: Custom medical terminology and abbreviation expansion
- **Secure Data Handling**: Local-only processing with no cloud data transmission
- **Cross-Platform Support**: Windows, macOS, and Linux builds available

## Architecture

### Frontend
- **Electron 34**: Desktop application framework
- **React 18**: UI component library with hooks
- **Vite 6**: Fast build tool and dev server
- **Zustand 5**: Lightweight state management with persistence
- **Tailwind CSS**: Utility-first CSS framework
- **TypeScript**: Type-safe development

### Backend
- **Python Worker Process**: Isolated inference backend
- **OpenVINO 2024.0**: Intel's inference runtime
- **Optimum-Intel**: OpenVINO optimization library
- **Whisper Model**: OpenAI's speech recognition model (OpenVINO-optimized)
- **SoundFile**: Audio I/O handling
- **SciPy**: Signal processing and resampling

### IPC Communication
- **Secure contextBridge**: Namespaced channel isolation (`omsat:` prefix)
- **Type-Safe Handlers**: Runtime validation on all IPC messages
- **Error Propagation**: Structured error responses with codes
- **Worker Health Monitoring**: Automatic restart with exponential backoff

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
- `openvino==2024.0` - Intel OpenVINO inference runtime
- `librosa==0.10.0` - Audio processing library
- `numpy==1.24.0` - Numerical computing
- `soundfile==0.12.0` - Audio file I/O
- `pyctcdecode==0.5.0` - CTC decoding for speech recognition

### 4. Download Whisper Model

Place the OpenVINO-optimized Whisper model in the `data/models/` directory. The worker expects the model in OpenVINO IR format (`.xml` and `.bin` files).

## Development

### Start Development Server

```bash
npm run dev
```

This launches:
1. Electron with hot-reload enabled
2. Vite dev server for React frontend
3. Python worker process for inference

### Project Configuration

- **TypeScript**: `tsconfig.json`, `tsconfig.node.json`, `tsconfig.web.json`
- **Vite**: `electron.vite.config.ts`
- **Tailwind**: `tailwind.config.js`
- **PostCSS**: `postcss.config.js`

### Logging

The application uses Winston for logging with configurable levels. Set the `LOG_LEVEL` environment variable:

```bash
# Windows (PowerShell)
$env:LOG_LEVEL="debug"

# Linux/macOS
export LOG_LEVEL=debug
```

## Building

### Windows

```bash
npm run build:win
```

Output: `release/1.0.0/OMSAT-C-Windows-1.0.0-Setup.exe`

### macOS

```bash
npm run build:mac
```

Output: `release/1.0.0/OMSAT-C-Mac-1.0.0-Installer.dmg`

### Linux

```bash
npm run build:linux
```

Output: `release/1.0.0/OMSAT-C-Linux-1.0.0.AppImage`

### Build Configuration

Build settings are defined in `electron-builder.yml`:
- **App ID**: `com.omsat.clinical`
- **Product Name**: `OMSAT-C`
- **ASAR**: Enabled (archives application code)
- **Output Directory**: `release/${version}/`
- **Extra Resources**: Python worker and data files bundled automatically

## Security Features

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

### 6. Secure IPC Communication
- `contextBridge` exposes only necessary APIs
- `omsat:` namespaced channels prevent confusion
- Structured error responses with codes
- Worker health monitoring with automatic restart

## Performance Improvements

### v1.0.9 Optimization Highlights

The application has been optimized for faster startup times, lower CPU usage, and smoother user experience.

- **Warmup Skip on Subsequent Runs**: The app creates a flag file after successful warmup. Subsequent launches automatically skip the warmup step, saving 5-30 seconds. The flag file is stored in the user's app data folder (`OMSAT-C/warmup-complete`).

- **Audio Level Updates Throttled**: The audio level visualizer now updates at 10Hz (every 100ms) instead of approximately 4Hz, significantly reducing CPU usage during recording while maintaining smooth visual feedback.

- **Non-Blocking File I/O**: Temporary audio files are now written asynchronously, preventing UI freezes during recording on slower systems and improving overall responsiveness.

- **Thread Limits**: Added `OPENBLAS_NUM_THREADS=1` environment variable to match existing `OMP_NUM_THREADS` and `MKL_NUM_THREADS` limits, ensuring optimal CPU resource allocation and preventing thread contention.

These optimizations work together to provide a snappier, more efficient experience for clinicians in busy environments.

## Usage

### Basic Transcription

1. Click the **Record** button to start audio capture
2. Speak clearly into your microphone
3. The transcription appears in real-time in the Transcription Panel
4. Click **Stop** to end the recording

### Vocabulary Management

Access the **Settings Panel** to:
- Add custom medical terms and corrections
- Manage abbreviation expansions
- Import/export vocabulary files (JSON format)

### Keyboard Shortcuts

- `Space` - Toggle recording
- `Escape` - Stop recording and clear
- `Ctrl+,` (Win/Linux) / `Cmd+,` (Mac) - Open settings

## Troubleshooting

### Worker Fails to Start

Check the Python worker log in `worker.log`:
```bash
cat worker.log
```

Ensure Python dependencies are installed:
```bash
cd python
pip install -r requirements.txt --upgrade
```

### Audio Not Capturing

Verify microphone permissions in your OS settings. The app requires microphone access for audio capture.

### Model Loading Errors

Ensure the Whisper model files are in the correct location:
- Expected path: `data/models/whisper-openvino/`
- Required files: `model.xml`, `model.bin`

## Testing

Run Python unit tests:
```bash
cd python
python test_inference.py
```

Tests cover:
- Transcript overlap stitching logic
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

---

**OMSAT-C** - Secure, private medical transcription for clinical environments.
