# Context: OMSAT-C (Operational Medicine Speech and Transcription - Clinical)
Swarm: paid

## Summary
OMSAT-C is an Electron-based medical speech-to-text application using OpenVINO + Whisper for inference via a Python worker process. Fully air-gapped — bundles a portable Python runtime with all ML dependencies, zero internet required.

## Tech Stack
- **Frontend**: Electron 34, React 18, Vite 6, Zustand, TypeScript, Tailwind CSS
- **Backend**: Python 3.13 worker with OpenVINO-optimized Whisper (Johnyquest7/whisper-small-finetuned-medical3)
- **Audio**: Web Audio API with 8-second chunking, 16kHz sample rate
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
- Version strategy: increment package.json version for each hotfix build (currently v1.0.6).
- CRITICAL CODER WARNING: Never allow coder to rewrite entire files — always use Edit tool for targeted changes.
- Process tree killing: Use killWorkerTree() with PID validation before taskkill to prevent killing wrong processes.
- First-run detection: warmup-complete flag written ONLY after successful warmup; model mtime check invalidates flag if model updated.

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

## Phase Metrics (OMSAT-C Reliability Implementation)
| Metric | Value |
|--------|-------|
| total_tool_calls | ~30 |
| coder_revisions | 2 (1 for killWorkerTree PID validation, 1 for PROGRESS format) |
| reviewer_rejections | 2 (Phase 1 security fix, Phase 3 format fix) |
| test_failures | 0 |
| security_findings | 0 |
| integration_issues | 0 |
| task_count | 19 |
| task_complexity | HIGH (process management, cross-session cleanup, IPC) |

## Version History
| Version | Commit | Description |
|---------|--------|-------------|
| 1.0.0 | various | Initial release with rebranding |
| 1.0.1 | 3a2e9b9 | Permission hotfix (HF_HOME, remove file logging) |
| 1.0.2 | d9a4ab9 | Intel hybrid architecture fix (OpenVINO/MKL) |
| 1.0.3 | 7f938de | Bundle portable Python runtime (air-gapped) |
| 1.0.4 | 28b6fa1 | Installer progress feedback (custom NSIS warning page) |
| 1.0.5 | 52cb9c3 | Production stability: 20-min startup timeout, thread limits, cache recovery, atomic pyvenv, error diagnostics |
| 1.0.6 | (this implementation) | Reliability & Performance: process tree killing, PID tracking, -u flag, adaptive timeout, warmup mtime, regex cache, retry button |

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
- Safe timeout for first run: 35 minutes (isFirstRun() ? 2100000 : 180000)
- On timeout: MUST disable restart (shouldRestartWorker=false) to prevent compounding resource pressure

### Implementation Learnings (Phase 2)
- Python stderr fully buffered when piped - use -u flag + PYTHONUNBUFFERED=1
- OpenVINO JIT spawns 8-12 worker threads - must use COMPILATION_NUM_THREADS=2
- taskkill only kills direct child - need killWorkerTree() for process tree
- PID reuse on Windows - verify PID before killing (process.kill(pid, 0))
- PROGRESS messages must match parser regex: "PROGRESS:\s*(\d+)\|(.+)"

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
| read | 409 | 409 | 0 | 14ms |
| edit | 238 | 238 | 0 | 1672ms |
| bash | 197 | 197 | 0 | 3333ms |
| grep | 108 | 108 | 0 | 61ms |
| task | 69 | 69 | 0 | 194874ms |
| write | 68 | 68 | 0 | 1733ms |
| glob | 50 | 50 | 0 | 29ms |
| lint | 40 | 40 | 0 | 2600ms |
| retrieve_summary | 18 | 18 | 0 | 9ms |
| secretscan | 8 | 8 | 0 | 11827ms |
| test_runner | 5 | 5 | 0 | 1ms |
| todowrite | 4 | 4 | 0 | 3ms |
| diff | 3 | 3 | 0 | 9ms |
| invalid | 2 | 2 | 0 | 5ms |
| checkpoint | 1 | 1 | 0 | 54ms |
| complexity_hotspots | 1 | 1 | 0 | 34ms |
| imports | 1 | 1 | 0 | 2ms |
| todo_extract | 1 | 1 | 0 | 2ms |
