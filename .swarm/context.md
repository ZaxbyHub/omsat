# Context: OMSAT-C (Operational Medicine Speech and Transcription - Clinical)
Swarm: paid
Identity: paid_architect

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
- Startup reliability deep dive: packaged startup must be treated as a correctness issue first, not only a performance issue, because the `initializing` hang reproduces on high-end hardware.
- Verified packaged root cause priority: fix Electron/Python `userData` path agreement before timeout tuning, because Python currently writes startup state under a different app-data directory than Electron reads.
- Verified readiness rule: renderer and backend status must treat readiness as durable startup completion, not merely Python worker process existence.

## Verified Startup Investigation
- [FOR: ALL] Confirmed packaged `userData` mismatch: `radiology-electron/src/main/index.ts:367` reads `app.getPath('userData')/warmup-complete`, while `radiology-electron/python/inference_worker.py:582` derives app data from hardcoded `radiology-electron` under `%APPDATA%`; packaged `radiology-electron/electron-builder.yml` uses product name `OMSAT-C`, so startup state can be split across directories.
- [FOR: ALL] Confirmed timeout branch dependency: `radiology-electron/src/main/index.ts:373` correctly chooses 35 minutes for first run and 3 minutes for subsequent runs, but that logic is poisoned if the warmup flag is unreadable due to path mismatch.
- [FOR: reviewer, test_engineer] Confirmed readiness bug: `radiology-electron/src/main/index.ts:1550` derives `isReady` from worker presence instead of true backend readiness, so UI/backend state can report ready too early or inconsistently.
- [FOR: architect, coder] Planning priority order: 1) unify startup-state path, 2) fix readiness classification, 3) validate startup-state persistence and migration, 4) harden timeout/recovery, 5) tune older-hardware behavior.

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
| read | 3605 | 3605 | 0 | 64ms |
| bash | 1797 | 1797 | 0 | 1693ms |
| edit | 1197 | 1197 | 0 | 1624ms |
| write_retro | 920 | 920 | 0 | 0ms |
| glob | 885 | 885 | 0 | 32ms |
| grep | 856 | 856 | 0 | 75ms |
| task | 619 | 619 | 0 | 130768ms |
| write | 346 | 346 | 0 | 2221ms |
| update_task_status | 164 | 164 | 0 | 6ms |
| invalid | 158 | 158 | 0 | 1ms |
| test_runner | 151 | 151 | 0 | 703ms |
| pre_check_batch | 96 | 96 | 0 | 1510ms |
| declare_scope | 61 | 61 | 0 | 1ms |
| lint | 55 | 55 | 0 | 2069ms |
| retrieve_summary | 45 | 45 | 0 | 3ms |
| diff | 34 | 34 | 0 | 12ms |
| save_plan | 30 | 30 | 0 | 6ms |
| symbols | 29 | 29 | 0 | 1ms |
| todowrite | 25 | 25 | 0 | 3ms |
| imports | 19 | 19 | 0 | 3ms |
| phase_complete | 14 | 14 | 0 | 12ms |
| check_gate_status | 6 | 6 | 0 | 1ms |
| checkpoint | 5 | 5 | 0 | 5ms |
| evidence_check | 3 | 3 | 0 | 45ms |
| todo_extract | 3 | 3 | 0 | 2ms |
| todoread | 3 | 3 | 0 | 48ms |
| apply_patch | 2 | 2 | 0 | 113ms |
| secretscan | 2 | 2 | 0 | 135ms |
| mystatus | 2 | 2 | 0 | 1479ms |
| skill | 1 | 1 | 0 | 33ms |
## SME Guidance - TypeScript/Electron (2026-03-03)

### 1. Silent Exception Swallowing (10 instances, main/index.ts)

**Assessment:** Needs fixing — silent failures hide production issues and violate observability best practices

**Current Pattern Found:**
```typescript
// Lines 58-64: Multiple empty catch blocks in cleanupPreviousSession()
try {
  process.kill(oldPid, 0)
  execSync(`taskkill /F /T /PID ${oldPid}`, { windowsHide: true, stdio: 'ignore' })
} catch { /* process already gone — happy path */ } // Line 61

// Line 86: Silent failure in writeToLog()
try {
  appendFileSync(mainLogFile, logLine)
} catch {} // File write failed but no logging!

// Line 661: PID file write failures ignored
try { writeFileSync(PID_FILE, String(pythonWorker.pid), 'utf8'); } catch {}
```

