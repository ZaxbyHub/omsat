# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Fixed
- Worker lifecycle FSM: the spawn/close/kill/restart state machine is extracted from index.ts module globals into a testable owner (`src/main/worker-state.ts`), closing the five lifecycle defects the 2026-09-23 audit proved on those paths — the double-spawn race where the entry guard was separated from the process assignment by the Python-probe window (a second entry during startup spawned a second, unrecorded multi-GB model worker; now a memoized promise latch makes guard and assignment one atomic transition); the kill-path cleanup hole where the spawn-error handler and killWorkerTree nulled the worker reference before `close` fired, so the close handler's identity guard skipped the entire cleanup body (failAll, ready-gate settle, startup-timer clear) on every kill path (now a single idempotent `finalizeWorker` owner called from the close handler, the error handler, and killWorkerTree - which the before-quit shutdown also runs - with the identity check inside); the ready-gate leak where a transcription parked on a killed spawn's gate never settled and its in-flight slot was never released, wedging transcription into BUSY_TRY_LATER for the rest of the session (the gate is settle-once per spawn, finalize always settles it, and every request runs inside one scope guard covering validate → encode → request); the in-flight-slot leak where a BigInt64Array or DataView passed the wide input gate and threw in `Buffer.from` outside every try/finally (the IPC gate now admits Uint8Array only, rejecting other views with `INVALID_AUDIO`); and the stale startup-timer kill where a timer from a dead spawn fired its callback without per-spawn identity and killed the healthy replacement mid-startup (the timer is session-owned and identity-guarded). Transcription now also races the ready gate against the session's armed startup budget and surfaces `WORKER_STARTUP_TIMEOUT` instead of waiting past it. The kill escalation gained the missing POSIX final stage (the `process.kill(-pgid, SIGKILL)` mirror of the Windows taskkill /F /T fallback) and a surviving worker now KEEPS its pid record for the next session's retry instead of losing it. The adversarial startup-timeout suite's local re-implementation of the cleanup (which simulated a clear production never performed) is replaced by real-module scenarios (audit F-001, F-002, F-003, F-004, F-005, F-009) (issue #36)

