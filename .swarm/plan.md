<!-- PLAN_HASH: 10sae9ws3vu0t -->
# Complete Remediation of All QA Issues
Swarm: lowtier
Phase: 1 [PENDING] | Updated: 2026-03-27

**ROLLBACK STRATEGY**: Each phase is self-contained. If regressions occur:
1. Revert the specific phase's commits: `git revert [commit-hash]`
2. Re-run verification from previous phase
3. Re-attempt with revised approach

**CRITICAL**: Create checkpoint (task 0.1) before Phase 1. Electron upgrade may break native modules.

---
## Phase 0: Pre-Remediation Checkpoint [PENDING]
- [ ] 0.1: Create git checkpoint/backup before starting CRITICAL security fixes [SMALL]

---
## Phase 1: CRITICAL Security Fixes [PENDING]
- [ ] 1.1: Upgrade Electron from 34.5.8 to 35.7.5+ to fix ASAR Integrity Bypass (GHSA-vmqv-hx8q-j7mg) [LARGE]
- [ ] 1.2: Update package.json electron version constraint and regenerate package-lock.json [MEDIUM]
- [ ] 1.3: Verify Electron API compatibility - test IPC, contextIsolation, sandbox, native modules [MEDIUM]
- [ ] 1.3a: IMMEDIATE VERIFICATION - Confirm app launches and core functionality works post-upgrade [SMALL]
- [ ] 1.4: Implement SHA256 verification for bundled Python DLLs in bundle-python.js [LARGE]
- [ ] 1.5: Create DLL manifest with known-good hashes for Python 3.10-3.13 [MEDIUM]
- [ ] 1.6: Add verification step to build pipeline that checks DLL hashes before bundling [MEDIUM]
- [ ] 1.6a: IMMEDIATE VERIFICATION - Confirm build fails on hash mismatch and passes with valid hashes [SMALL]

---
## Phase 2: MAJOR Cross-Platform Fixes [PENDING]
- [ ] 2.1: Implement Unix process cleanup in cleanupPreviousSession (main/index.ts lines 146-168) using SIGTERM + process group [MEDIUM]
- [ ] 2.2: Add Unix fallback for killWorkerTree (main/index.ts lines 1324-1389) using kill -TERM -${pid} [MEDIUM]
- [ ] 2.3: Fix verify_installer.py (line 14) to read version dynamically from package.json [SMALL]
- [ ] 2.4: Fix _get_legacy_app_data_dir (inference_worker.py lines 779-789) for Windows platform detection [SMALL]
- [ ] 2.5: Fix findSystemPython CRLF handling (main/index.ts lines 948-952) for Windows where output [SMALL]
- [ ] 2.6: Fix validatePythonPath (main/index.ts lines 724-729) to use consistent path.relative check [SMALL]

---
## Phase 3: MAJOR Async and Race Condition Fixes [PENDING]
- [ ] 3.1: Refactor flushChunk (useAudioRecorder.ts lines 270-318) to return Promise from transcribeAudio [LARGE]
- [ ] 3.2: Add transcriptionPromiseRef to track pending transcription [MEDIUM]
- [ ] 3.3: Update stopRecording to await flushChunk before returning [MEDIUM]
- [ ] 3.4: Add flushChunk and onTranscription to useCallback dependency arrays [MEDIUM]
- [ ] 3.5: Fix log queue race condition (main/index.ts lines 191-211) with mutex/Promise chain instead of boolean flag [MEDIUM]
- [ ] 3.6: Fix stdout listener leak (main/index.ts lines 1682-1758) with guaranteed cleanup on all paths [MEDIUM]

---
## Phase 4: MAJOR Memory and Resource Fixes [PENDING]
**DEPENDS ON**: Phase 3 completion (async fixes may affect memory patterns)
- [ ] 4.1: Add MAX_AUDIO_BUFFER check to ScriptProcessor path (useAudioRecorder.ts lines 158-196) [MEDIUM]
- [ ] 4.2: Fix main-004 memory leak (main/index.ts lines 1682-1758) - ensure listener cleanup [MEDIUM]
- [ ] 4.3: Fix temp directory cleanup (main/index.ts lines 689-695) in patchPyvenvCfg to not swallow errors [SMALL]
- [ ] 4.4: Fix cleanupProgressInterval (main/index.ts lines 1736-1748) double-null check unreachable code [SMALL]