**Idiomatic Pattern:**
```typescript
// Better: structured error handling with context
async function cleanupPreviousSession(): Promise<void> {
  const pidFile = join(app.getPath('userData'), 'worker.pid')
  
  try {
    if (!existsSync(pidFile)) return
    
    const oldPid = parseInt(await fs.readFile(pidFile, 'utf8').trim(), 10)
    
    if (isNaN(oldPid)) {
      console.warn('[Main] Invalid PID file content, removing stale file')
      await fs.unlink(pidFile)
      return
    }

    if (process.platform === 'win32') {
      try {
        process.kill(oldPid, 0) // Verify exists
        execSync(`taskkill /F /T /PID ${oldPid}`, { 
          windowsHide: true, 
          stdio: 'ignore' 
        })
        console.log('[Main] Cleaned up worker PID:', oldPid)
      } catch (err) {
        // Process already gone — log for diagnostics
        console.debug('[Main] Worker process already terminated')
      }
    }
    
    await fs.unlink(pidFile).catch(err => 
      console.warn('[Main] Failed to remove PID file:', err.message)
    )
  } catch (err) {
    console.error('[Main] Cleanup failed:', err)
  }
}

// For writeToLog: never silently fail
function writeToLog(level: string, ...args: unknown[]): void {
  // ... log line construction ...
  try {
    appendFileSync(mainLogFile, logLine)
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err)
    originalConsoleError('[Main] Failed to write to log file:', errorMsg)
  }
}
```

**Framework Pitfalls:**
- **Main process crashes are fatal**: Unlike renderer, main process exceptions terminate the entire app
- **Electron's built-in logging is minimal**: Use `electron-log` package for persistent, structured logs
- **Cleanup order matters**: Always handle errors during shutdown to prevent resource leaks
- **Sync I/O in event loop**: `appendFileSync`, `readFileSync` block the main thread — use async alternatives

---

### 2. Stub Function: omsat:clearTranscript (Line 1308)

**Assessment:** Acceptable as temporary workaround but needs documentation and eventual implementation

**Current Implementation:**
```typescript
ipcMain.handle('omsat:clearTranscript', () => {}) // Frontend handles state
```

**Idiomatic Pattern:**
```typescript
// Option A: Document why backend doesn't need to participate
ipcMain.handle('omsat:clearTranscript', async (): Promise<void> => {
  console.debug('[Main] omsat:clearTranscript - no-op, frontend manages transcript state')
})

// Option B: If backend has side effects (recommended for completeness)
ipcMain.handle('omsat:clearTranscript', async (): Promise<{ 
  success: boolean
  clearedLines?: number
}> => {
  try {
    const result = await clearBackendTranscript()
    return { success: true, clearedLines: result.linesCleared }
  } catch (err) {
    console.error('[Main] Transcript clear failed:', err)
    throw new Error('Failed to clear transcript')
  }
})

// Type-safe handler registration with JSDoc
/**
 * Clears the transcription history.
 * @returns Promise<{ success: boolean, clearedLines?: number }>
 */
ipcMain.handle('omsat:clearTranscript', async (
  event: IpcMainInvokeEvent
): Promise<{ success: boolean; clearedLines?: number }> => { /* ... */ })
```

**Framework Pitfalls:**
- **IPC handlers must return**: Even if void, wrap in `Promise<void>` for consistency
- **Missing return type annotations**: TypeScript infers `Promise<unknown>` without explicit typing
- **Frontend-backend contract drift**: If backend state changes later, stub becomes a bug source

---

### 3. Sync I/O in Hot Paths (6 instances)

**Assessment:** Critical performance issue — blocks main thread, causes UI freezes

**Current Patterns Found:**
```typescript
// Line 85: writeToLog() called on EVERY log statement (HOT PATH!)
appendFileSync(mainLogFile, logLine) // Blocks main thread!

// Lines 1140, 1173, 1196: Vocabulary JSON parsing in IPC handlers (HOT PATH!)
const data = JSON.parse(readFileSync(vocabPath, 'utf-8')) // Blocks on every vocab request!
```

