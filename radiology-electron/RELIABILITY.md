# OMSAT-C Reliability Features - Quick Reference

Comprehensive guide to the reliability and process management features implemented in OMSAT-C.

## Table of Contents

- [Overview](#overview)
- [Worker Process Management](#worker-process-management)
- [Thread Pool Throttling](#thread-pool-throttling)
- [Progress Monitoring](#progress-monitoring)
- [Worker Event Surface](#worker-event-surface)
- [Audio Processing](#audio-processing)
- [Vocabulary Caching](#vocabulary-caching)
- [Cache Management](#cache-management)
- [User Recovery](#user-recovery)
- [Debugging](#debugging)

---

## Overview

The reliability features ensure stable operation in clinical environments by:
- Properly managing worker processes and JIT child processes
- Preventing CPU saturation on multi-core systems
- Providing real-time progress feedback
- Enabling user recovery options

---

## Worker Process Management

### Process Tree Cleanup

**Function:** `killWorkerTree()` (escalation core: `escalateKillTree()` in `src/main/worker-lifecycle.ts`)

**What it does — bounded three-stage escalation (issue #13):**
1. Sends SIGTERM to the direct child and waits up to 2s for exit
2. If still alive, sends SIGKILL to the direct child and waits up to 2s
3. If still alive, performs the tree-level kill:
   - **Windows:** `taskkill /F /T /PID` (tree-correct, no process groups needed)
   - **POSIX:** SIGKILL to the process group (`-pid`) — valid because the worker is spawned `detached` on POSIX, so it leads its own group; the group signal is guarded by that spawn mode and can never fire for a non-detached child

**When it's called:**
- Manual restart via the UI Retry button or Settings → Engine → Restart engine (awaited before respawn)
- Worker startup timeout exceeded (fire-and-forget)
- Application quit (quit is held until the bounded escalation completes)

**Cleanup Files:**
- `userData/worker.pid` - identity record for cross-session cleanup (unlinked after our own worker is killed)
- `userData/warmup-complete` - Flag file indicating successful warmup

### Cross-Session Orphan Cleanup

**Function:** `cleanupPreviousSession()` (core: `cleanupStaleWorker()` in `src/main/worker-lifecycle.ts`)

**Behavior — identity-verified, fail-safe (issue #13 FA-D1):**
1. Reads `userData/worker.pid` — a JSON record `{pid, start_time, exe}` written atomically at spawn
2. Verifies the recorded process identity against the LIVE process before any signal:
   - **Windows:** one PowerShell probe (`Get-Process`) compares image path and the UTC creation date; a creation delta under 2 seconds is treated as unverifiable (PID-reuse guard)
   - **Linux:** `/proc/<pid>/cmdline` arg0 and `/proc/<pid>/stat` starttime (parsed after the last `)`)
   - **macOS:** `ps -o command=` first token and `ps -o lstart=`
3. Kills ONLY on a full match (direct SIGTERM first, then the POSIX group escalation / Windows `taskkill /F /T`)
4. On ANY mismatch, unparseable/legacy record, or unreadable process metadata: deletes the file, logs a warning, and kills NOTHING
5. If the worker dies between verification and the kill signal, or survives the full escalation / taskkill fails: kills nothing further, KEEPS the record (the next launch's liveness check will discard it if the process is gone, or retry if it lives), and logs the outcome

**Purpose:**
- Ensures orphaned worker processes from a previous session are cleaned up
- Guarantees a recycled PID is never force-killed (the pre-#13 liveness-only check could kill an unrelated process tree after crash/power-loss + PID reuse)
- Clean shutdown on application restart

### First-Run Detection

**Function:** `isFirstRun()`

**Detection Logic:**
- Checks for existence of `userData/warmup-complete` file
- Validates non-empty content and freshness against model file mtimes
- If validation fails, it's treated as a first run

**Dynamic Timeout Configuration (issue #10 A-startup-022):**

The startup budget is chosen per spawn from a FRESH `isFirstRun()` call inside `spawnPythonWorker` — never at module load:

| Scenario | Timeout | Reasoning |
|----------|---------|-----------|
| First Run | 35 minutes | Allows OpenVINO JIT compilation and model warmup on first launch |
| Subsequent Runs | 3 minutes | After initial setup, subsequent launches should be <90 seconds |

**Key Implementation:**
```typescript
const isFirstRunStartup = isFirstRun();          // fresh at spawn time
const startupTimeoutMs = isFirstRunStartup
  ? FIRST_RUN_STARTUP_TIMEOUT_MS                 // 2100000 (35 min)
  : SUBSEQUENT_STARTUP_TIMEOUT_MS;               // 180000 (3 min)
```

### Model Change Detection

**Mechanism:** Modification time (mtime) comparison

**Logic:**
1. Compare `userData/warmup-complete` file mtime with model XML file mtime
2. If model file is newer, delete warmup flag and re-run warmup
3. If model is older, skip warmup (cache is valid)

**Benefits:**
- Automatic optimization when model files are updated
- No manual intervention required
- Ensures optimal performance after model updates

---

## Thread Pool Throttling

### Environment Variables

Thread pools scale with the host CPU (issue #25) instead of pinning every machine to the same counts:

| Variable | Purpose | Default Value |
|----------|---------|---------------|
| `OMSAT_NUM_THREADS` | Explicit thread-budget override (positive integer) | unset → derived |
| `OMP_NUM_THREADS` | OpenMP thread pool (numpy, scipy) | derived: `max(2, min(cores, 8))` |
| `MKL_NUM_THREADS` | Intel MKL thread pool | same derived budget |
| `TBB_NUM_THREADS` | Intel TBB (controls OpenVINO JIT worker count) | same derived budget |
| `OPENBLAS_NUM_THREADS` | OpenBLAS thread pool | same derived budget |
| `INTRA_OP_NUM_THREADS` | ONNX Runtime intra-op threads | same derived budget |
| `INTER_OP_NUM_THREADS` | ONNX Runtime inter-op threads | `1` (deliberate constant) |
| `KMP_DUPLICATE_LIB_OK` | MKL duplicate library flag | `TRUE` |

### Thread Count Derivation

**How the budget is computed** (issue #25): clamped `max(2, min(cores, 8))` — floor 2, ceiling 8. Two derivation paths exist by design: the packaged app resolves the budget in the Electron main from LOGICAL cores (Electron exposes no physical-core count) and exports the RESOLVED value as `OMSAT_NUM_THREADS`, so the spawn-env pins, the worker's own defaults, and the OpenVINO config tables all follow that one number; standalone worker runs (profiling, tests) derive physical-first via psutil with a logical fallback. On SMT hosts with 5-15 logical cores the two paths can disagree until `OMSAT_NUM_THREADS` pins one value. A blank, non-numeric, or non-positive override falls back to the derivation. An explicit positive value is honored verbatim with no upper clamp (trusted-operator semantics — the operator who can set the env var already owns the machine); cap it yourself, e.g. `OMSAT_NUM_THREADS=4`, if you want a ceiling.

**Why a constant `INTER_OP_NUM_THREADS=1`?** Inter-op parallelism splits small computation graphs across threads, which degrades single-stream latency for this dictation workload; intra-op (per-node) threading is where the derived budget applies.

**Impact:**
- **Small hosts (2-4 cores):** standalone-run derivation stays within the old 1-4 range; on the packaged-app path (logical-derived) a 3-4 logical-core host now runs 3-4 threads instead of the frozen 2.
- **Large hosts (8+ physical cores):** inference uses up to 8 threads instead of the frozen 2; cap keeps headroom for the UI and OS.
- **First Run:** JIT compilation (TUNED `COMPILATION_NUM_THREADS`) uses half the derived budget, bounded 1-2, to avoid saturation.
- **Subsequent Runs:** warm caches mean the pool only matters for inference throughput.

### Thread Pool Sizes by Scenario

| Scenario | JIT Compilation | Inference |
|----------|----------------|-----------|
| First Run (unoptimized) | Half the derived budget (bounded 1-2) | Full derived budget |
| First Run (cached) | Low (cache active) | Full derived budget |
| Subsequent Runs | Minimal (warmup skipped) | Full derived budget |

---

## Progress Monitoring

### Structured Progress Messages

The worker sends PROGRESS messages at key milestones:

| Percent | Message | Meaning |
|---------|---------|---------|
| 10% | Initializing AI engine... | Python environment setup |
| 20% | AI libraries imported successfully | Transformers, OpenVINO loaded |
| 30% | Loading speech recognition model... | Model directory check |
| 40% | Processor loaded — compiling neural network... | Model compilation start |
| 45% | OpenVINO kernel cache active | Cache directory validation |
| 50% | Loading neural network (first run: AI engine compiling, may take 5-15 min on older hardware)... | Model loading |
| 80% | Warming up engine... | Inference engine warmup start |
| 90% | Warming up inference engine... | Model warmup execution |
| 95% | Warmup complete | Warmup finished |
| 100% | Ready | Backend fully operational |

### Parsing Messages

**Main Process:**
```typescript
pythonWorker.stderr?.on('data', (data) => {
  const logStr = data.toString();

  if (logStr.includes('PROGRESS:')) {
    const match = logStr.match(/PROGRESS:\s*(\d+)\|(.+)/);
    if (match) {
      const [, percent, progressMessage] = match;
      mainWindow?.webContents.send('backend-progress', {
        percent: parseInt(percent),
        message: progressMessage
      });
    }
  }
});
```

**Renderer Process:**
```typescript
window.electronAPI.on('backend-progress', (event, data) => {
  console.log(`Progress: ${data.percent}% - ${data.message}`);
  updateProgressBar(data.percent);
});
```

---

## Worker Event Surface

The worker emits structured v2 event envelopes on stdout (`_emit_event` in
`python/inference_worker.py`). The Electron main process consumes them and
forwards state to the renderer over the `backend-status` and
`backend-progress` channels. The complete, real event surface:

| Event | Direction | Key fields | Purpose |
|-------|-----------|------------|---------|
| `event/ready` | worker → main | `timestamp` | Startup completed; main resolves worker-ready and declares the backend ready |
| `event/progress` | worker → main → UI | `percent`, `message` | Startup progress milestones (forwarded as `backend-progress`) |
| `event/backend-status` | worker → main → UI | `status`, `message`, optional `error` | Loading/warming/error transitions (forwarded as `backend-status`; an `error` status immediately fails startup) |
| `event/backend-changed` | worker → main → UI | `from`, `to`, `reason` | Backend fallback flip: when the sherpa-onnx dependency is missing and `openvino_model.bin` is present (release builds do not ship it; they fail startup with `IMPORT_FAILED` instead), the worker falls back to the openvino backend and emits this event; the main process records the flip in its worker-reported backend truth and surfaces it through the durable cached backend-status path, so late-mounting renderers and getBackendInfo see the ACTIVE backend (issue #15; durable routing since issue #39) |
| `event/metrics` | worker → main (log-only) | `trigger`, `metrics`, `errors`, `requests` snapshots | Operator-facing observability envelope, throttled by the worker to one per 30 s (periodic `ping` path); the final `shutdown` emission is sent directly, bypassing the throttle (issue #15) |

Unknown event kinds are dropped by the main process with a warning, and
malformed envelopes are dropped by the protocol layer (`onDropped`), so a bad
event can never stall startup.

---

## Audio Processing

### Overlapping Windows: 20 Seconds Every 18 Seconds

**Configuration:** `src/renderer/src/lib/windowScheduler.ts` (`WINDOW_SECONDS = 20`, `STRIDE_SECONDS = 18`, `DRAFT_INTERVAL_SECONDS = 6`), counted in samples rather than wall time.

**Mechanism:**
1. Each window shares 2 s with its neighbours and owns the words that start between the midpoints of those overlaps (window k: from 18k + 1 s to 18k + 19 s; the first from 0 s, the last to the end of the audio)
2. The worker decodes the whole window, uses the model's token timestamps to keep only the owned words, and treats a multi-word spoken command or bracketed header as one unit so a cut never splits it
3. Committed windows are submitted one after another, so their text always lands in order
4. Between commits, a draft of the pending window is decoded when the engine is idle; it is display-only and replaced when the window commits

**Backend difference:** steps 1–2 describe the default sherpa-onnx backend. The OpenVINO fallback has no token timestamps, so for a windowed request it decodes only the owned span of audio (a hard cut at the overlap midpoints, like non-overlapping 18 s chunks): it gets no overlap context, a word or a multi-word command/header can be split at a cut, and no seam `tail` is returned.

**Rationale:**
- **Context:** every word is decoded with audio on both sides; the old 8-second chunks cut words and sentences at fixed points
- **Accuracy:** on the Corti medical-dictation set (sherpa backend, through the app worker), 8.0% word error rate and 90.2% medical-term recall, against 12.9% and 83.5% for the raw model on 8-second chunks (18.5% and 72.2% for the app as previously shipped, whose post-processing added errors)
- **Headroom:** one 20 s window decodes in about 1.1 s on one thread of the development machine, far inside the 18 s stride

### One Decode Path (no chunk stitching)

The worker has one decode path: the overlapping window above. Every transcription request carries a keep range; a request without one is rejected and nothing is decoded: main answers an IPC call without a keep range with `INVALID_AUDIO` (it never reaches the worker), and the worker answers a protocol request without one with `INVALID_REQUEST_FORMAT`. The older 8-second chunk path is gone: there is no audio tail prepended from the previous request, no text stitching or redundant-phrase strip, and no session-gap reset, so no transcript or audio state carries from one request to the next beyond the `prevTail` unit the renderer sends with each window.

**Crash Boundary:** a window decodes on its own, so a crash or forced restart loses at most the window in flight; the next window starts from its own samples with no cross-restart state to rebuild.

### What CI Checks With the Real Engine

The `real-model` CI job (Windows) is the one place the real engine runs in CI. It installs `python/requirements.txt` (every runtime package pinned to an exact version), downloads the public MedASR int8 model and its package's test recording `test_wavs/0.wav` (43.8 s, a CT chest report dictated with spoken punctuation) from the source in `models/MODEL_MANIFEST.md` at a pinned revision, installs the model with `fetch-assets --only model.int8.onnx` (SHA-256 verified), and runs `python/test_real_model_smoke.py`. That test starts the real worker as a subprocess, sends the recording over the wire protocol in the three windows the renderer would send (keep ranges and seam tail included), and asserts each window's text exactly. The worker gets the environment main gives it (the allow-listed variables and `OMSAT_*` flags, then main's explicit offline, UTF-8 and thread-budget values, with the default sherpa backend). The smoke's window schedule mirrors `WindowScheduler`; both sides pin the same windows for the recording's length (`test_schedule_matches_the_renderer` and `src/renderer/__tests__/window-scheduler.test.ts`), so a windowing change fails until the mirror moves with it. A change to the engine version, the window decode, the seam handling, spoken-punctuation rendering or the default post-processing changes that text and fails the job.

It does not cover: the OpenVINO fallback backend, the optional abbreviation and spelling stages (off by default; `test_o2_postprocess_census.py` covers them on text), drafts, Training Mode corrections, audio capture in the renderer, or accuracy on more than one recording. The other Python and node jobs still stub the inference stack. Without the model and recording, `test_real_model_smoke.py` skips locally; the CI job sets `OMSAT_REQUIRE_REAL_MODEL=1`, which turns a missing input into a failure.

---

## Vocabulary Caching

### Regex Caching

**Purpose:** Improve performance of vocabulary correction lookups

**Implementation:**
```python
_vocab_regex_cache: dict = {}  # Pre-compiled patterns keyed by lowercased wrong term

def apply_user_vocab(text: str, user_vocab: Dict[str, str]) -> str:
    for wrong, right in valid_corrections:
        cache_key = wrong.lower()
        if cache_key not in _vocab_regex_cache:
            try:
                escaped_wrong = re.escape(wrong)
                _vocab_regex_cache[cache_key] = re.compile(
                    r'\b' + escaped_wrong + r'\b',
                    re.IGNORECASE
                )
            except re.error as e:
                logger.warning(f'Regex compile failed for "{wrong}": {e}')
                continue
        try:
            text = _vocab_regex_cache[cache_key].sub(right, text)
        except Exception as e:
            logger.warning(f'Regex sub failed for "{wrong}": {e}')
    return text
```

**Benefits:**
- **No Recompilation:** Regex patterns compiled once at startup
- **Faster Lookups:** Pre-compiled regex is faster than raw string matching
- **Case-Insensitive:** Handles variations in capitalization
- **Word Boundaries:** Prevents partial matches

### Vocabulary Cache Invalidation

**Function:** `invalidate_vocab_cache()`

**Triggers:**
- File modification detected (mtime change)
- Manual vocabulary update via IPC
- Backend restart

**Behavior:**
```python
global _user_vocab_cache, _user_vocab_mtime, _vocab_regex_cache
_user_vocab_cache = None
_user_vocab_mtime = 0
_vocab_regex_cache = {}  # Clear compiled patterns when vocab changes
logger.info('Vocabulary cache and regex cache invalidated')
```

---

## Cache Management

### OpenVINO Cache

**Location:** inside the Electron-managed userData directory:
- Windows: `%APPDATA%\OMSAT-C\hf_cache\ov_cache`
- Legacy fallback tier (pre-Electron-env installs): `%APPDATA%\radiology-electron\hf_cache\ov_cache`

**Purpose:**
- Stores compiled OpenVINO kernels
- Improves startup time on subsequent runs
- Reduces CPU usage during model loading

**Cache Lifecycle:**

1. **First Run:**
   - No cache exists
   - JIT compilation creates cache (~5-15 minutes)
   - Warmup completes with cache active

2. **Subsequent Runs:**
   - Cache exists and is valid
   - Warmup skipped (check mtime)
   - Model loads in 10-30 seconds

3. **Corruption Detected:**
   - Application validates cache on startup
   - Removes corrupted/zero-byte files
   - Recreates cache

### Cache Validation

**Function:** `validate_and_cleanup_ov_cache(cache_dir: str) -> bool`

**Validation Steps:**

1. **Directory Accessibility Check:**
   - Verify directory is readable and writable
   - If not, delete and recreate cache

2. **Corrupted File Detection:**
   - Check for zero-byte files (incomplete writes)
   - Check for unreadable files
   - Log warnings for skipped files

3. **Clean Execution:**
   - Return `True` if cache is valid/usable
   - Return `False` if cleanup was needed

**Example Output:**
```
[INFO] Removing zero-byte cache file: C:\...\ov_cache\xml\compiled_model.xml
[INFO] OpenVINO cache cleanup completed
[INFO] OpenVINO cache validated successfully: C:\...\ov_cache
```

### Cache Size Impact

| Scenario | Cache Size | Benefit |
|----------|-----------|---------|
| First Run | ~50-100 MB | Reduces runtime compilation time |
| Model Update | Same size | Ensures fresh compilation |
| Cache Corrupted | 0 MB | Forces clean rebuild |

---

## User Recovery

### Retry Button

**Location:** LoadingScreen component

**Trigger:** When `status === 'error'`

**Function:** Calls `window.electronAPI.restartBackend()`

**Behavior:**
1. Stops health check
2. Kills worker tree
3. Cleans PID file
4. Spawns new worker
5. Restarts health check
6. Resets restart attempts

**Example UI:**
```tsx
{status === 'error' && (
  <button onClick={() => window.electronAPI.restartBackend()}>
    Retry
  </button>
)}
```

### Restart engine (Settings)

**Location:** Settings panel, Engine section

**Trigger:** Available whenever no recording is in progress: while the app shows Ready, while the engine is loading, and after it failed (the Retry button above exists only on the loading screen's error state)

**Function:** Calls the same `window.electronAPI.restartBackend()`. The button is disabled while a recording is active, starting or stopping, and while the restart request is being sent; it becomes available again when main has relaunched the engine, which can be before loading finishes. The click marks the engine not ready at once, so recording cannot start until the engine reports Ready again. The outcome is shown beneath the button; a failed restart leaves the loading screen in its error state with Retry, unless the engine still reports ready

### Manual Restart API

**Function:** `restartBackend(): Promise<{ success: boolean }>`

**When to Use:**
- User encounters error and wants to retry
- After model update
- After configuration change
- Developer debugging

**Example Usage:**
```typescript
try {
  const result = await window.electronAPI.restartBackend();
  console.log('Backend restarted:', result.success);
} catch (error) {
  console.error('Restart failed:', error);
}
```

**Error Handling:**
- Returns `{ success: boolean }`
- If error occurs, returns rejection
- Error type: `StartupError` (same as initial worker spawn)

---

## Debugging

### Log Files

**Main Process:**
- Path: `userData/logs/main.log`
- Level: INFO, WARN, ERROR
- Content: IPC messages, worker management, system events

**Worker Process:**
- Path: `userData/worker.log`
- Level: INFO, DEBUG, ERROR
- Content: Model loading, transcription, cache operations

**Log Levels:**
```bash
# Set log level
export LOG_LEVEL=debug
$env:LOG_LEVEL="debug"

# Log contents
cat userData/logs/main.log
cat userData/worker.log
```

### Progress Messages

Monitor stdout/stderr for PROGRESS messages:

```
[2026-02-25T10:00:00.000Z] [INFO] ============================================================
[2026-02-25T10:00:00.000Z] [INFO] PROGRESS: 10|Initializing AI engine...
[2026-02-25T10:00:05.000Z] [INFO] PROGRESS: 20|AI libraries imported successfully
[2026-02-25T10:00:10.000Z] [INFO] PROGRESS: 30|Loading speech recognition model...
[2026-02-25T10:00:30.000Z] [INFO] PROGRESS: 40|Processor loaded — compiling neural network...
[2026-02-25T10:02:00.000Z] [INFO] PROGRESS: 45|OpenVINO kernel cache active: C:\...\ov_cache
[2026-02-25T10:02:15.000Z] [INFO] PROGRESS: 50|Loading neural network (first run: AI engine compiling, may take 5-15 min on older hardware)...
[2026-02-25T10:15:00.000Z] [INFO] PROGRESS: 80|Warming up engine...
[2026-02-25T10:15:05.000Z] [INFO] PROGRESS: 90|Warming up inference engine...
[2026-02-25T10:15:10.000Z] [INFO] PROGRESS: 95|Warmup complete
[2026-02-25T10:15:11.000Z] [INFO] PROGRESS: 100|Ready
```

### System Information

Worker logs detailed system info at startup. Illustrative example (Python/OpenVINO values reflect the shipped bundle — Python 3.11 per RUNTIME_MANIFEST.md, OpenVINO 2025.4 per python/requirements.txt):

```
[INFO] System — OS: Windows-10-10.0.22631 | Python: 3.11.x | CPUs: 4 | OpenVINO: 2025.4.0 | OMP_NUM_THREADS: 4 | TBB_NUM_THREADS: 4
```

(The thread values in the log line are the host-derived budget — `max(2, min(cores, 8))` — so they vary per machine; the `CPUs:` field in the same line is the LOGICAL core count from `os.cpu_count()`, which can differ from the physical-first standalone derivation on SMT hosts. The figure above illustrates a 4-core host. issue #25.)

### Common Issues

| Issue | Cause | Solution |
|-------|-------|----------|
| Slow first run | JIT compilation | Wait for warmup to complete (10-35 min) |
| High CPU usage | First-run compilation | Let the process complete, subsequent runs are faster |
| Cache errors | Corrupted cache | Delete `userData/hf_cache/ov_cache/` and restart |
| Worker timeout | Insufficient hardware | Close and reopen after first run |
| Warmup skipped incorrectly | Model update | Delete `userData/warmup-complete` and restart |

---

## Testing Reliability Features

### Manual Testing

1. **First Run:**
   - Install application
   - Launch for first time
   - Monitor 10, 20, 30, 40, 45, 50% progress messages
   - Wait for warmup (should take 10-35 minutes)

2. **Subsequent Runs:**
   - Close and reopen application
   - Verify warmup is skipped (check logs)
   - Expect startup in 10-30 seconds

3. **Model Update:**
   - Update model files in `data/models/`
   - Delete `userData/warmup-complete`
   - Restart application
   - Verify warmup is re-run

4. **Worker Restart:**
   - Trigger an error (e.g., invalid audio input)
   - Click Retry (loading screen) or Restart engine (Settings → Engine)
   - Monitor process tree cleanup
   - Verify backend restarts

### Automated Testing

```typescript
// Test worker restart API
async function testRestartBackend(timeoutMs = 120_000) {
  // Subscribe BEFORE restarting so an early "ready" cannot be missed
  // (on() returns the unsubscribe function).
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => {
      unsubscribe();
      reject(new Error('engine did not report ready after restart'));
    }, timeoutMs);
    unsubscribe = window.electronAPI.on('backend-status', (_event, status) => {
      if (status.status === 'ready') {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      }
    });
  });

  const result = await window.electronAPI.restartBackend();
  if (!result || !('success' in result) || !result.success) {
    clearTimeout(timer);
    unsubscribe();
    throw new Error(`restart failed: ${JSON.stringify(result)}`);
  }
  await ready;

  const info = await window.electronAPI.getBackendInfo();
  if (!info.ready) throw new Error('getBackendInfo does not report ready');
}
```

---

## Summary

The reliability features ensure stable operation by:

✅ **Proper Process Management:** Complete cleanup of worker and JIT processes
✅ **Thread Pool Throttling:** CPU saturation prevention
✅ **Real-Time Progress:** Structured feedback at key milestones
✅ **Cache Management:** Automatic OpenVINO cache validation
✅ **User Recovery:** Retry button and manual restart API
✅ **First-Run Optimization:** Dynamic timeouts based on application state
✅ **Audio Processing:** Overlapping 20-second windows with a live draft
✅ **Vocabulary Caching:** Pre-compiled regex patterns for performance

For more information, see:
- [README.md](./README.md) - Main project documentation
- [API.md](./API.md) - Complete API reference
