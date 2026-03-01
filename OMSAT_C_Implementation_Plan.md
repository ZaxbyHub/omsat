# OMSAT-C: Reliability & Performance Implementation Plan

**Target Hardware:** 10th gen Intel Core i5, 16GB RAM, Windows 10/11, offline deployment  
**Current State:** App broken on target hardware — cannot complete first run, cannot recover on second launch  
**Authored from:** Codebase audit (gitingest) + live failure logs (2026-02-25)

---

## Reading This Plan

Each phase is self-contained and ordered by urgency. **Phase 1 MUST be completed before testing any other phase.** Each fix includes:

- `FILE` — exact relative path from repo root
- `FIND` — exact string/block to locate (search literally)
- `REPLACE WITH` — the full replacement block
- `WHY` — root-cause rationale
- `VERIFY` — how to confirm the fix works

Do not skip steps within a phase. Do not reorder phases.

---

## Root Cause Summary (from live logs)

**Session 1 (18:15–18:35):** Worker spawned successfully. Zero log output for 20 minutes. 20-minute `WORKERSTARTUPTIMEOUTMS` fires, `pythonWorker.kill()` kills only the parent. OpenVINO JIT subprocesses orphaned, still running at 100% CPU.

**Session 2 (18:41):** `probePythonExecutable()` runs `python.exe --version` with a 5s timeout. System CPU is saturated by Session 1 orphans. `--version` takes >5s to schedule → bundled Python falsely marked "hung or unresponsive" → all fallback paths fail → `PYTHON_NOT_FOUND` → app completely broken until reboot.

**Zero log output in Session 1** is caused by Python's stderr being fully buffered when piped to Electron. The `-u` flag and `PYTHONUNBUFFERED=1` fix this.

---

## Phase 1 — CRITICAL: Break the Failure Loop

**Priority: BLOCKING.** App is currently in a broken state after any first-run timeout. Apply all Phase 1 steps as a single commit.  
**Files:** `radiology-electron/src/main/index.ts`, `radiology-electron/python/inference_worker.py`

---

### 1.1 — Add `killWorkerTree()` helper `[index.ts]`

**WHY:** `pythonWorker.kill()` on Windows only sends `TerminateProcess` to the direct child PID. OpenVINO's JIT compilation spawns 8–12 worker subprocesses via its TBB thread pool. When the parent is killed, those children become orphaned and keep running, consuming 100% CPU. On next launch, `probePythonExecutable()` runs `python.exe --version` which hangs >5s due to CPU saturation, causing `PYTHON_NOT_FOUND` and a permanently broken app until manual kill or reboot.

**FIND** in `index.ts`:
```typescript
function stopPythonWorker(): void {
  if (pythonWorker) {
    shouldRestartWorker = false
    pythonWorker.kill()
    pythonWorker = null
  }
}
```

**REPLACE WITH:**
```typescript
// Kill the worker AND all its child processes (OpenVINO JIT workers).
// pythonWorker.kill() alone only kills the direct child on Windows.
function killWorkerTree(): void {
  if (!pythonWorker) return;
  const pid = pythonWorker.pid;
  try { pythonWorker.kill(); } catch { /* already dead */ }
  pythonWorker = null;
  if (process.platform === 'win32' && pid) {
    try {
      // /F = force terminate, /T = include entire child tree
      execSync(`taskkill /F /T /PID ${pid}`, { windowsHide: true, stdio: 'ignore' });
    } catch { /* process already gone — happy path */ }
  }
}

function stopPythonWorker(): void {
  if (pythonWorker) {
    shouldRestartWorker = false;
    killWorkerTree();
  }
}
```

> `execSync` is already imported from `'child_process'` in this file.

---

### 1.2 — Replace remaining `.kill()` call in timeout callback `[index.ts]`

**FIND** inside the `workerStartupTimeout` `setTimeout` callback:
```typescript
shouldRestartWorker = false
mainWindow?.webContents.send('backend-status', { status: 'error', message: 'AI engine setup is taking too long...' })
// Kill the worker after disabling restart
pythonWorker.kill()
```