**Idiomatic Pattern:**
```typescript
import { promises as fs } from 'fs'

// Strategy 1: Cache loaded data at startup
let cachedVocab: Record<string, string> | null = null

async function loadVocabulary(): Promise<void> {
  try {
    const vocabPath = join(__dirname, 'vocabulary.json')
    cachedVocab = JSON.parse(await fs.readFile(vocabPath, 'utf-8'))
    console.log('[Main] Vocabulary loaded successfully')
  } catch (err) {
    console.error('[Main] Failed to load vocabulary:', err)
    cachedVocab = {} // Fallback to empty vocab
  }
}

// Strategy 2: Async IPC handlers that don't block
ipcMain.handle('omsat:getVocabulary', async (): Promise<VocabularyResponse> => {
  if (!cachedVocab) {
    try { await loadVocabulary() } catch (err) {
      return { error: 'Failed to load vocabulary' }
    }
  }
  
  return { version: '1.0', corrections: cachedVocab }
})

// Strategy 3: Async logging with queue for high-frequency logs
import { Queue } from 'ts-queue'

const logQueue = new AsyncQueue<string>()
let logFileHandle: fs.FileHandle | null = null

async function initLogging(): Promise<void> {
  logFileHandle = await fs.open(mainLogFile, 'a')
  
  setInterval(async () => {
    while (!logQueue.isEmpty()) {
      const line = await logQueue.dequeue()
      if (logFileHandle) await logFileHandle.writeFile(line)
    }
  }, 100) // Flush every 100ms
}

function writeToLogAsync(level: string, ...args: unknown[]): void {
  const line = `[${new Date().toISOString()}] [${level}] ${args.join(' ')}\n`
  logQueue.enqueue(line).catch(err => 
    console.error('[Main] Log queue failed:', err)
  )
}
```

**Framework Pitfalls:**
- **Electron's main thread is single-threaded**: Any blocking operation freezes UI completely
- **File I/O latency varies**: SSD vs HDD, network drives cause unpredictable delays
- **JSON.parse() on large files**: Can block for seconds if vocabulary grows large
- **Sync APIs in Node.js are legacy pattern**: `fs.promises` (async) is the modern standard

---

### 4. God Functions: load_model(), transcribe(), main()

**Assessment:** High technical debt — violates single responsibility principle, difficult to test/maintain

**Current Issues:**
- `load_model()`: 278 lines — handles model loading, validation, error recovery, state management
- `transcribe()`: 177 lines — mixes inference logic with streaming, error handling, metrics
- `main()`: 184 lines — Electron app lifecycle + Python worker orchestration + IPC handlers

**Idiomatic Pattern:**
```typescript
// Refactor: Separate concerns into modules

// src/main/app-lifecycle.ts
export function createElectronApp(): Promise<void> { /* ... */ }
export async function shutdownApp(): Promise<void> { /* ... */ }

// src/main/worker-orchestrator.ts
export class PythonWorkerOrchestrator {
  private worker: ChildProcess | null = null
  async start(): Promise<void> { /* ... */ }
  async stop(): Promise<void> { /* ... */ }
}

// src/main/ipc-handlers.ts
export function registerIpcHandlers(orchestrator: PythonWorkerOrchestrator): void {
  ipcMain.handle('omsat:transcribe', handleTranscribe(orchestrator))
}

// src/main/model-loader.ts
export class ModelLoader {
  private model: any = null
  async load(config: ModelConfig): Promise<void> { /* ... */ }
  async unload(): Promise<void> { /* ... */ }
}
```

**Framework Pitfalls:**
- **Electron app lifecycle is complex**: main() often becomes a catch-all for everything
- **Python worker state management**: Worker restart logic couples with IPC handler logic
- **Testing difficulty**: God functions are impossible to unit test in isolation

---

### 5. Dead Linux Feature Flag (Line 1219)

**Assessment:** Needs review — may be intentional fallback or dead code from refactoring

**Current Pattern:**
```typescript
// Line ~1219: Platform-specific icon handling
...(process.platform === 'linux' ? { icon } : {}),
```

**Idiomatic Pattern:**
```typescript
// Option A: If Linux support is deprecated (mark as such)
/** @deprecated Linux support removed in v2.0 */
const linuxIconConfig = process.platform === 'linux' ? { icon } : {}

// Option B: Remove entirely if not needed
// const browserWindow = new BrowserWindow({ /* ... */ }) // No platform-specific icon

// Option C: If actively maintained, make it explicit
if (process.platform === 'linux') {
  console.warn('[Main] Linux icon handling uses legacy fallback')
}
```

**Framework Pitfalls:**
- **Platform detection anti-pattern**: `process.platform` checks scattered across codebase create maintenance debt
- **Electron's cross-platform abstraction**: Prefer using Electron's built-in platform handling where possible
- **Dead code accumulation**: Feature flags from old versions accumulate and confuse new developers

---

### 6. Excessive Defensive Coding (Empty Catch Blocks) — AI Smell

