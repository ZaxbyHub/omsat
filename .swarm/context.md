# Context: OMSAT-C (Operational Medicine Speech and Transcription - Clinical)
Swarm: paid

## Summary
OMSAT-C is an Electron-based medical speech-to-text application using OpenVINO + Whisper for inference via a Python worker process. Fully air-gapped — bundles a portable Python runtime with all ML dependencies, zero internet required.

## Tech Stack
- **Frontend**: Electron 34, React 18, Vite 6, Zustand, TypeScript, Tailwind CSS
- **Backend**: Python 3.13 worker with OpenVINO-optimized Whisper (Johnyquest7/whisper-small-finetuned-medical3)
- **Audio**: Web Audio API with 5-second chunking, 16kHz sample rate
- **State**: Zustand with persist middleware
- **IPC**: contextBridge for secure renderer-main communication
- **Installer**: electron-builder 25.1.8 with custom NSIS hooks
- **Python Runtime**: Portable venv bundled via bundle-python.js (~836 MB)

## Architecture
- Main process spawns Python worker at startup from bundled portable venv
- Python loads model, runs warmup, listens for transcription requests via stdin/stdout
- Renderer captures audio via Web Audio API, sends to main via IPC
- Main writes temp WAV, sends path to Python, returns transcription
- Portable venv uses patchPyvenvCfg() at runtime for path portability

## Decisions
- Air-gapped deployment: bundle portable Python venv with all ML dependencies — no internet required.
- Python venv portability: copy DLLs (python313.dll, python3.dll, vcruntime140*.dll), stdlib, and extension modules into venv; patch pyvenv.cfg at runtime.
- Dependency pinning: all 9 Python packages pinned to exact versions (numpy==2.2.6, torch==2.9.1 CPU-only, transformers==4.46.0, etc.).
- Installer UX: custom NSIS hooks warn users about 5-15 min install time.
- Version strategy: increment package.json version for each hotfix build (currently v1.0.5).
- CRITICAL CODER WARNING: Never allow coder to rewrite entire files — always use Edit tool for targeted changes.

## Phase 4 Bugs (RESOLVED in v1.0.5)
- ~~CRITICAL: "python not found" after abrupt reboot~~ — Root cause: 5-min startup timeout killed worker during legitimate first-run JIT; repeated restarts compounded resource pressure. FIXED: timeout extended to 20 min, restart disabled on timeout.
- ~~CRITICAL: First-run resource exhaustion (Task Manager crash)~~ — Root cause: OpenVINO JIT compilation used all CPU cores with no thread limit. FIXED: COMPILATION_NUM_THREADS, NUM_STREAMS, CPU_THREADS_NUM added to ov_config.

## Duplicate Codebase Issue
**NOTED**: Two parallel implementations exist:
1. `radiology-electron/` — Active, maintained version (Electron)
2. `src/` — Orphaned duplicate (not used by build)
3. `radiology-transcriber/` — Old Tauri-based version (deprecated)

## File Map
- `radiology-electron/src/main/index.ts` — Main process, getPythonExecutable(), patchPyvenvCfg()
- `radiology-electron/src/preload/index.ts` — contextBridge API
- `radiology-electron/src/renderer/src/App.tsx` — Root component
- `radiology-electron/src/renderer/src/stores/appStore.ts` — Zustand state
- `radiology-electron/python/inference_worker.py` — Model loading and inference (946 lines)
- `radiology-electron/python/requirements.txt` — 9 pinned Python dependencies
- `radiology-electron/scripts/bundle-python.js` — Build script for portable Python venv (326 lines)
- `radiology-electron/scripts/verify-backend-assets.js` — Asset validation (12 assets)
- `radiology-electron/build/installer.nsh` — Custom NSIS installer hooks (99 lines)
- `radiology-electron/electron-builder.yml` — Build config with NSIS include

## Patterns
- IPC: Request/Response with typed interfaces, 'omsat:' channel prefix
- Worker: Spawned process with stdin/stdout JSON communication
- Validation: WAV header check for audio, regex for vocabulary
- Error Handling: JSON responses with "code" field
- Python venv: Portable with runtime pyvenv.cfg patching

## Phase Metrics
| Metric | Value |
|--------|-------|
| total_tool_calls | 0 |
| coder_revisions | 0 |
| reviewer_rejections | 0 |
| test_failures | 0 |
| security_findings | 0 |
| integration_issues | 0 |
| task_count | 0 |
| task_complexity | N/A |

## SME Cache
### OpenVINO Thread Management (openvino==2025.4.0)
- PERFORMANCE_HINT:"LATENCY" is correct for single-request real-time speech
- COMPILATION_NUM_THREADS:"2" limits first-run JIT on 4-6 core i5 (prevents saturation)
- INFERENCE_NUM_THREADS:"2" + CPU_THREADS_NUM:"2" (synonym, backward compat) cap inference threads
- NUM_STREAMS:"1" prevents extra parallel streams for single-request pipelines
- CPU_BIND_CORE_LIST: avoid — too hardware-topology-specific
- OpenVINO CACHE_DIR is non-atomically written; validate for zero-byte files before use

### Worker Startup Timing
- First-run OpenVINO JIT on 10th gen i5 (4-6 core): 5-10 minutes
- Subsequent runs (cache warm): <60 seconds
- Safe timeout for first run: 20 minutes (WORKER_STARTUP_TIMEOUT_MS=1200000)
- On timeout: MUST disable restart (shouldRestartWorker=false) to prevent compounding resource pressure

## Version History
| Version | Commit | Description |
|---------|--------|-------------|
| 1.0.0 | various | Initial release with rebranding |
| 1.0.1 | 3a2e9b9 | Permission hotfix (HF_HOME, remove file logging) |
| 1.0.2 | d9a4ab9 | Intel hybrid architecture fix (OpenVINO/MKL) |
| 1.0.3 | 7f938de | Bundle portable Python runtime (air-gapped) |
| 1.0.4 | 28b6fa1 | Installer progress feedback (custom NSIS warning page) |
| 1.0.5 | 52cb9c3 | Production stability: 20-min startup timeout, thread limits, cache recovery, atomic pyvenv, error diagnostics |

## Agent Activity

| Tool | Calls | Success | Failed | Avg Duration |
|------|-------|---------|--------|--------------|
| retrieve_summary | 517 | 517 | 0 | 2ms |
| read | 494 | 494 | 0 | 10ms |
| bash | 199 | 199 | 0 | 4031ms |
| grep | 123 | 123 | 0 | 110ms |
| glob | 79 | 79 | 0 | 41ms |
| edit | 72 | 72 | 0 | 814ms |
| task | 67 | 67 | 0 | 174377ms |
| write | 29 | 29 | 0 | 1379ms |
| lint | 23 | 23 | 0 | 2317ms |
| test_runner | 20 | 20 | 0 | 1ms |
| apply_patch | 16 | 16 | 0 | 38ms |
| todowrite | 13 | 13 | 0 | 4ms |
| imports | 11 | 11 | 0 | 22ms |
| secretscan | 10 | 10 | 0 | 10ms |
| diff | 8 | 8 | 0 | 7ms |
| checkpoint | 3 | 3 | 0 | 12ms |
| invalid | 3 | 3 | 0 | 2ms |
| evidence_check | 1 | 1 | 0 | 1ms |