**REPLACE WITH:**
```typescript
shouldRestartWorker = false;
mainWindow?.webContents.send('backend-status', {
  status: 'error',
  message: 'AI engine setup is taking too long on this hardware. Close and reopen — first-run setup can take 10-20 minutes. Subsequent launches will be fast.'
});
killWorkerTree(); // kills parent + all OpenVINO JIT child processes
```

---

### 1.3 — Add PID file tracking for cross-session cleanup `[index.ts]`

**WHY:** If the app is closed or crashes while OpenVINO is compiling, orphan processes persist across app restarts. On next launch we must kill them before probing Python, or the probe times out again.

**ADD** near the top of the file, after imports are resolved (where `app.getPath` is accessible):
```typescript
const PID_FILE = join(app.getPath('userData'), 'worker.pid');

function cleanupPreviousSession(): void {
  if (!existsSync(PID_FILE)) return;
  try {
    const oldPid = parseInt(readFileSync(PID_FILE, 'utf8').trim(), 10);
    if (oldPid && !isNaN(oldPid) && process.platform === 'win32') {
      execSync(`taskkill /F /T /PID ${oldPid}`, { windowsHide: true, stdio: 'ignore' });
      console.log(`[Main] Cleaned up previous session worker PID: ${oldPid}`);
    }
  } catch { /* process already gone — happy path */ }
  try { unlinkSync(PID_FILE); } catch {}
}
```

**FIND** the `spawnPythonWorker` function, after the `spawn(...)` call:
```typescript
pythonWorker = spawn(pythonExe, [scriptPath], { ... });
```

**ADD immediately after:**
```typescript
// Record PID for cross-session orphan cleanup
if (pythonWorker.pid) {
  try { writeFileSync(PID_FILE, String(pythonWorker.pid), 'utf8'); } catch {}
}
```

**FIND** inside `killWorkerTree()`, after `pythonWorker = null;`:  
**ADD:**
```typescript
try { unlinkSync(PID_FILE); } catch {}
```

**FIND** the first call to `spawnPythonWorker()` (in `app.whenReady` or `createWindow`).  
**ADD before it:**
```typescript
cleanupPreviousSession();
```

> `readFileSync`, `writeFileSync`, `unlinkSync` are already imported from `'fs'`.

---

### 1.4 — Add `-u` flag and thread-limit env vars to spawn call `[index.ts]`

**WHY:**  
(a) Python's stderr is **fully buffered** when writing to a pipe. The `-u` flag forces unbuffered mode so every `logger.info()` call immediately reaches Electron. Without this, all `PROGRESS` messages are stuck in the OS pipe buffer during JIT compilation — the loading bar never moves.  
(b) OpenVINO's TBB thread pool defaults to one thread per logical core. On a 4-core/8-thread i5-10xxx, this spawns 8 compilation workers causing 20+ min first-run. `TBB_NUM_THREADS=2` reduces this to ~5–8 minutes.

**FIND:**
```typescript
pythonWorker = spawn(pythonExe, [scriptPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  cwd: is.dev ? process.cwd() : process.resourcesPath,
  windowsHide: true
});
```

**REPLACE WITH:**
```typescript
pythonWorker = spawn(pythonExe, ['-u', scriptPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  cwd: is.dev ? process.cwd() : process.resourcesPath,
  windowsHide: true,
  env: {
    ...process.env,
    PYTHONUNBUFFERED: '1',      // belt-and-suspenders with -u flag
    OMP_NUM_THREADS: '2',       // OpenMP thread pool (numpy, scipy)
    MKL_NUM_THREADS: '2',       // Intel MKL thread pool
    TBB_NUM_THREADS: '2',       // Intel TBB — controls OpenVINO JIT worker count
    OPENBLAS_NUM_THREADS: '2',  // OpenBLAS thread pool
    INTRA_OP_NUM_THREADS: '2',  // ONNX Runtime intra-op threads
    INTER_OP_NUM_THREADS: '1',  // ONNX Runtime inter-op threads
  }
});
```

---

### 1.5 — Increase `PROBE_TIMEOUT_MS` from 5000 to 15000 `[index.ts]`

**WHY:** 5000ms is insufficient on any system under background load. Windows Defender, update services, or any transient CPU pressure can cause `python --version` to take >5s, falsely invalidating the only valid Python path.

**FIND:**
```typescript
const PROBE_TIMEOUT_MS = 5000
```