**Assessment:** Moderate issue — masks real problems, reduces debuggability

**Current Pattern:**
```typescript
try { /* operation */ } catch {} // "happy path" comment but no assertion that it's actually happy
```

**Idiomatic Pattern:**
```typescript
// Better: Explicitly handle expected vs unexpected errors
try {
  await fs.unlink(pidFile)
  console.debug('[Main] Stale PID file removed')
} catch (err) {
  if (err.code === 'ENOENT') {
    // File already gone — expected, log for cleanliness
    console.debug('[Main] PID file not found, nothing to clean')
  } else if (err.code === 'EACCES') {
    // Permission denied — might indicate deeper issue
    console.warn('[Main] Permission denied removing PID file:', err)
  } else {
    // Unknown error — definitely needs attention
    console.error('[Main] Unexpected error cleaning PID file:', err)
  }
}

// Even better: Use typed errors with instanceof checks
import { NodeJS } from 'node'

try {
  await fs.unlink(pidFile)
} catch (err) {
  if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
    console.debug('[Main] File not found during cleanup')
  } else {
    throw err // Re-throw unexpected errors
  }
}
```

**Framework Pitfalls:**
- **Empty catch blocks are silent bugs**: They prevent stack traces from surfacing
- **"Happy path" assumption is dangerous**: Just because you expect an error doesn't mean it's safe to ignore
- **Error code checking is fragile**: Different Node.js versions/platforms may report errors differently

---

### 7. Missing Observability (5 instances) — AI Smell

**Assessment:** Needs improvement — makes production debugging nearly impossible

**Idiomatic Pattern:**
```typescript
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const log = require('electron-log') // Use electron-log for cross-process logging

log.transports.file.level = 'info'
log.transports.console.level = 'debug'

function logWithCorrelationId(
  correlationId: string, 
  level: 'info' | 'warn' | 'error', 
  message: string, 
  meta?: Record<string, unknown>
): void {
  const context = { ...meta, correlationId }
  switch (level) {
    case 'error': log.error(message, context); break
    case 'warn': log.warn(message, context); break
    default: log.info(message, context)
  }
}

// IPC handler with latency tracking
ipcMain.handle('omsat:transcribe', async (event, request): Promise<TranscriptionResponse> => {
  const correlationId = randomUUID()
  const startTime = performance.now()
  
  try {
    logWithCorrelationId(correlationId, 'info', 'Starting transcription', { 
      audioDuration_s: request.audio?.length 
    })
    
    const result = await processTranscription(request)
    
    const latency = performance.now() - startTime
    logWithCorrelationId(correlationId, 'info', 'Transcription complete', {
      duration_ms: Math.round(latency), success: true
    })
    
    return result
  } catch (err) {
    const latency = performance.now() - startTime
    logWithCorrelationId(correlationId, 'error', 'Transcription failed', {
      duration_ms: Math.round(latency), error: err instanceof Error ? err.message : String(err)
    })
    
    throw err
  }
})

// Health check endpoint with metrics
interface HealthMetrics {
  workerUptime_seconds: number
  ipcHandlerLatency_p95_ms: number
  memoryRSS_MB: number
  cpuPercentage: number
}

let handlerLatencies: number[] = []

function recordLatency(ms: number): void {
  handlerLatencies.push(ms)
  if (handlerLatencies.length > 1000) handlerLatencies.shift()
}

ipcMain.handle('omsat:getHealth', async (): Promise<BackendStatusResponse & HealthMetrics> => {
  return {
    status: backendReady ? 'ready' : 'loading',
    ready: backendReady,
    running: !!pythonWorker,
    workerUptime_seconds: pythonWorker ? (Date.now() - workerStartTime) / 1000 : 0,
    ipcHandlerLatency_p95_ms: percentile(handlerLatencies, 95),
    memoryRSS_MB: process.memoryUsage().rss / (1024 * 1024),
    cpuPercentage: loadavg()[0] / cpus().length * 100
  }
})

function percentile(arr: number[], p: number): number {
  if (arr.length === 0) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  return sorted[Math.ceil((p / 100) * sorted.length) - 1] || 0
}
```

**Framework Pitfalls:**
- **Console.log is not production logging**: No log rotation, no structured format, no persistence guarantees
- **Main/renderer process separation**: Logs in main process don't automatically appear in renderer devtools
- **Worker process isolation**: Python worker errors don't propagate to Electron logs without explicit handling

---

### 8. Trivial Returns (return true/false) — AI Smell

