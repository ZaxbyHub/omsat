# Phase 4 Retrospective: Production Stability — First-Run Crash

## Metadata
- **Phase**: 4
- **Status**: COMPLETE
- **Commit**: `52cb9c3 fix: resolve first-run hang and resource exhaustion on older hardware (v1.0.5)`
- **Date**: 2026-02-23

## Phase Metrics
| Metric | Value |
|--------|-------|
| total_tool_calls | ~40 |
| coder_revisions | 0 |
| reviewer_rejections | 0 |
| test_failures | 0 |
| security_findings | 1 (LOW, pre-existing, not introduced this phase) |
| integration_issues | 0 |
| task_count | 5 |
| task_complexity | MEDIUM |

## Bug Report
- **Hardware**: 10th gen i5, 16GB RAM
- **Symptom**: First run hung 5-10 min → Task Manager crashed → forced reboot → "python not found" on every subsequent launch
- **Impact**: App completely unusable after first-run failure

## Root Cause (Confirmed via Code Analysis)
`WORKER_STARTUP_TIMEOUT_MS = 300000` (5 min) fired during legitimate first-run OpenVINO JIT kernel compilation (which takes 5-10 min on 10th gen i5 with 4-6 cores). This caused:
1. Worker killed at 5 min by timeout
2. Restart logic (shouldRestartWorker=true) triggered new JIT attempt
3. Each restart also timed out — up to 5 restarts × 5 min = 25 min of repeated CPU saturation
4. Compounding process spawning crashed Task Manager
5. After forced reboot: ov_cache partially written → validate_and_cleanup_ov_cache purges it → same 5-min timeout cycle repeats → stuck forever

## Things Already Working (Not Broken)
- patchPyvenvCfg() — already used atomic write (temp+rename) ✓
- validate_and_cleanup_ov_cache() — already checked zero-byte/unreadable files ✓
- INFERENCE_NUM_THREADS:"2" — already in ov_config ✓
- perMachine:false — default install to AppData (user-writable) ✓

## Fixes Applied
| Fix | File | Impact |
|-----|------|--------|
| Increased timeout 5min→20min | index.ts | Allows legitimate 5-10 min first-run JIT to complete |
| shouldRestartWorker=false on timeout | index.ts | Prevents 5× restart compounding resource pressure |
| Added COMPILATION_NUM_THREADS:"2" | inference_worker.py | Caps first-run JIT CPU core usage |
| Added NUM_STREAMS:"1" | inference_worker.py | Prevents extra inference threads during initialization |
| Added CPU_THREADS_NUM:"2" | inference_worker.py | Backward-compat thread limit for older OpenVINO |
| Updated PROGRESS:50 message | inference_worker.py | Sets user expectations during long first-run step |

## Lessons Learned
1. **Startup timeouts must account for first-run JIT**: OpenVINO compiles CPU kernels on first inference (~5-10 min on 4-6 core i5). Any timeout shorter than that turns legitimate initialization into an infinite failure loop.
2. **Restart-on-timeout is dangerous for resource-intensive workers**: Each restart spawns a fresh JIT compilation cycle, multiplying CPU/memory pressure. Timeout should disable restart.
3. **Explorer agents can hallucinate code state**: The initial explorer reported patchPyvenvCfg() as non-atomic and the startup timeout as missing — both were already fixed in the working tree. Always verify by reading the actual file before delegating a coder fix.
4. **Thread count limits need to cover COMPILATION as well as INFERENCE**: Setting INFERENCE_NUM_THREADS:2 but not COMPILATION_NUM_THREADS allows full-core JIT compilation even when inference is capped.
5. **Post-reboot "python not found" is usually a symptom, not root cause**: The actual error was "initialization timed out → worker killed → cache corrupted → same timeout on next launch". Better error message distinction helps users (and support) triage.

## QA Gate Summary
- ✅ TypeScript build: PASS (zero warnings)
- ✅ Lint (biome): PASS
- ✅ Secretscan: PASS (1 false positive in untracked test_inference.py docstring)
- ✅ General reviewer: APPROVED (task 4.4)
- ✅ Security reviewer: APPROVED / LOW (1 pre-existing issue noted — path info in error IPC message)
- ✅ Verification tests: 14/14 PASS
- ✅ Adversarial tests: 5/5 PASS

## Open Items (Future Work)
- LOW: Sanitize error.detail in backend-status IPC message before sending to renderer (path info exposure)
- FUTURE: Consider detecting first-run vs subsequent runs to show different progress messaging
- FUTURE: "Safe mode" toggle to disable OpenVINO optimizations for extremely slow hardware