**REPLACE WITH:**
```typescript
const PROBE_TIMEOUT_MS = 15000
```

---

### 1.6 — Add `omsat:restartBackend` IPC handler `[index.ts]` + `[preload/index.ts]`

**WHY:** After the startup timeout fires, `shouldRestartWorker = false` and there is no in-session recovery path. This handler resets all state and respawns, enabling a Retry button in the UI.

**FIND** the block where `ipcMain.handle()` calls are registered. **ADD:**
```typescript
ipcMain.handle('omsat:restartBackend', async () => {
  console.log('[Main] Manual backend restart requested via IPC');
  stopWorkerHealthCheck();
  killWorkerTree();
  restartAttempts = 0;
  shouldRestartWorker = true;
  backendReady = false;
  cleanupPreviousSession();
  await spawnPythonWorker();
  startWorkerHealthCheck();
  return { success: true };
});
```

**FIND** in `preload/index.ts` the `contextBridge.exposeInMainWorld` API object. **ADD:**
```typescript
restartBackend: () => ipcRenderer.invoke('omsat:restartBackend'),
```

---

### 1.7 — Fix `fs.rmdir` deprecation `[index.ts]`

**FIND** in `patchPyvenvCfg`:
```typescript
(fs as any).rmdirSync(tempDir, { recursive: true })
```

**REPLACE WITH:**
```typescript
fs.rmSync(tempDir, { recursive: true, force: true });
```

---

### 1.8 — Add `freeze_support()` guard `[inference_worker.py]`

**WHY:** In a bundled Windows venv, Python's multiprocessing module re-executes the entire script for each worker subprocess unless `freeze_support()` is called first. Without it, each OpenVINO compilation worker re-runs `inference_worker.py` from the top, triggering another model load, spawning more workers — exponential process multiplication.

**FIND** at the bottom of `inference_worker.py`:
```python
if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        ...
```

**REPLACE WITH:**
```python
if __name__ == '__main__':
    import multiprocessing
    multiprocessing.freeze_support()               # Required for bundled Windows exe
    multiprocessing.set_start_method('spawn', force=True)  # Explicit, no fork
    try:
        main()
    except Exception as e:
        ...
```

---

### Phase 1 Verification

1. Launch the app fresh on the target machine
2. Open Task Manager — `python.exe` count should not exceed **4** during loading
3. The UI loading bar should advance: 10% → 20% → 30% → 40% → 50% → 80% → 90% → 100%
4. After loading, force-close the app via Task Manager "End Task"
5. Relaunch — app should start cleanly, **no** `PYTHON_NOT_FOUND` error
6. `%APPDATA%\omsat-c\worker.pid` should appear during loading and disappear after worker is ready or killed

---

## Phase 2 — First-Run Survivability

**Priority: HIGH.** Phase 1 makes recovery possible; Phase 2 makes first-run complete without hitting any timeout.  
**Files:** `radiology-electron/python/inference_worker.py`, `radiology-electron/src/main/index.ts`

---

### 2.1 — Move ALL env var settings before imports `[inference_worker.py]`

**WHY:** `OMP_NUM_THREADS`, `MKL_NUM_THREADS`, and `TBB_NUM_THREADS` **must** be set before any import of `numpy`, `torch`, `openvino`, or `transformers`. These libraries read the env vars at import time to configure their internal thread pools. Setting them after import has zero effect on thread pools already initialized. The current code sets these vars after the logging setup block — too late.

**FIND** the very top of `inference_worker.py` (first lines after shebang/docstring):
```python
import sys
import json
import time
import logging
...
```

**REPLACE WITH** (these lines must be the absolute first executable lines):
```python
import os
import sys

# ── Thread pool limits ────────────────────────────────────────────────────────
# MUST be set before importing numpy, torch, openvino, or transformers.
# Libraries read these at import time to size their thread pools.
# On a 10th-gen i5 (4C/8T), defaults spawn 8 JIT workers → 20+ min first run.
# 2 threads reduces first-run to ~5-8 minutes on this hardware class.
os.environ.setdefault('OMP_NUM_THREADS', '2')
os.environ.setdefault('MKL_NUM_THREADS', '2')
os.environ.setdefault('TBB_NUM_THREADS', '2')
os.environ.setdefault('OPENBLAS_NUM_THREADS', '2')
os.environ.setdefault('INTRA_OP_NUM_THREADS', '2')
os.environ.setdefault('INTER_OP_NUM_THREADS', '1')
os.environ.setdefault('KMP_DUPLICATE_LIB_OK', 'TRUE')
os.environ.setdefault('TRANSFORMERS_OFFLINE', '1')
os.environ.setdefault('HF_HUB_OFFLINE', '1')
# ─────────────────────────────────────────────────────────────────────────────

import json
import time
import logging
import re
# ... rest of existing imports follow unchanged ...
```