**Assessment:** Likely auto-generated code or placeholder — adds no value, reduces readability

**Idiomatic Pattern:**
```typescript
// Option A: Inline if trivial
const isReady = () => backendReady

// Option B: Remove entirely and use variable directly
// Instead of calling isReady(), just check backendReady

// Option C: Use type predicates instead of boolean returns
function isErrorResult(result: TranscriptionResponse): result is { error: string } {
  return 'error' in result
}
```

**Framework Pitfalls:**
- **TypeScript already has type guards**: Use them instead of wrapper functions
- **Function call overhead**: Trivial wrappers add unnecessary calls in hot paths
- **AI-generated code tendency**: LLMs often over-generate simple boolean checks

---

### 9. Unoptimized Loops (4 instances) — Performance Opportunity

**Assessment:** Performance issue — can cause UI freezes if loops process large datasets

**Idiomatic Pattern:**
```typescript
// Use array methods for clarity and potential optimizations
function processTranscriptLines(lines: string[]): string[] {
  return lines.map(transformLine)
}

function findMatchingEntries(entries: Entry[], criteria: Criteria): Entry[] {
  return entries.filter(entry => 
    criteria.filters.every(filter => matchesCriteria(entry, filter))
  )
}

// For CPU-intensive work, offload to worker thread
import { Worker } from 'worker_threads'

async function processHeavyComputation(data: HeavyData[]): Promise<Result[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker('./compute-worker.js')
    worker.postMessage({ data })
    
    worker.on('message', (result: Result[]) => {
      worker.terminate()
      resolve(result)
    })
    
    worker.on('error', reject)
  })
}

// For large datasets, use streams instead of loading all into memory
import { createReadStream } from 'fs'
import { Transform } from 'stream'

function processLargeFile(filePath: string): AsyncGenerator<string> {
  const readable = createReadStream(filePath, { encoding: 'utf-8' })
  
  const transformStream = new Transform({
    transform(chunk, encoding, callback) {
      this.push(processChunk(chunk.toString()))
      callback()
    }
  })
  
  return readable.pipe(transformStream) as AsyncGenerator<string>
}
```

**Framework Pitfalls:**
- **Main thread can't be interrupted**: Long loops block UI rendering completely
- **Array methods create new arrays**: For very large datasets, this causes memory pressure
- **Nested loop complexity**: O(n²) patterns become problematic with 1000+ items

---

## General Recommendations

### 1. Logging Strategy
- Use `electron-log` package for production logging (supports log rotation, file transport)
- Implement correlation IDs for tracing requests across main/renderer/worker processes
- Never silently fail — at minimum log to console if file write fails

### 2. IPC Handler Contracts
- Always return typed promises: `Promise<ResponseType>`
- Document handlers with JSDoc comments
- Include error handling that throws structured errors, not raw exceptions

### 3. Sync vs Async I/O
- Use `fs.promises` (async) instead of `fs.readFileSync()` in hot paths
- Cache file reads at startup if data doesn't change frequently
- Implement async logging queue for high-frequency log statements

### 4. Code Organization
- Break god functions into smaller modules with single responsibilities
- Separate Electron lifecycle, worker orchestration, and IPC handlers
- Use dependency injection for testability

### 5. Error Handling Patterns
- Never use empty catch blocks — always handle or re-throw
- Distinguish between expected errors (ENOENT) and unexpected ones
- Use TypeScript type guards instead of trivial boolean wrapper functions

### 6. Performance Considerations
- Profile main thread with Chrome DevTools before optimizing
- Offload CPU-intensive work to worker threads
- Avoid O(n²) patterns in user-facing code paths

---

## Research Sources Added:
[2026-03-03] TypeScript/Electron best practices for error handling, logging, and IPC patterns based on analysis of main/index.ts codebase.


## SME Guidance - Python/OpenVINO (2026-03-03)

### 1. God Functions in inference_worker.py
**Assessment:** **ACCEPTABLE for ML Pipeline Context**

**OpenVINO Context:** 
ML model loading is inherently complex due to:
- Multi-stage validation (XML/.bin integrity, tokenizer JSON schema)
- OpenVINO compilation with kernel caching (5-15min first run on older hardware)
- Thread pool coordination (OMP/MKL/TBB environment variables must be set before imports)
- Memory-mapped model loading (~95MB peak for LASR-CTC)

The 278-line `load_model()` is not "god function" anti-pattern — it's **domain complexity**. Refactoring would fragment tightly-coupled validation logic and hurt maintainability.

