# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Changed
- Worker protocol v2: correlated JSON envelopes, binary stdin audio framing, structured status events (refs #6 C5; #9 E-IPC-*, E-IO-*, E-STARTUP-003; #5 HIGH-2/3) (issue #12)
- IPC surface truth: exposed getBackendStatus in preload, removed the dead getAudioDevices stub and the three never-emitted event channels (audio-level, transcription-chunk, recording-state), preload `on()` now returns a working unsubscribe, electronAPI.d.ts is the single type source, MedASR-truthful model strings in getBackendInfo (refs #6 C14/C17; #8 1X-ipc-registry-001, F-aislop-012; #9 F-aislop-008/015/016; #10 A-preload-023/024, A-ipc-004) (issue #14)

### Removed
- Dead cache classes: `AudioCache` and `ModelCache` were never populated by any code path (full LRU bookkeeping, zero callers for get/set); `AudioCache.get_cache` crashed by construction on the first populated read (`dict.move_to_end` AttributeError); their exit-path clear/stats calls and log lines in `_cleanup_on_exit` are removed with them (frontier-audit D7 worker half; #9 F-aislop-017) (issue #16)
- Orphaned buffer-pool-era symbol: the unused `output_buffer` parameter (and its dead write-into-buffer branch) of `extract_mel_features`, left behind when the v1.0.23 buffer-pool removal kept the containing function (#9 F-aislop-017) (issue #16)
- `inference_worker.py.backup` verified absent: the stale 48KB worker copy reported by the audit is confirmed gone from the source tree and was never git-tracked; a regression pin in `test_worker_hygiene.py` keeps it out (#10 F-aislop-019) (issue #16)

### Fixed
- Fail-closed verification chain: the committed worker-hash pin is restamped to the real LF-normalized hash so `npm run dev` passes the integrity gate, and `inject-worker-hash.js --check` verifies it without writing; `dll-manifest.json` is committed with real interpreter-DLL hashes behind a require-safe fail-closed verifier (unknown, missing, and placeholder entries abort the build, checked BEFORE the bundler destroys the prior runtime) with `generate-dll-manifest.js` as the refresh path; `bundle-python` is chained into `build:installer`/`build:win` (hash -> bundle -> verify -> build) so asset absence fails honestly before packaging; the asset gate is platform-honest (`Scripts/python.exe` on win32, `bin/python3` elsewhere) and hash-enforces declared model/vocabulary assets whose SHA-256 is recorded in the golden manifest; `verify_models.py` compares against the golden manifest by default (`--check`) and writes only behind explicit `--write-golden`, the manifest is regenerated with true hashes of tracked files (zero-byte binaries are invalid), and `medasr-onnx` coverage is added; `verify_runtime.py` reads the import-check subprocess result (broken imports fail loudly), checks `sherpa_onnx` (the default backend), and writes `runtime_verification.json` from the real results dict; the security scripts assert observed behavior (no literal `results.push(true)`, stale line anchors replaced with real function-body assertions, ATTACK 11 requires the verifier's diagnostic output, spawn failures can no longer masquerade as passes); `hotwords.txt` is generated from radlex terms so the critical asset and the SymSpell hotword augmentation finally exist (audit F-102, F-107, F-108, F-109, F-110, F-116, F-117, F-119, F-128, F-092; frontier-audit D4; closes #34) (issue #19)
- Renderer interaction & dictation integrity: the recording lifecycle is a store-owned state machine (idle/starting/recording/stopping) that rejects re-entry, a failed microphone open can no longer leave a phantom "recording" timer, and every post-acquisition failure releases the mic and surfaces its error banner; a racing stop can no longer double-close the audio context, and stop now awaits every in-flight chunk so no result appends late; vocabulary IPC failures are surfaced (failed loads render the error instead of "0 corrections", failed saves leave the form and transcript untouched, delete misses are visible); one Escape press can no longer wipe the session (it shares the New Session two-step arm, and held repeats are ignored); Space on a focused button activates that button instead of toggling recording; the documented 8-second chunk cadence is real (the buffer capacity is derived from the chunk duration and both flush paths stamp the cadence clock); a busy backend now retries the chunk with a visible bound instead of silently discarding it, and quiet-audio chunks announce "skipped" instead of vanishing; clearing the transcript bumps a session epoch so a late chunk result can no longer append into a fresh session; backend load progress is consumed (the LoadingScreen shows the real percent) and the persisted always-on-top pin is re-applied on launch; a stale persisted microphone is reconciled with a visible notice and device enumeration errors render; an unplugged or muted microphone stops recording with a visible notice; the dead AudioWorklet path and its shipped-but-never-loaded processor are removed, mic audio is provably never routed to the speakers, WAV encoding is bulk typed-array writes instead of per-sample DataView calls, the high-pass cutoff is a persisted setting (default 100 Hz), and a capture context at any rate other than 16 kHz fails closed instead of writing a mis-headered WAV (audit F-055, F-056, F-057, F-058, F-059, F-061, F-063, F-064, F-065, F-066, F-069, F-070, F-072, F-075, F-076, F-077, F-081, F-083; refs #6 C3/C4/C12/C13; #9 A-recorder-026, A-transcribe-012/013/014; #10 F-aislop-021; #5 HIGH-4/M8/M9/L12/13/17) (issue #18)
- Renderer state truth: `getBackendInfo()` now wires runtime/model/device into the store so the StatusBar stops showing "Unknown"; the dead Decoding-Mode preference (state persisted but the MedASR CTC worker is greedy-only) is removed in favor of one honest paragraph; the audio-device selector states "Applies to the next recording"; recording failures render in an inline accessible banner instead of a blocking dialog (refs #6 C8/C9; #9 A-backend-016, D-STA-001, A-ipc-003, A-store-032; #10 D-SET-001/D-SET-002) (issue #17)
- Renderer stacking, tokens, and geometry: LoadingScreen paints above the record button (`z-[60]`) and the button is click-inert while the backend loads or Training Mode is open; Settings/Help dialogs sit above the loading overlay (`z-[70]`), trap focus, close on Escape, and restore focus; the four silently-unconfigured Tailwind tokens (`animate-pulse-record`, `shadow-record-active`, `shadow-header`, `accent-info`) now resolve; the visualizer tracks its container width (no non-uniform `preserveAspectRatio` stretch) and scales level by /255 (was /100, clipping at 2.55x); the visualizer strip offset derives from the button geometry (`bottom-24`) (refs #9 D-APP-001/002, D-REC-001, D-VIZ-001/002/003; #10 D-APP-003, D-CTRL-001, D-VIZ-003) (issue #17)
- Renderer render costs and correctness: the audio level commits quantized 8-band values (steady state no longer re-renders ~10x/sec) and the wave path is memoized on quantized level/phase bands (rebuilds drop from ~60Hz to ~9/s while recording); the duplicated worklet/ScriptProcessor buffer logic is one `accumulateSamples` helper (clone preserved); TrainingMode corrections re-locate the chosen word occurrence in the current transcript before splicing (interleaved dictation/manual edits can no longer corrupt the wrong token) and commit atomically; the corrections panel no longer jumps alignment between empty and populated states; the transcript word split is memoized (refs #9 E-AUDIO-003, E-UI-001, F-aislop-018, D-TRN-001; #10 D-TRN-002) (issue #17)
- Renderer a11y baseline: transcript textarea labeled; StatusBar is a polite live region (`role="status"`); Settings/Help are announced dialogs (`role="dialog"` `aria-modal`); the pin button uses a real pin glyph instead of a bookmark; the KeyboardHelp Escape row documents the real dialog behavior; long backend messages wrap in the LoadingScreen (refs #10 a11y LOW cluster, D-KEY-001, D-LDS-001) (issue #17)
- Worker exit path: `_cleanup_on_exit` no longer raises UnboundLocalError on every shutdown (missing `global _model`); per-section guards mean one failing section cannot skip the rest, the exit path is also wired to actually run (explicit call after the dispatch loop + atexit registration; it was registered-but-never-invoked), GC/final metrics/cleanup hooks execute on real exits, and the two malformed cache-stats log calls are f-strings (frontier-audit D6) (issue #15)
- Worker warmup: the warmup flag is written exactly once, atomically (`_write_warmup_flag`), and only after successful warmup inference — neither model loader writes it anymore (which made warmup() skip inference entirely on the sherpa path), the openvino warmup call now uses the same `{"input_features": ...}` wrapping as serving, and PROGRESS 80/90 fire only after real inference succeeds (frontier-audit D6; #9 A-backend-019; #10 A-worker-006) (issue #15)
- Worker visibility: the silent sherpa→openvino fallback flip now emits an `event/backend-changed` envelope, forwarded by the main process to the renderer over the existing backend-status channel; worker metrics/error/request summaries are emitted as throttled `event/metrics` envelopes (ping heartbeat ≥30s and shutdown) instead of log-only (frontier-audit D6; #9 A-worker-005, E-METRICS-003/004, E-OBS-002; #8 1X-prod-runtime-012) (issue #15)
- Worker request handling: stdin envelope lines larger than 1 MiB are rejected with a typed `REQUEST_TOO_LARGE` error before parsing (memory-safe bounded reads, framing preserved); `load_abbreviations` is cached by mtime (mirroring the user-vocab cache) and invalidated by `reload_vocab`; the audio tail resets at dictation session boundaries (first transcription after ready, or a >2s gap); the previously dead 10MB LogRotator now runs at startup and every 50 requests (frontier-audit D6; #10 A-worker-007, E-MEM-003; #5 MEDIUM-11; #9 E-LOG-002) (issue #15)
- Worker audio/text performance: contiguous eligible words are spell-corrected in one SymSpell `lookup_compound` batch per run (per-word `lookup` fallback preserved for digit/slash/short/all-caps words); chunk resampling uses `scipy.signal.resample_poly` with exact length parity for rational 16 kHz ratios, keeping Fourier `resample` only as fallback (#9 E-WORKER-003; #10 E-WORKER-002) (issue #15)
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