**Then DELETE** the duplicate `os.environ` assignments that currently appear later in the file (the `KMP_DUPLICATE_LIB_OK`, `OMP_NUM_THREADS`, `MKL_NUM_THREADS`, `OPENBLAS_NUM_THREADS` lines in the module body after logging setup). Keep only the top-of-file versions above.

---

### 2.2 — Update `ovconfig` with `COMPILATION_NUM_THREADS` and `AFFINITY` `[inference_worker.py]`

**WHY:** `COMPILATION_NUM_THREADS` directly caps the OpenVINO kernel JIT worker count. `AFFINITY: 'NONE'` prevents thread pinning issues on Intel hybrid-core CPUs (safe no-op on 10th gen i5 which has no hybrid architecture).

**FIND** the `ovconfig` dict in `loadmodel()`:
```python
ovconfig = {
    'PERFORMANCE_HINT': 'LATENCY',
    'NUM_STREAMS': '1',
    ...
}
```

**REPLACE WITH:**
```python
ovconfig = {
    'PERFORMANCE_HINT': 'LATENCY',
    'NUM_STREAMS': '1',
    'INFERENCE_NUM_THREADS': '2',     # Threads for inference
    'CPU_THREADS_NUM': '2',           # Synonym for older OpenVINO versions
    'COMPILATION_NUM_THREADS': '2',   # Caps first-run JIT worker count
    'AFFINITY': 'NONE',               # Safe on all Intel CPU generations
}
```

> Do **not** remove the `CACHE_DIR` conditional logic that appears after this dict — that is separate and must remain unchanged.

---

### 2.3 — First-run-aware startup timeout `[index.ts]`

**WHY:** The current 20-minute `WORKERSTARTUPTIMEOUTMS` is applied identically to first run (where JIT is expected) and subsequent runs (where it should load in <90s). We should extend the timeout for first run and tighten it for subsequent runs.

**FIND:**
```typescript
const WORKER_STARTUP_TIMEOUT_MS = 1200000
```

**REPLACE WITH:**
```typescript
// First-run detection: Python worker writes this flag after warmup completes.
// If absent, this is a first run — allow more time for OpenVINO JIT compilation.
function isFirstRun(): boolean {
  const flagFile = join(app.getPath('userData'), 'warmup-complete');
  return !existsSync(flagFile);
}

// 35 min for first run (JIT compile + warmup on 10th gen i5)
// 3 min for subsequent runs (should be <90s; 3 min is a generous safety net)
const WORKER_STARTUP_TIMEOUT_MS = isFirstRun() ? 2100000 : 180000;
```

> **Verify:** The Python worker writes `warmup-complete` to `os.path.join(appdatadir, 'warmup-complete')` where `appdatadir` maps to `%APPDATA%\omsat-c`. `app.getPath('userData')` on Windows also resolves to `%APPDATA%\omsat-c`. Confirm these paths match before merging. If they differ, update the Python side to match the Electron side.

---

### Phase 2 Verification

1. Delete `%APPDATA%\omsat-c\warmup-complete` to simulate first run
2. Launch app — should complete within **12 minutes** on 10th gen i5
3. Loading bar advances through all progress steps without hanging
4. Task Manager shows ≤4 `python.exe` processes during compilation
5. After success: `%APPDATA%\omsat-c\warmup-complete` exists
6. Close and relaunch — app reaches "Ready" in **under 90 seconds**

---

## Phase 3 — Subsequent Run Performance

**Priority: MEDIUM.** Makes every launch after the first fast and reliable.  
**Files:** `radiology-electron/python/inference_worker.py`

---

### 3.1 — Harden warmup-skip flag with model mtime check `[inference_worker.py]`