---
## Phase 5: MINOR Code Quality Fixes - Part 1 (Dead Code) [PENDING]
- [ ] 5.1: Remove dead code - _stft_window (inference_worker.py lines 2346-2348) [SMALL]
- [ ] 5.2: Remove dead code - _release_feature_buffer and _acquire_feature_buffer (inference_worker.py lines 1717+) [SMALL]
- [ ] 5.3: Remove dead code - redundant_phrases parameter shadowing (inference_worker.py line 2660) [SMALL]
- [ ] 5.4: Remove dead code - decoding_config unused parameter (inference_worker.py line 3100) [SMALL]
- [ ] 5.5: Remove dead code - processingTime (useAudioRecorder.ts lines 192-194) [SMALL]
- [ ] 5.6: Remove dead code - cleanupRef empty function (useAudioRecorder.ts lines 207-213) [SMALL]
- [ ] 5.7: Remove dead code - dropCountRef unused state (useAudioRecorder.ts line 37) [SMALL]

---
## Phase 6: MINOR Code Quality Fixes - Part 2 (Duplication/Inconsistency) [PENDING]
- [ ] 6.1: Fix code duplication - AudioWorklet and ScriptProcessor paths (useAudioRecorder.ts) [MEDIUM]
- [ ] 6.2: Fix code duplication - HF_HOME validation at two locations (inference_worker.py lines 2092, 2329) [SMALL]
- [ ] 6.3: Fix inconsistent audio level throttling - unify to 100ms constant (useAudioRecorder.ts) [SMALL]
- [ ] 6.4: Fix verify_models.py conflicting directory paths (lines 14-19) [SMALL]
- [ ] 6.5: Fix bundle-python.js redundant isWindows definition (lines 131-133) [SMALL]
- [ ] 6.6: Fix reportProcessMetrics redundant require('node:os') (main/index.ts line 125) [SMALL]
- [ ] 6.7: Fix reportProcessMetrics usedMemoryMB threshold check (main/index.ts lines 121-143) [SMALL]

---
## Phase 7: Security and Error Handling Improvements [PENDING]
- [ ] 7.1: Fix withErrorBoundary stack trace exposure (main/index.ts lines 49-55) - remove stack from IPC response [SMALL]
- [ ] 7.2: Fix setAlwaysOnTop IPC handler input validation (main/index.ts lines 2228-2237) with Zod [SMALL]
- [ ] 7.3: Fix validate_transcription_request path traversal validation (inference_worker.py lines 1745-1746) [MEDIUM]
- [ ] 7.4: Fix _validate_user_data_path to use canonical resolution (inference_worker.py lines 621-693) [MEDIUM]
- [ ] 7.5: Fix microphone access Linux handling (main/index.ts lines 2029-2042) with platform guard [SMALL]
- [ ] 7.6: Fix bundle-python.js PyTorch CPU index URL (line 225) for all platforms [SMALL]

---
## Phase 8: Build and Infrastructure Fixes [PENDING]
- [ ] 8.1: Fix verify-backend-assets.js error categorization (lines 148-176) [SMALL]
- [ ] 8.2: Fix verify_runtime.py ANSI color codes (lines 26-34) for Windows [SMALL]
- [ ] 8.3: Fix verify_runtime.py hardcoded python313.exe paths (lines 101, 185, 249) [MEDIUM]
- [ ] 8.4: Fix inject-worker-hash.js error message distinction (lines 26-30) [SMALL]
- [ ] 8.5: Fix export_medical_whisper.py model version pinning (line 29) [SMALL]
- [ ] 8.6: Fix validate_benchmark_suite.py path reference (line 99) [SMALL]

---
## Phase 9: Final Verification and Documentation [PENDING]
- [ ] 9.1: Run full build verification - npm install, build, Python syntax [MEDIUM]
- [ ] 9.2: Run npm audit to verify no CRITICAL/HIGH vulnerabilities [SMALL]
- [ ] 9.3: Run TypeScript type checking [SMALL]
- [ ] 9.4: Run Python linting (ruff/pylint) [SMALL]
- [ ] 9.5: Update CHANGELOG.md with all fixes [SMALL]
- [ ] 9.6: Generate final QA verification report showing all 52 issues resolved [MEDIUM]
