# Context: OMSAT-C Code Review
Swarm: paid

## Summary
OMSAT-C (Operational Medicine Speech and Transcription - Clinical) is an Electron-based medical speech-to-text application using OpenVINO + Whisper for inference via a Python worker process.

## Tech Stack
- **Frontend**: Electron 34, React 18, Vite 6, Zustand, TypeScript, Tailwind CSS
- **Backend**: Python worker with OpenVINO-optimized Whisper (Johnyquest7/whisper-small-finetuned-medical3)
- **Audio**: Web Audio API with 5-second chunking, 16kHz sample rate
- **State**: Zustand with persist middleware
- **IPC**: contextBridge for secure renderer-main communication

## Architecture
- Main process spawns Python worker at startup
- Python loads model, runs warmup, listens for transcription requests via stdin/stdout
- Renderer captures audio via Web Audio API, sends to main via IPC
- Main writes temp WAV, sends path to Python, returns transcription

## Decisions
- Hotfix target: restore backend startup in packaged release before additional feature work.
- Implementation strategy: harden `getPythonExecutable()` and worker startup diagnostics to avoid silent spawn failures in production.
- Safety strategy: preserve current dev behavior and add explicit release-path validation with actionable error logs.

## SME Cache
### windows/electron packaging
- Production should prefer deterministic interpreter/model resolution from `process.resourcesPath`.
- Startup must validate interpreter/script/model paths before spawn and log explicit failure reasons.
- Release checks should verify bundled runtime/assets are present in final `resources/` output.

## Current Hotfix Signals
- User-facing regression: "Backend failed to start" in new release splash screen.
- Explorer findings: production path expects `resources/python/python.exe`; packaged output may not contain expected executable in failing build.
- Explorer findings: release resource assumptions around model paths need runtime validation and better diagnostics.

## Duplicate Codebase Issue
**CRITICAL**: Two parallel implementations exist:
1. `radiology-electron/` - Active, maintained version (Electron)
2. `src/` - Orphaned duplicate with different IPC channel names
3. `radiology-transcriber/` - Old Tauri-based version (deprecated)

The `src/` directory contains outdated code that is NOT used by the build but could cause confusion.

## Documentation

### Electron/TypeScript
- IPC handlers use strict types (Phase 2.1)
- Python worker restart logic uses exponential backoff (Phase 2.2)
- `mainWindow` nulled on close event (Phase 2.5)
- Preload exposes minimal API correctly via contextBridge
- IPC channels namespaced with 'omsat:' prefix (Phase 3)
- Audio device error handling exposed to UI (Phase 3)

### Documentation
- README.md created with comprehensive setup/build instructions

### Security
- CSP has `unsafe-inline` for scripts - removed in Phase 1
- Temp files use userData (verified)
- Audio buffer validation added (Phase 2.7)
- Vocabulary terms need server-side validation (already have 100 char limit)

### Python
- `torch.no_grad()` added around inference (Phase 2.3)
- Vocabulary application handles multiple terms (Phase 2.4)
- Error responses include standardized codes (Phase 2.8)
- Missing type hints throughout (Phase 3.1)
- Logging configured via LOG_LEVEL env var (default INFO) (Phase 3)
- Health check endpoint (action='status') added (Phase 3)
- Real confidence calculation implemented (greedy/beam search) (Phase 3)
- Decoding mode support added (greedy=1, beam=5) (Phase 3)
- Overlap stitching improved (case-insensitive, punctuation handling) (Phase 3)

## File Map
- `radiology-electron/README.md` - Documentation
- `radiology-electron/src/main/index.ts` - Main process, IPC handlers
- `radiology-electron/src/preload/index.ts` - contextBridge API
- `radiology-electron/src/renderer/src/App.tsx` - Root component
- `radiology-electron/src/renderer/src/stores/appStore.ts` - Zustand state
- `radiology-electron/src/renderer/src/hooks/useAudioRecorder.ts` - Audio capture
- `radiology-electron/src/renderer/src/hooks/useAudioDevices.ts` - Audio device management
- `radiology-electron/python/inference_worker.py` - Model loading and inference
- `radiology-electron/src/renderer/index.html` - CSP header

## Key Findings Summary
- 2 CRITICAL issues (duplicate codebase, CSP vulnerability) - FIXED
- 8 MAJOR issues (type safety, error handling, performance) - FIXED
- 15 MINOR issues (code quality, enhancements) - FIXED
- Phase 4 (Code Quality) - COMPLETE
- Phase 5 (Final Verification) - COMPLETE

## Patterns
- IPC: Request/Response with typed interfaces
- Worker: Spawned process with stdin/stdout communication
- Validation: WAV header check for audio, regex for vocabulary
- Error Handling: JSON responses with "code" field

## Agent Activity

| Tool | Calls | Success | Failed | Avg Duration |
|------|-------|---------|--------|--------------|
| read | 292 | 292 | 0 | 10ms |
| bash | 101 | 101 | 0 | 6166ms |
| edit | 81 | 81 | 0 | 1334ms |
| task | 36 | 36 | 0 | 137702ms |
| glob | 19 | 19 | 0 | 43ms |
| retrieve_summary | 18 | 18 | 0 | 3ms |
| grep | 18 | 18 | 0 | 123ms |
| lint | 16 | 16 | 0 | 2310ms |
| write | 11 | 11 | 0 | 802ms |
| todowrite | 10 | 10 | 0 | 7ms |
| test_runner | 8 | 8 | 0 | 1ms |
| imports | 8 | 8 | 0 | 2ms |
| secretscan | 7 | 7 | 0 | 66ms |
| todo_extract | 5 | 5 | 0 | 4ms |
| checkpoint | 4 | 4 | 0 | 23ms |
| diff | 4 | 4 | 0 | 9ms |
| invalid | 2 | 2 | 0 | 2ms |
| complexity_hotspots | 1 | 1 | 0 | 27ms |
