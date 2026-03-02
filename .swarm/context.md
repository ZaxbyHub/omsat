# Context: OMSAT-C (Operational Medicine Speech and Transcription - Clinical)
Swarm: lowtier
Identity: lowtier_architect

## Summary
OMSAT-C is an Electron-based medical speech-to-text application using OpenVINO + Whisper for inference via a Python worker process. Fully air-gapped — bundles a portable Python runtime with all ML dependencies, zero internet required.

**Current Focus: Phase 6 Deployment & Distribution (Windows NSIS Installer)**
- Phase 1: ✅ COMPLETE - Rebranding and Critical Fixes
- Phase 2: ✅ COMPLETE - Critical Regression Fix — Process-Spawning Bug  
- Phase 3: ✅ COMPLETE - Model Upgrade to LASR-CTC (medasr-openvino)
- Phase 4: ✅ COMPLETE - Robust Error Handling & File Safety
- Phase 5: ✅ COMPLETE - All 6 tasks finished, version 1.0.15 released
  - 5.1: Caching & warmup
  - 5.2: Buffer pool & decoder  
  - 5.3: OV profiling & tuning
  - 5.4: UI responsiveness
  - 5.5: Benchmark suite
  - 5.6: Version bump to 1.0.15
- Phase 6: IN PROGRESS - Windows installer, air-gapped deployment
  - 6.1: ✅ COMPLETE - Portable Python runtime verification (0fda964)
  - 6.2: ✅ COMPLETE - Model file verification with SHA256 checksums (0c004f0)
  - 6.3: ✅ COMPLETE - NSIS installer configuration (d0118d2)
  - 6.4: IN PROGRESS - Installer integrity verification

## Status
- Phase 6 tasks 6.1-6.3 are complete and committed
- Phase 6.4 (installer integrity) is ready to start
- No active users exist yet — releases are for internal testing only
- Deployment is Windows-only for this rollout

## Tech Stack
- **Frontend**: Electron 34, React 18, Vite 6, Zustand, TypeScript, Tailwind CSS
- **Backend**: Python 3.13 worker with OpenVINO-optimized LASR-CTC model (medasr-openvino)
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

## Performance Baseline (Achieved in Phase 5)
- Target: 10th-gen Intel i5, 4C/8T, 16 GB RAM, no GPU/NPU
- First-run: ~1.78s to READY (warmup cached)
- Warm inference: ~0.45s for 8s audio chunk
- Memory: ~95MB peak
- UI drop rate: <2%

## Decisions
- Air-gapped deployment: bundle portable Python venv with all ML dependencies — no internet required.
- Python venv portability: copy DLLs (python313.dll, python3.dll, vcruntime140*.dll), stdlib, and extension modules into venv; patch pyvenv.cfg at runtime.
- Dependency pinning: all 9 Python packages pinned to exact versions.
- Installer UX: custom NSIS hooks warn users about 5-15 min install time.
- Code signing is deferred; Phase 6 documents requirements but proceeds without a signing certificate.
- Windows-only deployment for Phase 6, with portability plans (iOS/Android) deferred to a later phase.

## Phase 4 Bugs (RESOLVED in v1.0.5)
- ~~CRITICAL: "python not found" after abrupt reboot~~ — FIXED: timeout extended to 20 min, restart disabled on timeout.
- ~~CRITICAL: First-run resource exhaustion~~ — FIXED: COMPILATION_NUM_THREADS, NUM_STREAMS, CPU_THREADS_NUM added to ov_config.

## Duplicate Codebase Issue
**NOTED**: Two parallel implementations exist:
1. `radiology-electron/` — Active, maintained version (Electron)
2. `src/` — Orphaned duplicate (not used by build)
3. `radiology-transcriber/` — Old Tauri-based version (deprecated)

## File Map
- `radiology-electron/src/renderer/src/hooks/useAudioRecorder.ts` — Audio capture
- `radiology-electron/src/main/index.ts` — Main process, IPC handlers, temp file management
- `radiology-electron/python/inference_worker.py` — Model loading, inference, post-processing
- `scripts/verify_runtime.py` — Phase 6.1: Runtime verification
- `scripts/verify_models.py` — Phase 6.2: Model verification
- `models/MODEL_MANIFEST.md` — SHA256 checksums for model files

## Patterns
- IPC: Request/Response with typed interfaces, 'omsat:' channel prefix
- Worker: Spawned process with stdin/stdout JSON communication
- Validation: WAV header check for audio, regex for vocabulary
- Error Handling: JSON responses with "code" field
- Python venv: Portable with runtime pyvenv.cfg patching

## Phase Metrics
| Phase | Tool Calls | Coder Revisions | Reviewer Rejections |
|-------|------------|------------------|---------------------|
| Phase 0 | 15 | 6 | 2 |
| Phase 1 | 8 | 3 | 1 |
| Phase 2 | 10 | 4 | 2 |
| Phase 3 | 6 | 2 | 1 |
| Phase 4 | 12 | 4 | 2 |
| Phase 5 | 18 | 5 | 3 |
| Phase 6 (so far) | 8 | 3 | 1 |

## Version History
| Version | Commit | Description |
|---------|--------|-------------|
| 1.0.0 | various | Initial release with rebranding |
| 1.0.1 | 3a2e9b9 | Permission hotfix (HF_HOME, remove file logging) |
| 1.0.2 | d9a4ab9 | Intel hybrid architecture fix (OpenVINO/MKL) |
| 1.0.3 | 7f938de | Bundle portable Python runtime (air-gapped) |
| 1.0.4 | 28b6fa1 | Installer progress feedback (custom NSIS warning page) |
| 1.0.5 | 52cb9c3 | Production stability: 20-min startup timeout, thread limits |
| 1.0.6-1.0.14 | various | Process killing, regression fixes, model upgrade, error handling |
| 1.0.15 | various | Performance optimization: caching, buffer pool, profiling |

## SME Cache
### OpenVINO Thread Management (openvino==2025.4.0)
- PERFORMANCE_HINT:"LATENCY" is correct for single-request real-time speech
- COMPILATION_NUM_THREADS:"2" limits first-run JIT on 4-6 core i5
- INFERENCE_NUM_THREADS:"2" + CPU_THREADS_NUM:"2" cap inference threads
- NUM_STREAMS:"1" prevents extra parallel streams
- OpenVINO CACHE_DIR is non-atomically written; validate for zero-byte files before use

### Worker Startup Timing
- First-run OpenVINO JIT on 10th gen i5 (4-6 core): 5-10 minutes
- Subsequent runs (cache warm): <60 seconds
- Safe timeout for first run: 35 minutes
- On timeout: MUST disable restart to prevent compounding resource pressure

### Implementation Learnings
- Python stderr fully buffered when piped - use -u flag + PYTHONUNBUFFERED=1
- OpenVINO JIT spawns 8-12 worker threads - must use COMPILATION_NUM_THREADS=2
- taskkill only kills direct child - need killWorkerTree() for process tree
- PID reuse on Windows - verify PID before killing
- PROGRESS messages must match parser regex: "PROGRESS:\\s*(\\d+)\\|(.+)"

## Agent Activity

| Tool | Calls | Success | Failed | Avg Duration |
|------|-------|---------|--------|--------------|
| bash | 380 | 380 | 0 | 2450ms |
| read | 300 | 300 | 0 | 13ms |
| edit | 190 | 190 | 0 | 743ms |
| task | 54 | 54 | 0 | 124389ms |
| grep | 47 | 47 | 0 | 960ms |