**WHY:** The warmup flag should be invalidated if the model files have been updated (e.g., after a re-install), forcing a fresh warmup with the new model weights.

**FIND** the warmup flag check inside `warmup()`. It currently looks approximately like:
```python
warmup_flag = os.path.join(appdatadir, 'warmup-complete')
if os.path.exists(warmup_flag):
    logger.info('Warmup skipped (already completed)')
    return
```

**REPLACE WITH:**
```python
warmup_flag = os.path.join(appdatadir, 'warmup-complete')
model_xml = next(MODELDIR.glob('*.xml'), None)
if os.path.exists(warmup_flag) and model_xml:
    flag_mtime = os.path.getmtime(warmup_flag)
    model_mtime = os.path.getmtime(str(model_xml))
    if flag_mtime > model_mtime:
        logger.info('PROGRESS 90|Warmup skipped (previously completed, model unchanged)')
        return
    else:
        logger.info('Model files updated since last warmup — re-running warmup')
        try: os.unlink(warmup_flag)
        except: pass
```

**FIND** the end of the `warmup()` function, after the warmup inference call succeeds. Ensure this exists (add if missing):
```python
try:
    with open(warmup_flag, 'w') as f:
        f.write(str(time.time()))
    logger.info('Warmup complete flag written')
except Exception as e:
    logger.warning(f'Could not write warmup flag: {e}')
```

---

### 3.2 — Log OpenVINO cache status explicitly `[inference_worker.py]`

**WHY:** The OpenVINO `CACHE_DIR` is what makes subsequent launches fast (15–45s vs 5–15 min). If the cache fails silently, users experience slow launches every time with no indication why. Make cache success and failure visible in the log.

**FIND** in `loadmodel()` the block ending in `ovconfig['CACHE_DIR'] = ovcachedir`:

**ADD immediately after** the `ovconfig['CACHE_DIR'] = ovcachedir` line:
```python
logger.info(f'PROGRESS 45|OpenVINO kernel cache active: {ovcachedir} (subsequent launches will be fast)')
```

**FIND** the `except Exception as e` that catches cache setup failure. **Change the warning to:**
```python
logger.warning(
    f'OpenVINO cache DISABLED — every launch will recompile kernels (~5-15 min). '
    f'Check write permissions on: {ovcachedir}. Error: {e}'
)
```

---

### 3.3 — Add/verify all `PROGRESS` messages `[inference_worker.py]`

**WHY:** With the `-u` flag from Phase 1, these flow in real time. The format `PROGRESS NN|message` is parsed by `index.ts` to drive the loading bar percentage. Ensure these exist at every meaningful step inside `loadmodel()` and `warmup()`.

**Verify or add** each of these in order:
```python
# In loadmodel():
logger.info('PROGRESS 10|Initializing AI engine...')           # already exists
logger.info('PROGRESS 20|AI libraries imported successfully')  # add if missing
logger.info('PROGRESS 30|Loading speech recognition model...')# already exists
logger.info('PROGRESS 40|Processor loaded — compiling neural network...')  # add if missing
logger.info('PROGRESS 50|Compiling AI model for this CPU (first run: 5-15 min)...')  # already exists
logger.info(f'PROGRESS 80|Model loaded in {elapsed:.1f}s')    # add if missing

# In warmup():
logger.info('PROGRESS 90|Warming up inference engine...')     # already exists
logger.info('PROGRESS 95|Warmup complete')                    # add if missing

# In main(), just before the input loop:
logger.info('PROGRESS 100|Ready')
logger.info('Worker ready')    # THIS EXACT STRING triggers backendReady = true in index.ts
                               # Do not change the "Worker ready" string
```

---

### Phase 3 Verification

1. With `warmup-complete` flag present, launch the app
2. Loading bar advances 0% → 100% within **90 seconds**
3. Check `%APPDATA%\omsat-c\hfcache\ovcache` — directory exists and contains `.blob` files
4. If `ovcache` is empty after a successful launch, the `CACHE_DIR` config is not persisting — check path construction and folder write permissions
5. Delete the `ovcache` folder — next launch should rebuild it and subsequent launches should be fast again

---

## Phase 4 — Runtime Performance

