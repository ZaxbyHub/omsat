# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Changed
- Worker protocol v2: correlated JSON envelopes, binary stdin audio framing, structured status events (refs #6 C5; #9 E-IPC-*, E-IO-*, E-STARTUP-003; #5 HIGH-2/3) (issue #12)
- IPC surface truth: exposed getBackendStatus in preload, removed the dead getAudioDevices stub and the three never-emitted event channels (audio-level, transcription-chunk, recording-state), preload `on()` now returns a working unsubscribe, electronAPI.d.ts is the single type source, MedASR-truthful model strings in getBackendInfo (refs #6 C14/C17; #8 1X-ipc-registry-001, F-aislop-012; #9 F-aislop-008/015/016; #10 A-preload-023/024, A-ipc-004) (issue #14)

### Fixed
- Transcription requests: replaced absolute-path rejection with userData/temp_audio containment validation (issue #7 A-ipc-001, #11)
- Process lifecycle: PID identity verification before cross-session cleanup, real Unix process groups (detached spawn + guarded group-kill escalation), jittered restart backoff, spawn-time startup-timeout precedence, real Windows CPU metrics, bounded batch-drained log queue, startup-timeout stdout diagnostics, probe kill reaping (frontier-audit D1/D2; #10 A-startup-021/022, E-RETRY-001; #8 E-METRICS-001; #6 C10) (issue #13)
- Vocabulary: add/delete now refresh the cache the get path serves, user_vocab.json writes are atomic (temp+rename), and the write→cache→worker-notify order is enforced by one store primitive (refs #6 C2; #9 A-ipc-002, A-vocab-008/009, E-CACHE-002, E-IO-002, A-cross-038; #10 A-cross-038) (issue #14)
- Vocabulary IPC: fixed the input-validation middleware so addVocabularyTerm/deleteVocabularyTerm actually persist (the zod object schema was invoked with a positional array and rejected every call); middleware moved to the store module with runtime regression tests (found by post-PR review, pre-existing since the middleware was introduced) (issue #14)
- IPC security: sender validation now requires the main window's webContents identity (not just "not destroyed"), navigation guard (will-navigate prevented), shell.openExternal restricted to http(s), runtime appId set to com.omsat.clinical matching electron-builder.yml, transcription input requires a real binary view, the eleven copy-pasted handler preambles are one registrar (refs #6 C11; #8 1X-config-appid-002; #9 A-validate-030/031, A-appid-029; #10 F-aislop-025/026) (issue #14)

## [1.0.23] - 2026-03-27

### Security
- Upgraded Electron to 35.7.5 to fix ASAR Integrity Bypass vulnerability (GHSA-vmqv-hx8q-j7mg)
- Added SHA256 verification for bundled Python DLLs
- Removed stack trace exposure from IPC error responses
- Added Zod validation to setAlwaysOnTop IPC handler
- Added path traversal validation to transcription requests
- Added canonical path resolution for user data paths

### Fixed (Cross-Platform)
- Added Unix process cleanup support (SIGTERM + process group kill)
- Added Unix fallback for killWorkerTree
- Added Linux platform guard for microphone permission APIs
- Fixed CRLF handling in Python version detection

### Fixed (Async/Race Conditions)
- Refactored flushChunk to return Promise for proper async handling
- Added transcriptionPromiseRef to track pending transcriptions
- Fixed log queue race condition with proper mutex pattern
- Fixed stdout listener memory leak with guaranteed cleanup

### Fixed (Memory/Resources)
- Added MAX_AUDIO_BUFFER check to ScriptProcessor path
- Fixed temp directory cleanup error handling
- Removed cleanupProgressInterval dead code

### Fixed (Code Quality)
- Removed dead code: _stft_window, buffer pool system, redundant parameters
- Fixed audio level throttling inconsistency (unified to 100ms)
- Extracted HF_HOME validation to helper function
- Fixed redundant isWindows definition
- Fixed reportProcessMetrics to track memory delta

### Fixed (Build/Infrastructure)
- Fixed verify-backend-assets.js error categorization (ENOENT, EACCES)
- Added Windows colorama support for ANSI colors
- Dynamic Python version detection in verify_runtime.py
- Fixed inject-worker-hash.js error message distinction
- Added model version pinning in export_medical_whisper.py
- Fixed validate_benchmark_suite.py path reference

---

## [1.0.22] - 2026-03-16

### Fixed
- Double-overlap bug in transcription pipeline (audio tail no longer prepended twice on OpenVINO backend)
- Buffer pool tracking now uses explicit marker attribute instead of unstable id()
- batch_compiled KeyError fixed for uppercase vocabulary terms
- Removed dead code from apply_user_vocab function
- sherpa thread utilization optimized for 11th-gen i5 (uses min(4, cpu_count))

### Changed
- stitch_transcripts redundant_phrases is now configurable via optional parameter

---

## [1.0.15] - 2026-03-01

### Phase 5: Version bump

### Added
- Version increment to 1.0.15

---

## [1.0.14] - [Date]

### Added
- [Previous version features]

### Changed
- [Previous version changes]

### Fixed
- [Previous version bug fixes]