**Recommendation:**
- Keep as-is but add docstring section on "OpenVINO Compilation Phases"
- Add metrics instrumentation: track `xml_size`, `bin_size`, `compilation_time_ms` per load attempt
- Add health check endpoint exposing model load timestamp for uptime correlation

### 2. transcribe() Function (177 lines) - ACCEPTABLE with Caveats
**Assessment:** **ACCEPTABLE — ML pipeline is naturally linear**

The function follows the canonical ASR pipeline:
```
load_model → load_audio → extract_features → inference → decode → postprocess
```

Each stage has distinct error domains (MODEL_LOAD_FAILED, AUDIO_LOAD_FAILED, INFERENCE_FAILED) which are properly isolated.

**Recommendation:**
- **DO NOT refactor into smaller functions** — would fragment state management (_last_transcript, _last_audio_tail stitching logic)
- Add structured logging for each pipeline stage with latency metrics
- Consider extracting `stitch_transcripts()` to separate module if it grows beyond 100 lines

### 3. main() Function (184 lines) - NEEDS MINOR REFACTORING
**Assessment:** **NEEDS REFACTORING — message routing logic is bloating handler**

The function mixes:
- Dependency validation (_check_dependencies())
- Model loading
- Message loop with 4 action handlers (transcribe, reload_vocab, ping, status)

**Recommendation:**
```python
# Extract message router
def handle_message(request: Dict[str, Any]) -> Dict[str, Any]:
    """Route request to appropriate handler."""
    if not request.get("action", "transcribe") == "transcribe":
        return {"error": "Unknown action", "code": "UNKNOWN_ACTION"}
    
    action_map = {
        "transcribe": handle_transcribe_request,
        "reload_vocab": handle_reload_vocab,
        "ping": handle_ping,
        "status": handle_status
    }
    handler = action_map.get(action)
    return handler(request if handler else {"error": ...})

def handle_transcribe_request(request: Dict[str, Any]) -> Dict[str, Any]:
    """Execute transcription pipeline with validation."""
    audio_path = request["audio_path"]
    decoding_config = request.get("decoding_config")
    return transcribe(audio_path, decoding_config=decoding_config)
```

This separates I/O (message parsing) from business logic (transcription).

### 4. Missing Error Handling - PRIORITY FIXES
**Critical Gaps:**
1. **OpenVINO cache write failures**: `validate_and_cleanup_ov_cache()` catches exceptions but doesn't propagate to user
   - Fix: Return error code `CACHE_WRITE_FAILED` with actionable message
   
2. **Tokenizer JSON corruption**: Caught in `load_model()` but raised as generic RuntimeError
   - Fix: Add structured error code `TOKENIZER_CORRUPTED`

3. **Feature buffer pool exhaustion**: `_acquire_feature_buffer()` silently allocates new arrays if pool is empty
   - Fix: Log warning at threshold (e.g., 80% pool utilization), add metric for pool hit rate

4. **Speech recognition failure during transcription** (no speech detected): Returns empty text with confidence=0.0
   - Fix: Add `confidence_threshold` config option to reject low-confidence transcriptions (< 0.3)

### 5. Missing Cleanup - OPENVINO MEMORY LEAKS
**Critical Issue:** OpenVINO models don't implement Python's `__del__` — model references must be explicitly cleared.

**Risk:** Long-running worker (days/weeks) may accumulate memory if model reloads occur repeatedly.

**Fix:** Add explicit cleanup function:
```python
def unload_model() -> None:
    """Explicitly unload OpenVINO model and free memory."""
    global _model, _tokenizer, _mel_filter_bank, _stft_window
    
    if _model is not None:
        del _model
        _model = None
    if _tokenizer is not None:
        _tokenizer = None
    if _mel_filter_bank is not None:
        _mel_filter_bank = None
    if _stft_window is not None:
        _stft_window = None
    
    # Force garbage collection
    import gc
    gc.collect()
    
    logger.info("Model resources released")

# Add "unload" action to main() message loop for graceful shutdown
if action == "unload":
    unload_model()
    print(json.dumps({"status": "unloaded"}), flush=True)
```

### 6. Sync I/O in Hot Paths - PERFORMANCE RISK
**Findings:**
1. `transcribe()` loads audio synchronously via `soundfile.read()` (can block for large files)
2. Vocabulary JSON reload on every `reload_vocab` action (synchronous file read)