**Priority: MEDIUM.** Improves performance during active recording sessions and prevents memory growth.  
**Files:** `radiology-electron/src/renderer/src/hooks/useAudioRecorder.ts`, `radiology-electron/python/inference_worker.py`

---

### 4.1 — Verify error handling in `flushChunk` `[useAudioRecorder.ts]`

**WHY:** An unhandled rejection in `flushChunk` can crash the entire hook, silently stopping transcription with no user feedback. The temp file must always be cleaned up even on error.

**FIND** the `flushChunk` async function. Verify it has this structure (add missing pieces):
```typescript
const flushChunk = async () => {
  // ... buffer flatten and reset (keep reset BEFORE the await — prevents recording gaps) ...
  try {
    const result = await window.electronAPI.transcribeAudio(wavBuffer);
    if (result?.text) {
      onTranscription?.(result.text);
    } else if (result?.error) {
      console.error('[flushChunk] Backend error:', result.error);
      // Do NOT surface transient inference errors to the user — just log and continue
    }
  } catch (err) {
    console.error('[flushChunk] Transcription failed:', err);
    // Swallow — recording continues; next chunk will attempt again
  }
};
```

The temp file cleanup (`unlinkSync`) already uses `finally` per the existing code — verify this is present and leave it unchanged.

---

### 4.2 — Increase chunk interval from 5s to 8s `[useAudioRecorder.ts]`

