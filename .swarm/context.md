# Context: OMSAT-C (Operational Medicine Speech and Transcription - Clinical)
Swarm: lowtier
Identity: lowtier_architect

## Summary
OMSAT-C is an Electron-based medical speech-to-text application using OpenVINO + Whisper for inference via a Python worker process. Fully air-gapped — bundles a portable Python runtime with all ML dependencies, zero internet required.

**Current Focus: Phase 5 Performance Optimization (10th-gen i5 / 16 GB / no GPU/NPU)**
- Phase 5.1 (caching & warmup): COMPLETE - QA gates passed, reviewer approved
- Phase 5.2 (buffer pool & decoder): COMPLETE - QA gates passed, reviewer approved, tests passing
- Phase 5.3 (OV profiling & tuning): COMPLETE - QA gates passed, lowtier_reviewer approved (LOW risk), all tests passing
- Phase 5.4 (UI responsiveness): COMPLETE - QA gates passed, lowtier_reviewer approved (LOW risk), all tests passing
- Phase 5.5-5.6 remaining, then Phase 6 deployment

## Status
- Phase 4 tasks are committed; the plan now shows Phase 5 → Phase 6 as the next workstream, and the opencode todo list should reflect that updated status.
- No active users exist yet, and there is no hard deadline — the current releases are for internal testing only.
- Deployment is Windows-only for this rollout, with a future port (iOS/Android) noted for later phases.
- Implementation work must remain idle until the Phase 5/6 plan passes the critic gate.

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

## Current Architecture (Pre-Optimization)
- Renderer: Uses ScriptProcessorNode for audio capture (deprecated, causes CPU contention)
- IPC: Sends WAV file paths to main process via IPC
- Main: Writes temp WAV to disk, sends path to worker
- Worker: Loads WAV from disk, decodes, runs inference
- Post-processing: O(n²) vocab replacement, O(n²) transcript stitching

## Performance Baseline Targets
- Target: 10th-gen Intel i5, 4C/8T, 16 GB RAM, no GPU/NPU
- Goal: Stable real-time capture + near-immediate processing start
- First-run dead time: Must show compile progress (no "silent stall")
- Warm run: <60 seconds to READY
- End-to-end latency: < chunk interval (8s) for p95/p99

## Decisions
- Air-gapped deployment: bundle portable Python venv with all ML dependencies — no internet required.
- Python venv portability: copy DLLs (python313.dll, python3.dll, vcruntime140*.dll), stdlib, and extension modules into venv; patch pyvenv.cfg at runtime.
- Dependency pinning: all 9 Python packages pinned to exact versions (numpy==2.2.6, torch==2.9.1 CPU-only, transformers==4.46.0, etc.).
- Installer UX: custom NSIS hooks warn users about 5-15 min install time.
- Version strategy: increment package.json version for each hotfix build (currently v1.0.6).
- CRITICAL CODER WARNING: Never allow coder to rewrite entire files — always use Edit tool for targeted changes.
- Process tree killing: Use killWorkerTree() with PID validation before taskkill to prevent killing wrong processes.
- First-run detection: warmup-complete flag written ONLY after successful warmup; model mtime check invalidates flag if model updated.
- Implementation must wait for critic-approved plan before any Phase 5 or Phase 6 code work begins.
- Option A sequencing: complete Phase 5 before Phase 6 so that release automation (v1.0.15) can bundle the performance improvements.
- Code signing is deferred for now; Phase 6 will document requirements but proceed without a signing certificate.
- Windows-only deployment for Phase 6, with portability plans (iOS/Android) deferred to a later phase.

## Phase 4 Bugs (RESOLVED in v1.0.5)
- ~~CRITICAL: "python not found" after abrupt reboot~~ — Root cause: 5-min startup timeout killed worker during legitimate first-run JIT; repeated restarts compounded resource pressure. FIXED: timeout extended to 20 min, restart disabled on timeout.
- ~~CRITICAL: First-run resource exhaustion (Task Manager crash)~~ — Root cause: OpenVINO JIT compilation used all CPU cores with no thread limit. FIXED: COMPILATION_NUM_THREADS, NUM_STREAMS, CPU_THREADS_NUM added to ov_config.

## Duplicate Codebase Issue
**NOTED**: Two parallel implementations exist:
1. `radiology-electron/` — Active, maintained version (Electron)
2. `src/` — Orphaned duplicate (not used by build)
3. `radiology-transcriber/` — Old Tauri-based version (deprecated)

## File Map (Performance Optimization)
- `radiology-electron/src/renderer/src/hooks/useAudioRecorder.ts` — Audio capture (ScriptProcessorNode → AudioWorklet)
- `radiology-electron/src/main/index.ts` — Main process, IPC handlers, temp file management
- `radiology-electron/python/inference_worker.py` — Model loading, inference, post-processing (946→1085 lines)
- `radiology-electron/src/preload/index.ts` — contextBridge API (latency_ms field exists)

## Patterns
- IPC: Request/Response with typed interfaces, 'omsat:' channel prefix
- Worker: Spawned process with stdin/stdout JSON communication
- Validation: WAV header check for audio, regex for vocabulary
- Error Handling: JSON responses with "code" field
- Python venv: Portable with runtime pyvenv.cfg patching

## Phase Metrics (Performance Optimization)
| Phase | Tool Calls | Coder Revisions | Reviewer Rejections |
|-------|------------|------------------|---------------------|
| Phase 0 | 15 | 6 | 2 |
| Phase 1 | 8 | 3 | 1 |
| Phase 2 | 10 | 4 | 2 |
| Phase 3 | 6 | 2 | 1 |
| Total | 39 | 15 | 6 |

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
| read | 107 | 107 | 0 | 6ms |
| bash | 104 | 104 | 0 | 939ms |
| edit | 89 | 89 | 0 | 669ms |
| grep | 24 | 24 | 0 | 1773ms |
| task | 22 | 22 | 0 | 122061ms |
| todowrite | 11 | 11 | 0 | 2ms |
| glob | 9 | 9 | 0 | 25ms |
| lint | 9 | 9 | 0 | 2909ms |
| retrieve_summary | 9 | 9 | 0 | 4ms |
| write | 5 | 5 | 0 | 1823ms |
| test_runner | 4 | 4 | 0 | 675ms |
| pre_check_batch | 4 | 4 | 0 | 1883ms |
| save_plan | 1 | 1 | 0 | 8ms |
| diff | 1 | 1 | 0 | 36ms |
| invalid | 1 | 1 | 0 | 5ms |