### Changed
- Upgraded to Electron 44 (from 35.7.5) with electron-vite 5, vite 7 and electron-builder 26 alignment — the runtime moves back inside the supported security-backport band (latest three majors), closing audit finding F-160 (issue #24)

### Security
- Electron 44 runtime with electronFuses enabled (ASAR binding: onlyLoadAppFromAsar + enableEmbeddedAsarIntegrityValidation; capability disables runAsNode, enableNodeCliInspectArguments, enableNodeOptionsEnvironmentVariable; cookie encryption; grantFileProtocolExtraPrivileges stays enabled because the renderer loads via file://), renderer sandbox enabled, and env-driven code-signing readiness added (build/afterSign.js + docs/CODE_SIGNING.md) — certificate procurement remains the open maintainer item (audit #6 C7-partial; tracker #26) (issue #24)

## [1.0.23] - 2026-09-29

### Documentation and release truth (issue #23)
- Docs truth pass: every user/admin/upgrade document re-grounded against the shipped tree at the 1.0.23 release cut — the four SCCM/Intune/INSTALLATION detection snippets rewritten as `[version]` range comparisons against the release version (string-equality against `1.0.15` detected nothing); one user-data truth table (user_vocab.json, worker.pid, warmup-complete, logs/main.log, worker.log, hf_cache/ov_cache, temp_audio) replaces the fictional config.json/vocabularies/cache paths across all guides; the README/model docs describe the real backend stack (sherpa-onnx MedASR default, `INFERENCE_BACKEND=openvino` secondary, automatic fallback emits `backend-changed`) and the offline reality (bundled-only assets; missing model = startup error; repair is build-time `npm run fetch-assets` or reinstall, never a runtime download); USER_GUIDE rebuilt from the real shortcut and settings surface (Space/Esc/F2/Ctrl+,/? plus the live Electron default-menu keys; the phantom shortcuts, sample-rate selector, save/export menu, and settings pages are gone); PERFORMANCE.md's stale feature-array-reuse benchmark claims replaced with an honest removed-subsystem note; SUPERSEDED banners on the QA-era reports naming the 2026-09-23 exhaustive audit and tracker #26; platform support stated truthfully (Windows supported; macOS/Linux unsupported); Python 3.13 claims corrected to the real Python 3.11 bundle (audit F-133, F-134, F-135, F-136, F-138, F-139, F-140, F-093, F-095, F-098, F-142, F-162) (issue #23)
- Worker log hygiene: the two LogRotator truncate sites pass explicit `encoding="utf-8"` (audit F-099) (issue #23)
- Dependency floors raised to the tested versions (`typescript ^5.9.3`, `zod ^4.6.5`, `@types/node ^22.20.4`) and the tracked stray files `test_indentation_fix.py` / `test_results_task23.txt` removed (issue #23)

### Added
- Continuous Integration: a GitHub Actions matrix (windows-latest + ubuntu-latest) that installs reproducibly (`npm ci`), typechecks every TypeScript source tree — the include fix puts `src/preload/**/*`, `electron.vite.config.ts`, and `vitest.config.ts` inside a checked project for the first time and brings the renderer test tree under the checker, backed by new `test` and `typecheck` scripts (per-project `tsc --noEmit`) and the pay-down of the 108 latent type errors the gate surfaced (89 at base, 19 more once the renderer test tree joined the checker) (including production files `src/main/index.ts` and `src/main/protocol-reader.ts`) — runs the vitest and pytest suites, proves the asset gate with fixture bytes (positive install, tamper refusal, unknown-entry refusal via new `scripts/make-asset-fixtures.js`), builds the bundles as a compile smoke — the `prebuild` hook is removed so the compile smoke succeeds on a fresh clone, and every packaging chain (`build:win`/`build:mac`/`build:linux`/`build:installer`) restamps the worker pin and verifies assets explicitly before packaging — and runs the worker-protocol wire e2e on Windows; junit results are uploaded from every test job and no secrets are used (audit F-121, F-122; closes the no-CI class) (issue #22)
- Reproducible offline build: `npm run fetch-assets` (radiology-electron/scripts/fetch-assets.js) provisions model binaries from an explicit source (`--from <dir>` air-gapped, `--url <base>` dev-time network) only after SHA256 verification against the golden manifest values in `models/MODEL_MANIFEST.md`; with no source it fails closed with usage and no network side effect, and assets without a recorded hash are refused rather than installed unverified; the lockfile is tracked and `.gitignore` no longer excludes `package-lock.json`, so a fresh clone can run `npm ci` (audit F-120, F-127; v1 fetch-assets scope) (issue #20)
- Node engines floor `>=20` declared in both `package.json` files, matching the documented runtime requirement (audit F-161) (issue #20)
- `psutil` declared in `radiology-electron/python/requirements.txt` for the shipped profiling/benchmark scripts that import it (audit psutil declaration) (issue #20)

### Fixed
- Python test suite green and honest: the collection bombs are gone (`python/test_replay.py` was a script with a module-level `sys.exit` that made every pytest run abort with INTERNALERROR before running anything - moved to `tools/replay_load.py` against the real worker surface; the same-basename collision between root `tests/test_sherpa_num_threads.py` and `python/test_sherpa_num_threads.py` is removed with both copies - each tested only a local replica/stdlib round-trip, thread-scaling truth moves to its owner issue #25; the review round also caught and deleted the same-class sibling `python/test_task_2_2.py`, whose 7 tests re-implemented the same inline formula without importing production (an inline expression defeats the marker/AST-name sweeps, which is why the original pass missed it)), zero-collected files are dispositioned (the two `*Tests` self-runner harnesses and the pure analysis script moved to `tools/`), and `pytest.ini` scopes collection to the python tree; the replica/local-copy tests now import production (`_validate_user_data_path`, `_migrate_legacy_startup_state`, `stitch_transcripts`, `apply_user_vocab`, `load_model`/`validate_model_files`, `extract_mel_features`/`_build_mel_filter_bank`, `ctc_greedy_decode` all imported instead of re-implemented, their copies and the exec-string migration bodies deleted); stale-API calls reconciled to the current contracts (20 `decoding_config=` call sites, the `blank_id=` phantom kwarg, deleted buffer-pool symbols, deleted `_processor` global, hardcoded `C:\opencode` source paths); backend selection is per-test pinned (an autouse fixture patches the import-time `INFERENCE_BACKEND` module global - environment variables alone cannot retarget it - so the warmup and e2e lanes are green under either ambient backend value) and the two warmup skip tests assert the exact discriminating log lines instead of passing vacuously on the wrong branch; e2e stubs now feed a real transcript through the decode read path; `get_stats` stubs use the real 9-key contract; the temp-directory leaks are closed (session-finish cleanup of the conftest base and caller basetemp, atexit cleanup for module-level fixtures, no more shared `pytest-of-*` accumulation) and leaked logger handlers are torn down; the manual-only `check_global_state_wiring.py` guardrail is wired into pytest as `test_global_state_wiring.py`; the stale `test_results_summary.txt` VERDICT is deleted (audit F-146, F-147, F-148, F-149, F-150, F-151, F-152, F-153, F-154, F-155, F-156, F-042, F-094; frontier-audit D3) (issue #21)
- Windows release pipeline: `scripts/build_and_verify_installer.py` resolves npm through `shutil.which` (the bare argv token cannot resolve the `npm.CMD` shim under CreateProcess - the documented pipeline crashed on its only target OS with `FileNotFoundError`), converts spawn `OSError` into a failure result instead of a traceback, gained `--help`, fails explicitly when `package.json` is unreadable, and its docstring exit codes now match the implementation; `scripts/verify_installer.py` no longer falls back to a stale hard-coded `1.0.15` version and fails loudly instead (audit F-111, F-129) (issue #20)
- Adversarial QA suite no longer deletes a tracked source file: ATTACK 5 backs up `python/requirements.txt` before its unlink, restores it in a `finally`, `cleanupBackup()` runs at suite end, and `restoreFile` clears a conflicting directory before write-back (audit F-112) (issue #20)
- Worker-hash pin integrity: `inject-worker-hash.js` bounds the pin capture to exactly 64 hex chars so an empty or truncated pin fails loudly with a line diagnostic instead of being silently accepted/rewritten, and the module is require-safe with an exported `validateCapturedPin` (audit F-104) (issue #20)
- `bundle-python.js` passes `windowsHide: true` to every execSync call (no more flashing console windows on Windows) and gates its ANSI colors behind `NO_COLOR`/`FORCE_COLOR`/platform instead of emitting raw escapes unconditionally; it is now require-safe (guard wraps the destructive pipeline) (audit F-130, F-131) (issue #20)
- `RUNTIME_MANIFEST.md` now describes the runtime bundle that is actually built (Python 3.11, the requirements.txt package set, bundle-python.js procedure) instead of a Python 3.13 plan that never shipped (audit RUNTIME_MANIFEST refresh) (issue #20)
- Repo-root hygiene: stale QA/report artifacts (qa-*.md, adversarial_test_results.txt, pcm_validation_summary.md, indentation_verification_report.md, phase4_critical_failure.md, DEBUG_AUDIO.ps1, verify_tests.py, a stray escaped-write evidence file) and the pre-rule tracked `.swarm/context.md`/`.swarm/plan.md` are removed from the tree; `.swarm/` itself stays ignored (audit root hygiene) (issue #20)

### Removed
- The unused Whisper bundle: `radiology-electron/data/models/whisper-small-medical3-ov/` (config/tokenizer-only remnants of a ~970 MB model nothing loads), its four impossible critical entries in `verify-backend-assets.js` (the weights were never in the repo, so the gate could never pass), the caller-less `scripts/export_medical_whisper.py` download script, and the orphaned upstream whisper model LICENSE (the model is no longer distributed by this repo); the runtime loads MedASR (sherpa-onnx primary, OpenVINO fallback) only (audit whisper bundle removal; v1 IDs #6 C6, #8/#9/#10 F-aislop cluster - phantom production dependencies `electron-updater`, `python-shell`, `winston`, `@electron-toolkit/preload` removed with it; FA-D7 root half; #5 M10) (issue #20)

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

### Security (from the 2026-03-27 1.0.23 candidate)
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