**WHY:** On a 10th gen i5, inference takes 260–730ms per chunk. At 5s chunks there is adequate margin normally, but during the first 2–3 chunks after model load (while OpenVINO's execution graph is still warming up its JIT cache), inference can take 1–3s. 8s chunks provide buffer without meaningfully degrading transcription latency for clinical dictation, where sentences are typically >5 seconds.

**FIND** in the `onaudioprocess` handler:
```typescript
if (now - lastChunkTimeRef.current >= 5000) {
```

**REPLACE WITH:**
```typescript
// 8s chunks give inference headroom on 10th-gen i5 target hardware.
// Clinical dictation sentences are typically 6-15s — 8s captures full context.
if (now - lastChunkTimeRef.current >= 8000) {
```

---

### 4.3 — Pre-compile vocabulary regex patterns `[inference_worker.py]`

**WHY:** `applyuservocab()` currently compiles regex patterns inside the transcription loop. Python's `re` module has an internal LRU cache, but it's shared and limited. With 128 vocabulary entries, explicit pre-compilation with an application-level cache is measurably faster and predictable.

**FIND** the global variable declarations:
```python
uservocabcache = None
uservocabmtime = 0
uservocabpath = None
```

**ADD after:**
```python
_vocab_regex_cache: dict = {}  # Pre-compiled patterns keyed by lowercased wrong term
```

**FIND** the `applyuservocab()` function body — the part that iterates corrections.  
**REPLACE** the inner loop with:
```python
sorted_corrections = sorted(
    uservocab.items(),
    key=lambda x: len(x[0]),
    reverse=True  # Longest match first prevents substring collisions
)[:MAXCORRECTIONS]

for wrong, right in sorted_corrections:
    if not wrong or not right:
        continue
    if len(wrong) > MAXTERMLENGTH or len(right) > MAXTERMLENGTH:
        logger.warning(f'Skipping vocabulary entry — term exceeds max length: "{wrong[:20]}..."')
        continue
    cache_key = wrong.lower()
    if cache_key not in _vocab_regex_cache:
        try:
            _vocab_regex_cache[cache_key] = re.compile(
                r'\b' + re.escape(wrong) + r'\b',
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

**FIND** `invalidatevocabcache()`. **ADD** cache clear:
```python
def invalidatevocabcache() -> None:
    global uservocabcache, uservocabmtime, _vocab_regex_cache
    uservocabcache = None
    uservocabmtime = 0
    _vocab_regex_cache = {}  # Clear compiled patterns when vocab changes
    logger.info('Vocabulary cache and regex cache invalidated')
```

---

### Phase 4 Verification

1. Record a 10-minute session
2. Python worker memory should grow **<2 MB/min** (check in Task Manager)
3. Each transcription result should return within **1500ms** after warmup
4. Chunk timestamps in the browser console should be ~8s apart during continuous speech

---

## Phase 5 — Cleanup & Observability

**Priority: LOW.** Quality-of-life improvements that make future debugging easier.  
**Files:** `src/renderer/src/components/LoadingScreen.tsx`, `python/inference_worker.py`

---

### 5.1 — Add Retry button to error state `[LoadingScreen.tsx]`

**FIND** the error state render in `LoadingScreen.tsx` (the section shown when `status === 'error'`).  
**ADD** after the error message paragraph:
```tsx
<button
  onClick={() => (window.electronAPI as any).restartBackend?.()}
  className="mt-4 px-4 py-2 bg-accent-record text-white rounded-lg hover:opacity-80 transition-opacity text-sm font-medium"
>
  Retry
</button>
```

---

### 5.2 — Structured system info log at startup `[inference_worker.py]`

**FIND** in `loadmodel()`:
```python
logger.info(f'System: {platform.platform()}, Python {sys.version.split()[0]}')
logger.info(f'CPU count: {os.cpu_count()}')
```

**REPLACE WITH:**
```python
try:
    import openvino as ov
    ov_version = ov.__version__
except Exception:
    ov_version = 'unknown'
logger.info(
    f'System — OS: {platform.platform()} | '
    f'Python: {sys.version.split()[0]} | '
    f'CPUs: {os.cpu_count()} | '
    f'OpenVINO: {ov_version} | '
    f'OMP_NUM_THREADS: {os.environ.get("OMP_NUM_THREADS")} | '
    f'TBB_NUM_THREADS: {os.environ.get("TBB_NUM_THREADS")}'
)
```

---

## Implementation Checklist

### Phase 1 (single commit — all required together)
- [ ] 1.1 Add `killWorkerTree()` function
- [ ] 1.2 Replace `pythonWorker.kill()` in timeout callback
- [ ] 1.3 Add PID file: `PID_FILE` constant, `cleanupPreviousSession()`, write on spawn, delete on kill
- [ ] 1.4 Add `-u` flag and env vars to `spawn()` call
- [ ] 1.5 Change `PROBE_TIMEOUT_MS` from `5000` to `15000`
- [ ] 1.6 Add `omsat:restartBackend` IPC handler + preload exposure
- [ ] 1.7 Fix `fs.rmdir` → `fs.rmSync` deprecation
- [ ] 1.8 Add `freeze_support()` guard in `inference_worker.py`

### Phase 2 (after Phase 1 verified)
- [ ] 2.1 Move ALL env var settings to top of `inference_worker.py` before imports; delete duplicates
- [ ] 2.2 Update `ovconfig` with `COMPILATION_NUM_THREADS: '2'` and `AFFINITY: 'NONE'`
- [ ] 2.3 Replace `WORKER_STARTUP_TIMEOUT_MS` with first-run-aware `isFirstRun()` version

### Phase 3 (after Phase 2 verified)
- [ ] 3.1 Harden warmup-skip flag with model mtime check
- [ ] 3.2 Add explicit OpenVINO cache status logging
- [ ] 3.3 Add/verify all `PROGRESS` messages in `loadmodel()` and `warmup()`

### Phase 4 (after Phase 3 verified)
- [ ] 4.1 Verify/add try-catch in `flushChunk`
- [ ] 4.2 Change chunk interval `5000` → `8000`
- [ ] 4.3 Add `_vocab_regex_cache` and update `applyuservocab()` + `invalidatevocabcache()`

### Phase 5 (any time after Phase 1)
- [ ] 5.1 Add Retry button to `LoadingScreen` error state
- [ ] 5.2 Add structured system info log at model load

---

## Expected Outcomes After All Phases

| Metric | Before | After |
|--------|--------|-------|
| First run completion | Never (20-min timeout → broken) | 8–12 min, clean |
| `python.exe` process count during load | 12–15 (zombies) | ≤ 4 |
| App state after first-run timeout | Permanently broken until reboot | Auto-recovers on relaunch |
| Subsequent launch time | N/A (app broken) | 30–90 seconds |
| Loading bar during first run | Static, no movement | Real-time progress |
| Memory growth during recording | ~15 MB/min | < 2 MB/min |
| CPU during inference | 80–100% spikes | 40–60% spikes |
| Recovery without reboot | Not possible | Retry button in UI |