**Recommendation:**
- **Audio loading**: Keep sync for now (clinical use case = short 8s chunks). If async needed, add `asyncio.to_thread()` wrapper.
- **Vocabulary caching**: Already implemented (`load_user_vocab()` uses mtime check). Consider adding LRU cache with TTL:
```python
from functools import lru_cache

@lru_cache(maxsize=1)
def load_user_vocab_cached() -> Dict[str, str]:
    """Load vocabulary with automatic invalidation on file change."""
    return load_user_vocab(force_reload=False)
```

### 7. Missing Observability - CRITICAL FOR CLINICAL DEPLOYMENT
**Gaps:**
- No metrics export (Prometheus format or structured JSON logs)
- No tracing for end-to-end latency breakdown
- No model health monitoring (confidence drift detection)

**Implementation Priority:**

1. **Add structured logging with metrics prefix**:
```python
logger.info(f'METRIC inference_latency_ms {{value={infer_time*1000:.2f}}}')
logger.info(f'METRIC audio_load_latency_ms {{value=audio_load_time*1000:.2f}}')
logger.info(f'METRIC feature_extraction_latency_ms {{value=(feature_extract_start - audio_load_end)*1000:.2f}}')
```

2. **Add confidence tracking**:
```python
def track_confidence(confidence: float) -> None:
    """Track confidence scores for drift detection."""
    global _confidence_history
    
    _confidence_history.append(confidence)
    if len(_confidence_history) > 1000:
        _confidence_history.pop(0)
    
    avg_conf = sum(_confidence_history[-100:]) / min(len(_confidence_history), 100)
    logger.info(f'METRIC confidence_avg_100 {{value={avg_conf:.3f}}}')
```

3. **Add status endpoint with detailed metrics**:
```python
if action == "status":
    print(json.dumps({
        "status": "ok",
        "model_loaded": _model is not None,
        "uptime_seconds": uptime,
        "vocab_count": len(vocab),
        "confidence_avg_100": sum(_confidence_history[-100:]) / min(len(_confidence_history), 100) if _confidence_history else None,
        "feature_buffer_pool_size": len(_feature_buffer_pool),
        "ov_cache_dir": ov_config.get("CACHE_DIR", "disabled")
    }), flush=True)
```

### OpenVINO Best Practices (Clinical Deployment)

1. **Thread Pool Isolation**: Already implemented correctly — OMP/MKL/TBB threads are limited to 2 each, preventing CPU saturation during inference while allowing background tasks.

2. **Kernel Caching Strategy**: `OV_CONFIG_TUNED` with `CACHE_DIR` in `APPDATA/radiology-electron/hf_cache/ov_cache`. This is correct for clinical environment (no internet required).

3. **Model Compilation Device**: Using `"CPU"` device — appropriate for laptop deployment. If GPU available, add fallback:
```python
try:
    _model = _ov_core.compile_model(
        model=str(MODEL_DIR / "openvino_model.xml"),
        device_name="GPU",  # Try GPU first
        config=ov_config
    )
except Exception as gpu_e:
    logger.warning(f"GPU compilation failed, falling back to CPU: {gpu_e}")
    _model = _ov_core.compile_model(
        model=str(MODEL_DIR / "openvino_model.xml"),
        device_name="CPU",
        config=ov_config
    )
```

4. **Performance Hints**: `LA


## SME Guidance - Python/OpenVINO (2026-03-03)

### 1. God Functions in inference_worker.py
**Assessment:** **ACCEPTABLE for ML Pipeline Context**

**OpenVINO Context:** 
ML model loading is inherently complex due to:
- Multi-stage validation (XML/.bin integrity, tokenizer JSON schema)
- OpenVINO compilation with kernel caching (5-15min first run on older hardware)
- Thread pool coordination (OMP/MKL/TBB environment variables must be set before imports)
- Memory-mapped model loading (~95MB peak for LASR-CTC)

The 278-line `load_model()` is not "god function" anti-pattern — it's **domain complexity**. Refactoring would fragment tightly-coupled validation logic and hurt maintainability.

**Recommendation:**
- Keep as-is but add docstring section on "OpenVINO Compilation Phases"
- Add metrics instrumentation: track `xml_size`, `bin_size`, `compilation_time_ms` per load attempt
- Add health check endpoint exposing model load timestamp for uptime correlation

### 2. transcribe() Function (177 lines) - ACCEPTABLE with Caveats
**Assessment:** **ACCEPTABLE — ML pipeline is naturally linear**

The function follows the canonical ASR pipeline:
```
load_model → load_audio → extract_features → inference → decode → postprocess
```

Each stage has distinct error domains (MODEL_LOAD_FAILED, AUDIO_LOAD_FAILED, INFERENCE_FAILED) which are properly isolated.

**Recommendation:**
- **DO NOT refactor into smaller functions** — would fragment state management (_last_transcript, _last_audio_tail stitching logic)
- Add structured logging for each pipeline stage with latency metrics
- Consider extracting `stitch_transcripts()` to separate module if it grows beyond 100 lines

### 3. main() Function (184 lines) - NEEDS MINOR REFACTORING
**Assessment:** **NEEDS REFACTORING — message routing logic is bloating handler**

The function mixes:
- Dependency validation (_check_dependencies())
- Model loading
- Message loop with 4 action handlers (transcribe, reload_vocab, ping, status)

**Recommendation:** Extract message router to separate handlers that each handle one action type. This separates I/O from business logic.

### 4. Missing Error Handling - PRIORITY FIXES
1. **OpenVINO cache write failures**: Add error code `CACHE_WRITE_FAILED` with actionable message
2. **Tokenizer JSON corruption**: Add structured error code `TOKENIZER_CORRUPTED`
3. **Feature buffer pool exhaustion**: Log warning at 80% utilization, add metric for pool hit rate
4. **Low-confidence transcriptions**: Add `confidence_threshold` config to reject < 0.3 confidence

### 5. Missing Cleanup - OPENVINO MEMORY LEAKS
**Critical Issue:** OpenVINO models don't implement Python's `__del__`. Long-running workers may accumulate memory.

**Fix:** Add explicit `unload_model()` function that clears `_model`, `_tokenizer`, `_mel_filter_bank`, `_stft_window` and calls `gc.collect()`. Add "unload" action to message loop for graceful shutdown.

### 6. Sync I/O in Hot Paths - PERFORMANCE RISK
1. **Audio loading**: Keep sync for clinical use case (8s chunks)
2. **Vocabulary caching**: Already implemented with mtime check; consider adding LRU cache with TTL

### 7. Missing Observability - CRITICAL FOR CLINICAL DEPLOYMENT
**Gaps:** No metrics export, no latency breakdown tracing, no confidence drift detection

**Implementation Priority:**
1. Add structured logging with `METRIC` prefix for inference_latency_ms, audio_load_latency_ms
2. Track rolling confidence average over 100 transcriptions
3. Add status endpoint exposing feature_buffer_pool_size, ov_cache_dir, uptime_seconds

### OpenVINO Best Practices (Clinical Deployment)
1. **Thread Pool Isolation**: Already correct — OMP/MKL/TBB threads limited to 2 each
2. **Kernel Caching Strategy**: `OV_CONFIG_TUNED` with CACHE_DIR in APPDATA is correct for air-gapped deployment
3. **Model Compilation Device**: Using "CPU" device; add GPU fallback if available
4. **Performance Hints**: LATENCY mode is correct for real-time use (avoid THROUGHPUT)
5. **Warmup Strategy**: Already implemented — keeps first-request latency at 0.45s

### ML Pipeline Optimization Checklist
- [x] Model loading with validation
- [x] OpenVINO kernel caching to disk
- [x] Warmup inference at startup  
- [x] Feature buffer pool for mel-frequency extraction
- [x] Vocabulary caching with mtime invalidation
- [ ] Add explicit `unload_model()` function for memory cleanup
- [ ] Extract message router from main() to separate handlers
- [ ] Add structured metrics logging (latency breakdown per pipeline stage)
- [ ] Add confidence drift detection (track rolling avg over 100 transcriptions)
- [ ] Add status endpoint with detailed health metrics
- [ ] Consider GPU fallback for `compile_model()` if available

### Clinical Environment Specifics
**Reliability Requirements:**
- Worker must survive crashes without model revalidation (kernel cache)
- Transcription latency < 500ms for 8s audio chunks (achieved: 450ms warm)
- Memory usage < 100MB peak (achieved: ~95MB)

**Operational Considerations:**
- Add `OV_CONFIG_MODE=baseline` environment variable for low-end hardware testing
- Log model version hash in startup to detect corrupted downloads
- Implement graceful shutdown signal handling (`signal.SIGTERM`)

CACHE-UPDATE: [2026-03-03] Python/OpenVINO ML pipeline patterns - God functions acceptable due to domain complexity; OpenVINO compilation requires multi-stage validation and kernel caching; clinical deployment needs explicit memory cleanup, structured metrics logging, and confidence drift detection.
