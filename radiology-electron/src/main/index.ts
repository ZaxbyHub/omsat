import { createHash } from "node:crypto";
import { cpus, freemem, totalmem } from "node:os";
import {
	captureProcessIdentity,
	computeCpuPercentage,
	computeRestartDelayMs,
	createLogEngine,
	createStartupLineBuffer,
	cleanupStaleWorker,
	escalateKillTree,
	filterWorkerStderr,
	parsePidRecord,
	serializePidRecord,
	waitForExit,
	type LifecycleDeps,
} from "./worker-lifecycle";
import {
	createVocabularyStore,
	importLegacyVocabulary,
	STAGED_VOCAB_TMP_MIN_AGE_MS,
	VocabularyLimitError,
	validateVocabularyAction,
	VocabularyActionSchema,
	type VocabularyData,
} from "./vocabulary";
import {
	createIpcGuard,
	createIpcHandlerRegistrar,
	isSafeExternalUrl,
	validateIpcNamespace,
} from "./ipc-registry";
import {
	app,
	BrowserWindow,
	Menu,
	ipcMain,
	shell,
	systemPreferences,
} from "electron";
import { z } from "zod";
import { resolveBackend, type BackendStages } from "../shared/backend";
import { createWorkerStageSnapshot } from "./worker-stage-snapshot";
import { isTranscriptionErrorCode } from "../shared/error-codes";
import { isValidTranscriptionResponse, type TranscriptionResponse } from "../shared/types";
import {
	BackendInfoResponseSchema,
	ProtocolReader,
	encodeAudioHeader,
	encodeRequest,
} from "./protocol-reader";
import {
	createWorkerState,
	raceSessionReady,
	WorkerStartupTimeoutError,
	type SpawnRoutineContext,
	type WorkerSession,
} from "./worker-state";
import {
	HEALTH_PING_INTERVAL_MS,
	HEALTH_PING_TIMEOUT_MS,
	STDIN_DRAIN_TIMEOUT_MS,
	StdinDrainTimeoutError,
	WORKER_STABLE_UPTIME_MS,
	buildWorkerEnv,
	bundledRuntimeEnv,
	isBundledPythonRuntime,
	createPongTracker,
	describeWorkerStartupError,
	isNonRetryableWorkerError,
} from "./worker-supervision";
import { checkBundledRuntimeComplete } from "./runtime-integrity";

// CRITICAL: Ensure audio input is enabled in Chromium
// These flags override any defaults that might disable audio
app.commandLine.appendSwitch("enable-features", "AudioServiceOutOfProcess");
app.commandLine.appendSwitch("disable-features", "AudioServiceSandbox");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
// Offline invariant at the network layer: without this, Chromium follows the
// Windows "automatically detect settings" proxy mode at startup and runs WPAD
// discovery (DHCP queries and DNS lookups for "wpad"; on a network that
// answers, a PAC script fetch). The app never needs a proxy: it makes no
// network requests at all. Pinned by __tests__/offline-network.test.ts and
// the Windows CI net-log check (scripts/check-startup-netlog.py).
app.commandLine.appendSwitch("no-proxy-server");

import { exec as execCallback, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, lstatSync, statSync, mkdtempSync, renameSync, rmSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { once } from "node:events";
import { promisify } from "node:util";
import { electronApp, is, optimizer } from "@electron-toolkit/utils";
import type { IpcMainInvokeEvent } from "electron";
import icon from "../../resources/icon.png?asset";
import { MAX_AUDIO_FRAME_BYTES } from "../shared/protocol-limits";
import { isKeepRange, keepRangePayload, type KeepRange } from "../shared/keep-range";

// Single-instance lock (issue #37 F-006): a second instance must never race
// the first for the worker.pid session, the model worker, or the microphone.
// When the lock is refused we quit immediately — before whenReady work, the
// window, or any spawn side effect can run (the whenReady guard below is
// defense in depth: the early app.quit() normally prevents ready entirely).
// Scope note (PRR-004 review disposition): module-scope DECLARATIONS still
// evaluate on a refused instance — most are pure bindings; the vocabulary
// store's userData path read is the one deliberate exception, documented at
// its site below.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
	app.quit();
} else {
	app.on("second-instance", () => {
		// Focus the existing window instead of opening a new one. No CLI-argv
		// forwarding: the app has no file-open surface (kept minimal by design).
		if (mainWindow) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.focus();
		}
	});
}

// Per-instance, per-launch session token (issue #37 F-006): stamps every pid
// record this instance writes so cross-session cleanup can never kill a
// worker belonging to the CURRENT session (the restart window: a fresh
// record written during a kill escalation must survive the follow-up
// cleanup of the SAME instance).
const SESSION_TOKEN = `${process.pid.toString(36)}-${Date.now().toString(36)}`;

// Platform predicate (issue #37 F-101): one helper instead of scattered raw
// process.platform literals. The detached-spawn `!== "win32"` site below is a
// pinned frozen shape (worker-lifecycle wiring guard) and stays literal.
const isWindows = (): boolean => process.platform === "win32";

// PID file path for cross-session orphan cleanup — resolved LAZILY on first
// use (issue #37 F-024): app.getPath("userData") at module scope runs before
// Electron has finished bootstrapping the app metadata, and the hygiene gate
// pins no eager module-level app.getPath before whenReady. Scope (PRR-004
// review disposition): this lazy pattern covers the pid-file and main-log
// paths; the vocabulary store's userData path is the documented exception —
// it is derived at module scope by createVocabularyStore (evaluated on a
// continuation line, invisible to the C11 same-line regex) and is left eager
// deliberately: deferring store construction would defer an initialization
// side effect with wider blast radius than two pure path consts.
let pidFilePath: string | null = null;
function getPidFile(): string {
	return (pidFilePath ??= join(app.getPath("userData"), "worker.pid"));
}

// Bounded async shell exec (issue #37 F-013): the promisified child_process
// exec — every formerly-synchronous shell site goes through this so the
// Electron main thread never blocks on a command.
const execAsync = promisify(execCallback);

// Injected OS boundary for the worker-lifecycle core (issue #13): keeps the
// Windows/POSIX branches unit-testable from any host.
const lifecycleDeps: LifecycleDeps = {
	platform: process.platform,
	exec: async (command) => {
		try {
			// Bounded: a hung PowerShell (cold .NET start, AV scan) must never
			// freeze the Electron main thread — identity work is best-effort
			// and now ASYNC (issue #37 F-013): only the awaiting capture
			// waits, never the event loop.
			const { stdout } = await execAsync(command, {
				windowsHide: true,
				timeout: 10000,
			});
			return stdout.toString().trim();
		} catch {
			return null;
		}
	},
	readTextFile(path) {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return null;
		}
	},
	fileExists: (path) => existsSync(path),
	unlinkFile(path) {
		try {
			unlinkSync(path);
		} catch {
			/* already gone */
		}
	},
	writeTextFile: (path, data) => writeFileSync(path, data, "utf8"),
	renameFile: (from, to) => renameSync(from, to),
	killProcess(pid, signal) {
		process.kill(pid, signal as NodeJS.Signals);
	},
	isProcessAlive(pid) {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	},
	killProcessGroup(pid, signal) {
		process.kill(-pid, signal as NodeJS.Signals);
	},
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	warn: (message) => console.warn(message),
	info: (message) => console.log(message),
};

/**
 * Writes the identity-bearing pid record atomically (tmp + rename). Async
 * (issue #37 F-013): identity capture shells out asynchronously, so callers
 * schedule this OFF the spawn-critical path (setImmediate void-call form).
 */
// Exported for the pid-write-retry suite (PRR-001 pin): the retry path needs
// direct driving with a mocked node:fs.
export async function writePidRecord(pid: number, exe: string): Promise<void> {
	const pidFile = getPidFile();
	const tmp = `${pidFile}.tmp`;
	try {
		const { startTime } = await captureProcessIdentity(pid, lifecycleDeps);
		if (startTime === null) {
			console.error(
				`[PID file] Could not capture process identity for pid ${pid} — no pid record written; this worker becomes a cross-session orphan that the next session's cleanup will NOT kill (identity unverifiable, fail-safe)`,
			);
			return;
		}
		writeFileSync(
			tmp,
			serializePidRecord({
				pid,
				start_time: startTime,
				exe,
				session_token: SESSION_TOKEN,
			}),
			"utf8",
		);
		try {
			renameSync(tmp, pidFile);
		} catch (err) {
			// PRR-001 (PR #54 review): the worker's startup .tmp sweep can unlink
			// this staged file inside the microsecond write->rename window
			// (sub-ms alignment of two independent multi-second timelines — the
			// bounded identity exec vs the worker's import+model-load boot). One
			// rewrite+rename self-heals it; any second failure falls through to
			// the fail-safe catch below.
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				writeFileSync(
					tmp,
					serializePidRecord({
						pid,
						start_time: startTime,
						exe,
						session_token: SESSION_TOKEN,
					}),
					"utf8",
				);
				renameSync(tmp, pidFile);
			} else {
				throw err;
			}
		}
	} catch (err) {
		// Clean up the staged tmp so a failed rename cannot leave debris
		// beside the real record (next spawn would overwrite it anyway).
		try {
			unlinkSync(tmp);
		} catch {
			/* nothing to clean */
		}
		// CRITICAL: Never swallow exceptions — log the failure
		const errorMsg = err instanceof Error ? err.message : String(err);
		console.error(`[PID file write failed]: ${errorMsg}. PID: ${pid}`);
	}
}

// Vocabulary store (issue #14): atomic tmp+rename writes, a live in-memory
// cache that add/delete/get share, and the worker notification — one
// primitive instead of three drifting code paths.
const vocabularyStore = createVocabularyStore({
	vocabPath: join(app.getPath("userData"), "user_vocab.json"),
	notifyWorker: notifyPythonWorkerVocabChanged,
});

// Memory tracking for process metrics (tracks delta, not absolute value)
let lastReportedMemoryMB = 0;

// CRITICAL: Error boundary wrapper for IPC handlers (S2-08)
// Ensures errors don't crash the main process and provides structured error responses
function withErrorBoundary<A extends unknown[], T>(
	handler: (event: IpcMainInvokeEvent, ...args: A) => Promise<T> | T,
	contextName: string,
): (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> {
	return async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
		try {
			console.log(`[${contextName}] Handling request`);
			const result = await handler(event, ...(args as A));
			console.log(`[${contextName}] Request completed successfully`);
			return result;
		} catch (err) {
			console.error(`[${contextName}] Error:`, err);
			const error = err instanceof Error ? err : new Error(String(err));
			return {
				error: `Internal error in ${contextName}`,
				code: "INTERNAL_ERROR",
				message: error.message,
			};
		}
	};
}

// CRITICAL: IPC handler isolation - namespace validation moved to
// ./ipc-registry (issue #14, the single registry source)

// CRITICAL: Worker integrity verification (S2-05)
// Pre-computed SHA-256 hash of the Python worker script (LF-normalized)
// Hash is computed over LF-normalized content so it is platform-independent
// (Windows git autocrlf produces CRLF on checkout; we normalize before hashing)
// The stale placeholder constant that used to sit here is gone: the pin of
// record is EXPECTED_PYTHON_WORKER_HASH below, rewritten by
// scripts/inject-worker-hash.js (PIN_PATTERN matches this exact declaration).
const EXPECTED_PYTHON_WORKER_HASH = "bb65ffd09fe7bba901cc184867907f8c22e646f1d1a40c8092c4d310cb494343";

// Helper function to verify Python worker script integrity
async function verifyWorkerScriptIntegrity(
	scriptPath: string,
): Promise<boolean> {
	try {
		if (!existsSync(scriptPath)) {
			console.error("[Security] Worker script not found:", scriptPath);
			return false;
		}

		const fileBuffer = readFileSync(scriptPath);
		// Normalize CRLF -> LF so the hash is identical regardless of whether the
		// file was checked out on Windows (CRLF) or Linux/Mac (LF).
		const normalizedContent = fileBuffer.toString("utf8").replace(/\r\n/g, "\n");
		const hash = createHash("sha256").update(normalizedContent).digest("hex");

		// Only verify if hash is available (set during build process)
		if (
			EXPECTED_PYTHON_WORKER_HASH &&
			(EXPECTED_PYTHON_WORKER_HASH as string) !== "SHA256_HASH_PLACEHOLDER"
		) {
			if (hash !== EXPECTED_PYTHON_WORKER_HASH) {
				console.error("[Security] Worker script hash mismatch!");
				console.error(`[Security] Expected: ${EXPECTED_PYTHON_WORKER_HASH}`);
				console.error(`[Security] Got:      ${hash}`);
				return false;
			}
		}

		console.log("[Security] Worker script integrity verified");
		return true;
	} catch (err) {
		console.error("[Security] Failed to verify worker script:", err);
		return false;
	}
}

/**
 * Reports this process's self-CPU% and RSS (resident set size)
 * RSS is read from process.memoryUsage().rss — THIS process's resident set,
 * not the system-wide figure (issue #41 F-050: the previous body computed
 * totalmem() - freemem() and labeled it RSS, so operators diagnosing an OOM
 * read whole-machine memory as this app's footprint and the >100MB delta
 * gate tracked every other program's allocations).
 * Uses process.cpuUsage() deltas — no external deps.
 * Logs CPU% and memory periodically (every 30 seconds)
 * Uses console.log only when threshold exceeded (>10% CPU or >100MB RSS change)
 *
 * CPU% is measured as a process.cpuUsage() delta over the reporting window,
 * normalized to percent of total core capacity — real values on every
 * platform. The previous os.loadavg()[0] source was always 0 on Windows
 * (issue #8 E-METRICS-001), which is why cpuUsage semantics (self-CPU of the
 * Electron main process) are intentional here.
 */
let lastCpuUsage: NodeJS.CpuUsage | null = null;
let lastMetricsAtMs = 0;
// Exported for the metrics-truth suite (issue #41 F-050; same pattern as
// sweepStagedTmpFiles): the 30s interval drives the real function in
// production, the test drives it directly against mocked memory sources.
export function reportProcessMetrics(): void {
	try {
		const now = Date.now();
		const usage = process.cpuUsage();
		let cpuPercentage = 0;
		if (lastCpuUsage !== null && lastMetricsAtMs > 0) {
			const deltaMicros =
				usage.user - lastCpuUsage.user + (usage.system - lastCpuUsage.system);
			cpuPercentage = computeCpuPercentage(
				deltaMicros,
				now - lastMetricsAtMs,
				cpus().length,
			);
		}
		lastCpuUsage = usage;
		lastMetricsAtMs = now;

		// Process truth: this process's RSS (issue #41 F-050)
		const memory = process.memoryUsage();
		const rssMB = Math.round(memory.rss / (1024 * 1024));
		const memoryDelta = Math.abs(rssMB - lastReportedMemoryMB);

		// System-wide context on its own honestly-labeled line (the
		// freemem/totalmem figure stays off the RSS line so the label can
		// never lie again).
		const sysUsedMB = Math.round((totalmem() - freemem()) / (1024 * 1024));

		// Log only when threshold exceeded (>10% CPU or >100MB RSS change)
		if (cpuPercentage > 10 || memoryDelta > 100) {
			console.log(
				`[Main] Process Metrics - CPU: ${cpuPercentage.toFixed(2)}%, RSS: ${rssMB}MB`,
			);
			console.log(`[Main] Process Metrics - SYS_USED: ${sysUsedMB}MB`);
			lastReportedMemoryMB = rssMB;
		}
	} catch (err) {
		console.warn("[Main] Failed to report process metrics:", err);
	}
}

// Exported for the startup-tmp-sweep suite (writeToWorkerStdin precedent):
// the wiring test awaits the real cleanupPreviousSession, which drives both
// cleanupStaleWorker and the staged-tmp sweep.
export async function cleanupPreviousSession(): Promise<void> {
	await cleanupStaleWorker({
		pidFile: getPidFile(),
		deps: lifecycleDeps,
		currentSessionToken: SESSION_TOKEN,
	});
	// Startup .tmp sweep (issue #38 F-045): a kill between a staged write and
	// its rename leaves durable debris no path previously removed. Both
	// call sites run post-whenReady, so reading userData here is safe.
	sweepStagedTmpFiles();
}

// Staged-write sibling names the main process and worker stage next to their
// final files in userData (= the worker's app_data dir via
// ELECTRON_USER_DATA_PATH). Fixed allowlist — deliberately NOT a *.tmp glob.
const STAGED_TMP_FILES = [
	"worker.pid.tmp",
	"user_vocab.json.tmp",
	"warmup-complete.tmp",
] as const;

// Exported for the startup-tmp-sweep suite (same pattern as writeToWorkerStdin):
// the ready path itself is not driven in tests, so the real function is pinned
// directly against a seeded userData dir.
export function sweepStagedTmpFiles(): void {
	const userData = app.getPath("userData");
	for (const name of STAGED_TMP_FILES) {
		try {
			// A fresh vocabulary tmp may be a save in progress (a manual backend
			// restart runs this sweep too): same 60 s rule as the worker's sweep.
			if (name === "user_vocab.json.tmp") {
				const ageMs = Date.now() - statSync(join(userData, name)).mtimeMs;
				if (ageMs < STAGED_VOCAB_TMP_MIN_AGE_MS) continue;
			}
			unlinkSync(join(userData, name));
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") {
				console.warn(`[Main] startup tmp sweep skipped ${name}: ${code ?? err}`);
			}
		}
	}
}

// Setup persistent file logging to userData for crash diagnostics — the
// userData/log path resolves LAZILY on first write (issue #37 F-024: no
// eager module-level app.getPath before whenReady).
let mainLogFilePath: string | null = null;
function getMainLogFile(): string {
	if (mainLogFilePath === null) {
		const logDir = join(app.getPath("userData"), "logs");
		if (!existsSync(logDir)) {
			mkdirSync(logDir, { recursive: true });
		}
		mainLogFilePath = join(logDir, "main.log");
		console.log(`[Main] Logging to ${mainLogFilePath}`);
	}
	return mainLogFilePath;
}

// One-time import (#71): the worker now reads only userData/user_vocab.json, so
// an older build's %APPDATA%\radiology-electron\user_vocab.json is carried
// over when userData has none (never overwriting an existing file).
{
	const legacyImport = importLegacyVocabulary({
		legacyPath: join(app.getPath("appData"), "radiology-electron", "user_vocab.json"),
		targetPath: join(app.getPath("userData"), "user_vocab.json"),
	});
	if (legacyImport === "imported") {
		console.log("[Vocabulary] Imported corrections from the legacy app-data location");
	} else if (legacyImport === "invalid-legacy-file" || legacyImport === "write-failed") {
		// Never silent (a user's corrections are not carried over); outcome
		// only, the counts are logged by the import itself, never terms.
		console.warn(`[Vocabulary] Legacy vocabulary not imported: ${legacyImport}`);
	}
}

// Initialize vocabulary (eager startup load; mutations keep the same cache live)
vocabularyStore.load();

// main.log size bound (issue #41 F-051): the durable operator log rotates at
// the same 10 MB size threshold worker.log enforces — one generation (the
// previous .old is replaced; libuv's MoveFileEx replaces the rename target),
// checked in the append path so the bound re-arms on every batch.
const MAIN_LOG_MAX_BYTES = 10 * 1048576;
const MAIN_LOG_ROTATED_NAME = "main.log.old";
// Rotation failures are reported rate-limited through the PRE-OVERRIDE
// console error: it never re-enters the queue (so a persistently failing
// rename cannot self-amplify), but the bound's lapse is no longer invisible.
const ROTATION_FAILURE_REPORT_INTERVAL_MS = 60_000;
let lastRotationFailureReportedAt = 0;

// Override console methods to also write to file
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

// Bounded async log queue (issue #9 E-MEM-001 / #10 E-LOG-001): drains in
// batches, drops oldest past a hard bound with a synchronous rate-limited
// report, and on append failure retains the batch at the queue head with an
// in-loop bounded retry (issue #41 F-010). INFO lines are file-only in every
// build; WARN/ERROR echo to the real console only where one exists (F-011).
// Exported for the log-admission suite (issue #41 F-051): writeToLog is the
// production writer into this engine; the rotation test seeds an oversized
// main.log and drives the real append path through it.
export const logEngine = createLogEngine({
	// Rotation is inlined here (not a helper call): the size check and rename
	// must stay lexically in this append path — the bound is part of the write
	// contract. A failure is reported (rate-limited) through the pre-override
	// console rather than console.warn, which would re-enter the queue and
	// self-amplify in the very sink this bounds.
	append: (line) => {
		const logPath = getMainLogFile();
		try {
			if (statSync(logPath).size > MAIN_LOG_MAX_BYTES) {
				renameSync(logPath, join(dirname(logPath), MAIN_LOG_ROTATED_NAME));
			}
		} catch (err) {
			// ENOENT (first launch: no main.log yet) is not a failure (#73).
			const absent = (err as NodeJS.ErrnoException)?.code === "ENOENT";
			const now = Date.now();
			if (!absent && now - lastRotationFailureReportedAt >= ROTATION_FAILURE_REPORT_INTERVAL_MS) {
				lastRotationFailureReportedAt = now;
				originalConsoleError(
					`[Main] main.log rotation failed (retries next batch; 10 MB bound not enforced while failing): ${err}`,
				);
			}
		}
		return fs.appendFile(logPath, line);
	},
	scheduleTick: (fn) => setImmediate(fn),
	syncError: (message) => originalConsoleError(message),
});

function writeToLog(level: string, ...args: unknown[]) {
	const timestamp = new Date().toISOString();
	const message = args
		.map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))
		.join(" ");
	const logLine = `[${timestamp}] [${level}] ${message}\n`;

	// Queue for the file write; INFO is no longer echoed to the real console
	// (it duplicates the terminal/output stream — E-LOG-001).
	logEngine.enqueue(logLine);

	// Echo warnings and errors to the console only where a console exists
	// (issue #41 F-011: packaged Windows builds have none, so the write was
	// dead there). main.log remains the operator surface either way.
	if (!app.isPackaged) {
		if (level === "ERROR") originalConsoleError.apply(console, args);
		else if (level === "WARN") originalConsoleWarn.apply(console, args);
	}
}

console.log = (...args: unknown[]) => writeToLog("INFO", ...args);
console.warn = (...args: unknown[]) => writeToLog("WARN", ...args);
console.error = (...args: unknown[]) => writeToLog("ERROR", ...args);
// (The "Logging to <path>" line moved into getMainLogFile(): it fires on the
// first resolved log path, after the userData directory is knowable.)

// IPC Type Definitions

// CRITICAL: Zod schemas for type-safe JSON deserialization (S2-02)
// These schemas define the expected structure of IPC messages and responses

// Response validation schemas (S2-02) moved live into protocol-reader.ts
// (issue #12: the formerly underscore-prefixed, never-referenced schemas are
// now the validation gate for inbound worker envelopes).

/**
 * Boundary gate for transcription results (issue #12): every payload that
 * settles a transcribe request must be a valid TranscriptionResponse. The
 * protocol reader already drops schema-invalid results at dispatch; this
 * re-check pins the transcription contract at the IPC boundary.
 *
 * Issue #39 (F-023/F-170): ONE gate. The pre-fix body ANDed the loose shared
 * guard with a second zod parse — two gates with disagreeing semantics, and
 * the same payload zod-parsed twice. The shared guard now delegates to the
 * strict schema (shared/transcription-schema.ts), so this single call is the
 * strict verdict.
 */
function validateTranscriptionEnvelope(payload: Record<string, unknown>): boolean {
	return isValidTranscriptionResponse(payload);
}

// Vocabulary schema + mutation primitive moved to ./vocabulary (issue #14)

// Input validation schemas (S2-03)
// IPC namespace validation (S2-04): the ValidIpcNamespaces registry moved to
// ./ipc-registry (issue #14, single registry source)

// Startup Error Type Definition
interface StartupError {
	code:
		| "PYTHON_NOT_FOUND"
		| "PYTHON_INVALID"
		| "PYTHON_EXEC_FAILED"
		| "PYTHON_TIMEOUT"
		| "INSTALLATION_INCOMPLETE";
	detail: string;
	remediation: string;
	source: string;
}

// VocabularyData lives in ./vocabulary (single source, issue #14)
// Issue #39 (F-170): the module-local TranscriptionResponse redeclaration
// (narrower than the shared type) was deleted; the three former references
// above use the shared TranscriptionResponse from ../shared/types.

interface BackendInfoResponse {
	runtime: string;
	device: string;
	model: string;
	ready: boolean;
	status: string;
	message: string;
	stages?: BackendStages;
}

let mainWindow: BrowserWindow | null = null;
let closeRequestSequence = 0;
let closeRequest: { id: number; frame: Electron.WebFrameMain; action: 'close' | 'quit'; expiresAt: number; timer: ReturnType<typeof setTimeout> } | null = null;
let rendererEstablished = false;
let rendererAvailable = false;
let closeApproved = false;
let quitApproved = false;

function cancelCloseRequest(): void {
	if (closeRequest) clearTimeout(closeRequest.timer);
	closeRequest = null;
}

function requestWindowClose(action: 'close' | 'quit'): void {
	const window = mainWindow;
	if (!window || window.isDestroyed() || !rendererAvailable || closeRequest) return;
	const frame = window.webContents.mainFrame;
	const id = ++closeRequestSequence;
	const timer = setTimeout(() => {
		if (closeRequest?.id === id) cancelCloseRequest();
	}, 30_000);
	closeRequest = { id, frame, action, expiresAt: Date.now() + 30_000, timer };
	window.webContents.send('window-close-requested', id);
}


// Set at spawn (issue #13 AC2): negative-PID group signals are issued only
// when the CURRENT worker was spawned as a POSIX group leader.
let lastWorkerGroupKillAllowed = false;
let shouldRestartWorker = true;
let restartAttempts = 0;
const MAX_RESTART_ATTEMPTS = 5;
// Hung-worker recovery (issue #73): the session whose tree was killed because
// it stopped answering. killWorkerTree finalizes before it kills, so that
// session's close would otherwise skip the restart decision; the close
// handler consults this id to run its existing backoff path for it.
let hungRecoverySessionId: number | null = null;
// Restart-ladder proof (issue #73): armed on ready, resets restartAttempts
// once the worker has stayed up WORKER_STABLE_UPTIME_MS.
let workerStableTimer: NodeJS.Timeout | null = null;
// Consecutive missed health pongs per worker session (issue #73).
const pongTracker = createPongTracker();

// Per-request timeout for worker requests (issue #10 E-IPC-003: stored and
// cleared on settle by the protocol reader; see protocol-reader.ts).
const TRANSCRIBE_TIMEOUT_MS = 10000;
const PING_TIMEOUT_MS = HEALTH_PING_TIMEOUT_MS;
const GENERIC_REQUEST_TIMEOUT_MS = 10000;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2000;

// Worker lifecycle FSM owner (issue #36, Workstream J-1): the child process,
// protocol reader, ready gate, startup timer, and the in-flight backpressure
// counter live in worker-state.ts — no module globals here. See the module
// header for the defect class this extraction closes (audit F-001..F-005).
const workerState = createWorkerState({
	spawnRoutine: spawnWorkerRoutine,
	maxInFlight: 2,
	isProcessAlive: (pid) => lifecycleDeps.isProcessAlive(pid),
	removePidRecord: removePidRecordIfCurrent,
	warn: (message) => console.warn(message),
});

// Last backend status payload - cached so the renderer can poll it on mount
// and avoid missing events fired before the IPC listener is registered.
let lastBackendStatus: { status: string; message: string } = {
	status: "initializing",
	message: "Initializing...",
};

/**
 * Sends a backend-status event to the renderer and caches the payload.
 * Use this instead of mainWindow?.webContents.send("backend-status", ...) directly
 * so the renderer can always retrieve the latest state via getBackendInfo.
 */
function sendBackendStatus(payload: { status: string; message: string; error?: unknown; detail?: string }): void {
	if (payload.status !== "ready") {
		workerStageSnapshot.clear();
		backendReady = false;
	}
	lastBackendStatus = { status: payload.status, message: payload.message };
	mainWindow?.webContents.send("backend-status", payload);
}

// Issue #39 (F-086/F-088): backend TRUTH comes from the worker, not local env.
// Seeded from the normalized env request (the best guess before the worker
// reports), then overwritten by the worker's ready event (which carries its
// active backend) and by backend-changed flips.
let workerBackend = resolveBackend(process.env.INFERENCE_BACKEND);
const workerStageSnapshot = createWorkerStageSnapshot();
let workerStageRestarting = false;

/**
 * Validated first-run detection aligned with Python-side expectations.
 *
 * Python-side validation (inference_worker.py warmup()):
 * - Checks if warmup-complete flag exists
 * - Compares flag mtime with model file mtime
 * - Re-runs warmup if model is newer than flag
 *
 * Electron-side validation mirrors this logic:
 * 1. Flag must exist
 * 2. Flag must have non-empty content (protects against partial/corrupted writes)
 * 3. Flag must be newer than model files (detects stale warmup state)
 *
 * If any validation fails, treat as first-run to trigger safe recovery.
 */
function isFirstRun(): boolean {
	const flagFile = join(app.getPath("userData"), "warmup-complete");

	// Check 1: Flag file must exist
	if (!existsSync(flagFile)) {
		return true;
	}

	// Check 2: Flag must have non-empty content (protects against partial writes)
	try {
		const content = readFileSync(flagFile, "utf-8").trim();
		if (!content || content.length === 0) {
			console.warn("[Startup] Warmup flag exists but is empty — treating as first run");
			return true;
		}
	} catch (err) {
		console.warn("[Startup] Failed to read warmup flag — treating as first run:", err);
		return true;
	}

	// Check 3: Flag must be newer than model files (detects stale state)
	// This aligns with Python-side logic that re-runs warmup when models update
	try {
		// Issue #39 (F-086): resolveBackend normalizes exactly like the worker's
		// own capture — a raw compare here branched to the OpenVINO file set for
		// mixed-case values while the worker loaded sherpa.
		const activeBackend = resolveBackend(process.env.INFERENCE_BACKEND);
		const modelDirName = activeBackend === "sherpa" ? "medasr-onnx" : "medasr-openvino";
		const modelDir = is.dev
			? join(process.cwd(), "data", "models", modelDirName)
			: join(process.resourcesPath, "data", "models", modelDirName);
		const backendModelFiles = activeBackend === "sherpa"
			? ["model.int8.onnx", "tokens.txt"]
			: ["openvino_model.xml", "openvino_model.bin"];

		if (existsSync(modelDir)) {
			const flagStat = statSync(flagFile);
			const flagMtime = flagStat.mtimeMs;

			// Find the newest model file
			let newestModelMtime = 0;

			for (const modelFile of backendModelFiles) {
				const modelPath = join(modelDir, modelFile);
				if (existsSync(modelPath)) {
					const modelStat = statSync(modelPath);
					if (modelStat.mtimeMs > newestModelMtime) {
						newestModelMtime = modelStat.mtimeMs;
					}
				}
			}

			// If model is newer than flag, warmup is stale
			if (newestModelMtime > flagMtime) {
				console.warn(
					`[Startup] Model files newer than warmup flag ` +
					`(model: ${new Date(newestModelMtime).toISOString()}, ` +
					`flag: ${new Date(flagMtime).toISOString()}) — treating as first run`
				);
				return true;
			}
		}
	} catch (err) {
		// Non-fatal: if we can't validate freshness, proceed with flag existence check
		console.warn("[Startup] Could not validate warmup flag freshness:", err);
	}

	// All validations passed — this is a subsequent run
	return false;
}

// 35 min for first run (JIT compile + warmup on 10th gen i5)
// 3 min for subsequent runs (should be <90s; 3 min is a generous safety net)
// The choice between them is made per-spawn from a fresh isFirstRun() call
// (issue #10 A-startup-022) — never at module load, where the flag state can
// be stale by the time the worker actually starts.
const FIRST_RUN_STARTUP_TIMEOUT_MS = 2100000;
const SUBSEQUENT_STARTUP_TIMEOUT_MS = 180000;
let workerHealthCheckInterval: NodeJS.Timeout | null = null;
// Respawn timer handle (issue #37 F-007): stored so will-quit — and every
// re-arm — can cancel a pending respawn instead of leaking a spawn of the
// multi-GB model worker after the app has quit.
let respawnTimer: NodeJS.Timeout | null = null;
// Metrics interval handle (issue #37 F-012): cleared at will-quit so the
// 30s reporter cannot fire on a torn-down app.
let metricsTimer: NodeJS.Timeout | undefined;
let backendReady = false;

/**
 * Resolves the path to the Python inference worker script.
 *
 * Path resolution logic:
 * - Development mode: Returns path relative to project root (cwd/python/inference_worker.py)
 * - Production mode: Returns path from bundled resources (process.resourcesPath/python/inference_worker.py)
 *
 * @returns {string} Absolute path to the inference_worker.py script
 */
function getPythonScriptPath(): string {
	// In dev, we run from project root, so python folder is in root
	if (is.dev) {
		return join(process.cwd(), "python", "inference_worker.py");
	}
	// In prod, resources are bundled
	return join(process.resourcesPath, "python", "inference_worker.py");
}

/**
 * Resolves the path to the Python executable.
 *
 * Executable finding logic:
 * - Development mode: Assumes python/python3 is in system PATH (python for Windows, python3 for others)
 * - Production mode: Uses deterministic resolution algorithm with bundled Python interpreter
 *   - Windows: resources/python/python.exe
 *   - macOS/Linux: resources/python/bin/python3
 * - Falls back to system python if bundled interpreter not found
 *
 * @returns {string} Path or command to execute Python
 */
async function getPythonExecutable(): Promise<string | StartupError> {
	// In dev mode, use simple resolution from PATH
	if (is.dev) {
		return isWindows() ? "python" : "python3";
	}

	// Production mode: deterministic resolution (issue #37 F-165: the legacy
	// fallback getter is DELETED — resolvePythonExecutable has no error
	// return; every failure mode is its typed StartupError, which the spawn
	// routine already surfaces to the renderer).
	return resolvePythonExecutable();
}

/**
 * Deterministic Python executable resolution algorithm.
 *
 * Resolution strategy:
 * 1. Try bundled executable under process.resourcesPath (OS-specific names/paths)
 * 2. Validate normalized path is inside allowed base and target exists as regular file
 * 3. Probe command succeeds (quick `--version` or equivalent with timeout)
 * 4. Fallback to system python via `where` (win) / `which` (unix)
 * 5. If unresolved, return typed StartupError
 *
 * @returns {Promise<string | StartupError>} Resolved Python path or startup error
 */
async function resolvePythonExecutable(): Promise<string | StartupError> {
	// Local platform flag (renamed from the shadowing `isWindows` local —
	// issue #37 F-101): assigns the helper's truth, not the helper itself.
	const isWinLocal = isWindows();
	const resourcesPath = process.resourcesPath;
	const allowedBases = [resourcesPath, process.cwd()];

	// Step 1: Try bundled Python interpreter. The packaged layout has exactly
	// ONE possible bundled location (issue #37 F-165): scripts/bundle-python.js
	// packages the interpreter as a VENV named `python-runtime` — Windows:
	// python-runtime/Scripts/python.exe; POSIX: python-runtime/bin/python3 —
	// confirmed by scripts/verify-backend-assets.js (the asset gate's own
	// canonical paths). The former candidates #2-#4 cannot exist in the
	// packaged layout and are deleted.
	const bundledPaths = isWinLocal
		? [join(resourcesPath, "python-runtime", "Scripts", "python.exe")]
		: [join(resourcesPath, "python-runtime", "bin", "python3")];

	// An installer build whose runtime unpack never finished (installer
	// killed mid-unpack) has the interpreter but not its packages: report
	// that plainly instead of starting a worker that dies on an import, and
	// never fall back to a system Python in that state (PR #84 review R3).
	const incomplete = checkBundledRuntimeComplete(join(resourcesPath, "python-runtime"));
	if (incomplete) {
		return incomplete;
	}

	// Track last validation reason for error reporting
	let lastValidationReason: string | undefined;

	for (const candidatePath of bundledPaths) {
		console.log(`[Main] Checking bundled Python candidate: ${candidatePath}`);
		// For bundled paths, enforce allowed base check and reject symlinks
		const validation = await validatePythonPath(
			candidatePath,
			allowedBases,
			true,
		);
		if (validation.valid && validation.path) {
			console.log(`[Main] Validated bundled Python: ${validation.path}`);
			return validation.path;
		}
		if (validation.reason) {
			lastValidationReason = validation.reason;
		}
	}

	// Log that no bundled Python was found
	console.log("[Main] No bundled Python found");

	// Step 2: Fallback to system Python via where/which
	console.log("[Main] No bundled Python found, checking system PATH");
	const systemPython = await findSystemPython(isWinLocal);
	if (systemPython) {
		// For system paths, skip allowed base check but still validate file/size/probe
		const validation = await validatePythonPath(systemPython, [], false);
		if (validation.valid && validation.path) {
			console.log(`[Main] Using system Python: ${validation.path}`);
			return validation.path;
		}
		if (validation.reason) {
			lastValidationReason = validation.reason;
		}
	}

	// Step 3: Return error if no valid Python found
	const detail = lastValidationReason
		? `No valid Python interpreter found. Last validation issue: ${lastValidationReason}`
		: "No valid Python interpreter found in bundled resources or system PATH";

	return {
		code: "PYTHON_NOT_FOUND",
		detail: detail,
		remediation:
			"Install Python 3.8+ or ensure bundled resources include a valid Python interpreter. Check file permissions and verify the executable is not corrupted.",
		source: "resolvePythonExecutable",
	};
}

/**
 * Patches pyvenv.cfg in the bundled Python runtime to use the correct
 * absolute path for the `home` field. This makes the venv portable
 * across machines since the build-time path won't match the install path.
 *
 * IMPORTANT: Only patches if the current `home` directory does NOT exist on
 * disk. If the build-time Python home is still reachable (e.g. developer
 * machine), patching would replace it with the Scripts/ directory, which
 * only contains the venv launcher — not a real interpreter — causing the
 * launcher to find itself and hang forever.
 *
 * Uses atomic write (write to temp file + rename) to prevent corruption on kill.
 */
function patchPyvenvCfg(pythonExePath: string): void {
	try {
		// pyvenv.cfg lives in the parent directory of Scripts/
		const scriptsDir = dirname(pythonExePath);
		const venvRoot = dirname(scriptsDir);
		const cfgPath = join(venvRoot, "pyvenv.cfg");

		if (!existsSync(cfgPath)) {
			return; // Not a venv or cfg doesn't exist — nothing to patch
		}

		const content = readFileSync(cfgPath, "utf8");
		const homeMatch = content.match(/^home\s*=\s*(.+)$/m);

		if (!homeMatch) {
			return; // No home field to patch
		}

		const currentHome = homeMatch[1].trim();
		if (currentHome === scriptsDir) {
			return; // Already points to Scripts/ — nothing to do
		}

		// If the original home directory still exists on disk (e.g. the build
		// machine's system Python), leave it alone — it works.  Only patch when
		// the original path is missing (deployed to a different machine).
		if (existsSync(currentHome)) {
			console.log(
				`[Main] pyvenv.cfg home exists at ${currentHome} — skipping patch`,
			);
			return;
		}

		// Replace the home line with the correct absolute path
		const patched = content.replace(/^home\s*=\s*.+$/m, `home = ${scriptsDir}`);

		// ATOMIC WRITE: Write to temp file first, then rename
		// This prevents corruption if the process is killed mid-write
		const tempDir = mkdtempSync(join(tmpdir(), "omsat-"));
		const tempPath = join(tempDir, "pyvenv.cfg.tmp");

		try {
			writeFileSync(tempPath, patched, "utf8");
			renameSync(tempPath, cfgPath);
			console.log(
				`[Main] Patched pyvenv.cfg home: ${currentHome} -> ${scriptsDir}`,
			);
		} finally {
			// Cleanup temp directory
			try {
				unlinkSync(tempPath);
			} catch (err) {
				console.warn('[Main] Failed to delete temp file:', err);
			}
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch (err) {
				console.warn('[Main] Failed to cleanup temp directory:', err);
			}
		}
	} catch (err) {
		console.warn(`[Main] Failed to patch pyvenv.cfg (non-fatal): ${err}`);
	}
}

/**
 * Validates that a Python path is safe and executable.
 *
 * Validation steps:
 * 1. Resolve normalized path and check it's inside allowed bases (if enforceAllowedBase is true)
 * 2. Verify target exists as regular file (not symlink/directory when checkSymlinks is true)
 * 3. Probe with `--version` to verify it's a working Python executable
 *
 * @param {string} candidatePath - Path to validate
 * @param {string[]} allowedBases - List of allowed base directories
 * @param {boolean} enforceAllowedBase - Whether to enforce allowed base check (true for bundled, false for system)
 * @returns {Promise<{ valid: boolean, path?: string, reason?: string }>} Validation result with resolved path if valid, detailed reason if invalid
 */
async function validatePythonPath(
	candidatePath: string,
	allowedBases: string[],
	enforceAllowedBase: boolean,
): Promise<{ valid: boolean; path?: string; reason?: string }> {
	try {
		const resolvedPath = resolve(candidatePath);

		// Step 1: Check if resolved path is inside allowed bases (path traversal protection)
		if (enforceAllowedBase) {
			const isAllowed = allowedBases.some((base) => {
				const normalizedBase = resolve(base);
				// Use path.relative() for robust containment check
				const relPath = relative(normalizedBase, resolvedPath);
				// Path is contained if relative path doesn't start with '..' and doesn't point outside base
				return !relPath.startsWith("..") && !relPath.startsWith("..\\");
			});

			if (!isAllowed) {
				const reason = `Path traversal detected: ${candidatePath} not in allowed bases`;
				console.warn(`[Main] ${reason}`);
				return { valid: false, reason };
			}

			// Reject symlinks/junctions for bundled paths
			try {
				const lstats = lstatSync(candidatePath);
				if (lstats.isSymbolicLink()) {
					const reason = `Symlink rejected for bundled path: ${candidatePath}`;
					console.warn(`[Main] ${reason}`);
					return { valid: false, reason };
				}
			} catch (lstatErr) {
				const reason = `Failed to lstat ${candidatePath}: ${lstatErr}`;
				console.warn(`[Main] ${reason}`);
				return { valid: false, reason };
			}
		}

		// Step 2: Check if target exists as regular file
		if (!existsSync(candidatePath)) {
			const reason = `File not found: ${candidatePath}`;
			console.warn(`[Main] ${reason}`);
			return { valid: false, reason };
		}

		const stats = statSync(candidatePath);
		if (!stats.isFile()) {
			const reason = `Not a regular file: ${candidatePath}`;
			console.warn(`[Main] ${reason}`);
			return { valid: false, reason };
		}

		// Minimum size check (Python executable should be at least 100KB)
		if (stats.size < 100 * 1024) {
			const reason = `File too small to be Python executable: ${candidatePath} (${stats.size} bytes) - file may be corrupted`;
			console.warn(`[Main] ${reason}`);
			return { valid: false, reason };
		}

		// Step 3: Probe with --version to verify it's a working Python executable
		const probeResult = await probePythonExecutable(candidatePath);
		if (!probeResult.valid) {
			const reason =
				probeResult.reason || `Python probe failed for ${candidatePath}`;
			console.warn(`[Main] ${reason}`);
			return { valid: false, reason };
		}

		return { valid: true, path: candidatePath };
	} catch (err) {
		const reason = `Error validating Python path ${candidatePath}: ${err}`;
		console.error(`[Main] ${reason}`);
		return { valid: false, reason };
	}
}

/**
 * Probes a Python executable to verify it works using spawn (no shell).
 * Provides detailed error diagnostics to differentiate failure modes.
 *
 * @param {string} executablePath - Path to Python executable
 * @returns {Promise<{ valid: boolean, reason?: string }>} Probe result
 */
async function probePythonExecutable(
	executablePath: string,
): Promise<{ valid: boolean; reason?: string }> {
	const PROBE_TIMEOUT_MS = 15000;
	const PROBE_REAP_WAIT_MS = 2000;

	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let resolved = false;

		const child = spawn(executablePath, ["--version"], {
			windowsHide: true,
		});

		const timeout = setTimeout(() => {
			if (!resolved) {
				resolved = true;
				const pid = child.pid;
				try {
					child.kill();
				} catch {}
				// On Windows, child.kill() only signals the direct PID; use taskkill
				// to ensure the entire probe process tree is cleaned up if it spawned children.
				// Async (issue #37 F-013): the timeout callback must not block the
				// main thread on a synchronous taskkill — fire-and-forget with the
				// same best-effort kill intent; waitForExit below still bounds the
				// reap wait before the probe resolves, so probe-timeout semantics
				// are identical.
				if (isWindows() && pid) {
					void execAsync(`taskkill /F /T /PID ${pid}`, {
						windowsHide: true,
						timeout: 10000,
					}).catch(() => {
						/* already dead — ignore */
					});
				}
				// Await the OS reaping the child before resolving (issue #10
				// A-startup-021): child.kill() is a signal, not a wait.
				void waitForExit(child, PROBE_REAP_WAIT_MS).then(() => {
					resolve({
						valid: false,
						reason: `Timeout after ${PROBE_TIMEOUT_MS}ms - process hung or unresponsive`,
					});
				});
			}
		}, PROBE_TIMEOUT_MS);

		child.stdout?.on("data", (data) => {
			stdout += data.toString();
		});

		child.stderr?.on("data", (data) => {
			stderr += data.toString();
		});

		child.on("error", (err: NodeJS.ErrnoException) => {
			if (!resolved) {
				resolved = true;
				clearTimeout(timeout);

				// Provide specific error messages based on error code/type
				let reason: string;
				if (err.code === "ENOENT") {
					reason = `File not found: ${executablePath}`;
				} else if (err.code === "EACCES" || err.code === "EPERM") {
					reason = `Permission denied: Cannot execute ${executablePath}. Check file permissions.`;
				} else if (err.code === "UNKNOWN" || err.code === "EINVAL") {
					reason = `Invalid executable: ${executablePath}. File may be corrupted or not a valid executable.`;
				} else if (
					err.message?.includes("Command failed") ||
					err.message?.includes("not found")
				) {
					reason = `Execution failed: ${executablePath}. File may be corrupted or incompatible.`;
				} else {
					reason = `Spawn error: ${err.message || String(err)}`;
				}

				resolve({ valid: false, reason });
			}
		});

		child.on("close", (code) => {
			if (!resolved) {
				resolved = true;
				clearTimeout(timeout);

				const output = stdout || stderr;
				if (output.toLowerCase().includes("python")) {
					resolve({ valid: true });
				} else {
					// Admit the probe output through the same stderr admission
					// shape as the worker stream (issue #41 F-052): this reason is
					// logged via console.warn -> writeToLog -> main.log, so
					// envelope-shaped output is suppressed and long output is
					// clipped before it reaches the durable sink.
					const safeOutput = filterWorkerStderr(output) ?? "[envelope-shaped output suppressed]";
					// Differentiate between corrupted file and other execution issues
					if (code !== 0) {
						resolve({
							valid: false,
							reason: `Execution failed with exit code ${code}. File may be corrupted or incompatible.`,
						});
					} else {
						resolve({
							valid: false,
							reason: `Output does not contain 'Python': ${safeOutput}`,
						});
					}
				}
			}
		});
	});
}

/**
 * Finds system Python via platform-specific commands using spawn (no shell).
 *
 * @param {boolean} isWindows - Whether the platform is Windows
 * @returns {Promise<string | null>} Path to system Python or null
 */
async function findSystemPython(isWindows: boolean): Promise<string | null> {
	const FIND_TIMEOUT_MS = 3000;

	return new Promise((resolve) => {
		let resolved = false;
		let stdout = "";

		// Use platform-appropriate commands without shell
		// On Windows, 'python' is the standard launcher; on Unix, 'python3' is preferred
		const [cmd, ...args] = isWindows
			? ["cmd", "/c", "where", "python"]
			: ["sh", "-c", "which python3 python"];

		const child = spawn(cmd, args, {
			windowsHide: true,
		});

		const timeout = setTimeout(() => {
			if (!resolved) {
				resolved = true;
				child.kill();
				// Await the OS reaping the probe child (same class as
				// A-startup-021) before handing the answer back.
				void waitForExit(child, 2000).then(() => resolve(null));
			}
		}, FIND_TIMEOUT_MS);

		child.stdout?.on("data", (data) => {
			stdout += data.toString();
		});

		child.on("error", () => {
			if (!resolved) {
				resolved = true;
				clearTimeout(timeout);
				resolve(null);
			}
		});

		child.on("close", (_code) => {
			if (!resolved) {
				resolved = true;
				clearTimeout(timeout);

				// Take first match (most specific)
				const lines = stdout
					.trim()
					.split("\n")
					.filter((l) => l.trim());
				resolve(lines.length > 0 ? lines[0].trim() : null);
			}
		});
	});
}

/**
 * Spawns the Python worker process for audio transcription.
 *
 * Process lifecycle:
 * - Creates a new child process if not already running
 * - Uses pipe-based stdio for IPC communication
 * - Sets working directory based on environment (dev: cwd, prod: resourcesPath)
 * - Hides console window on Windows
 *
 * Error handling and restart logic:
 * - Logs script not found errors immediately
 * - Implements jittered exponential backoff restart on process exit (1s base, 2x per attempt, capped 16s)
 * - Max restart attempts: 5, after which worker will not auto-restart
 * - Resets restartAttempts only once the worker proves itself — a completed
 *   transcription or WORKER_STABLE_UPTIME_MS after ready — never on the
 *   ready message itself, which precedes warm-up (issue #73)
 * - Does not restart after a non-retryable worker error (IMPORT_FAILED)
 * - A hung worker (missed pongs / undrained stdin) is killed and restarted
 *   through this same backoff path (issue #73)
 * - Closes stderr stream and unregisters handlers on errors
 * - Notifies UI via 'backend-status' events for loading/error states
 * - Handles StartupError from deterministic Python resolution
 */
/**
 * IPC-safe spawn entry point (issue #36): resolves void so callers that pass
 * the result straight to Electron IPC (startRecording) never leak the session
 * object through structured clone. The latch lives in worker-state.ts.
 */
async function spawnPythonWorker(): Promise<void> {
	await workerState.ensureSpawning();
}

/**
 * Removes the pid record ONLY when it still refers to the given worker: a
 * concurrent restart can spawn a new worker while an async kill escalation
 * runs, and that spawn's fresh record must survive (base parity, :1455-1462).
 */
function removePidRecordIfCurrent(pid: number): void {
	try {
		const pidFile = getPidFile();
		const record = parsePidRecord(readFileSync(pidFile, "utf8"));
		if (record === null || record.pid === pid) {
			unlinkSync(pidFile);
		}
	} catch {
		/* file already gone or unreadable — nothing to clean up */
	}
}


function deriveThreadCount(): number {
	const raw = process.env.OMSAT_NUM_THREADS;
	if (raw !== undefined && /^[1-9][0-9]*$/.test(raw.trim())) {
		// Strict whole-string positive-int parse (matches the Python side:
		// parseInt would accept "3.7"/"3abc", diverging from int(raw)).
		return Number.parseInt(raw, 10);
	}
	return Math.max(2, Math.min(cpus().length, 8));
}

const DERIVED_THREADS = deriveThreadCount();

/**
 * The injected spawn routine (issue #36): the full base spawn flow, ending in
 * an atomic session adoption via the worker-state context. The prologue, the
 * three no-spawn early returns (integrity failure, Python-resolution failure,
 * missing script — each with its exact base side effects), and the
 * synchronous post-spawn registration block (no await between spawn and the
 * error/close handler registrations) are preserved verbatim in shape.
 */
async function spawnWorkerRoutine(ctx: SpawnRoutineContext): Promise<void> {
	workerStageRestarting = false;
	workerStageSnapshot.clear();
	shouldRestartWorker = true;
	backendReady = false;
	sendBackendStatus( {
		status: "loading",
		message: "Locating Python runtime...",
	});
	const scriptPath = getPythonScriptPath();
	const pythonExeResult = await getPythonExecutable();

	// CRITICAL: Verify worker script integrity before spawning (S2-05)
	const isScriptValid = await verifyWorkerScriptIntegrity(scriptPath);
	if (!isScriptValid) {
		console.error(
			"[Security] Worker script integrity verification failed - aborting spawn",
		);
		sendBackendStatus( {
			status: "error",
			message: "Security: Backend script integrity check failed",
			error: {
				code: "WORKER_INTEGRITY_CHECK_FAILED",
				detail:
					"The Python worker script has been tampered with or is corrupted. Please reinstall the application.",
			},
		});
		shouldRestartWorker = false;
		return;
	}

	// Handle Python resolution errors
	if (typeof pythonExeResult !== "string") {
		const error = pythonExeResult as StartupError;
		console.error(`[Main] Python executable resolution failed:`);
		console.error(`  Code: ${error.code}`);
		console.error(`  Detail: ${error.detail}`);
		console.error(`  Remediation: ${error.remediation}`);
		console.error(`  Source: ${error.source}`);

		// Notify UI with startup error details - clarify this is initialization failure
		sendBackendStatus( {
			status: "error",
			message: `Initialization failed: ${error.code}. ${error.remediation}`,
			error: error,
		});

		// Don't retry startup errors (they are persistent)
		shouldRestartWorker = false;
		return;
	}

	const pythonExe = pythonExeResult;
	// Patch pyvenv.cfg for portable venv (only affects bundled Python)
	if (isBundledPythonRuntime(pythonExe)) {
		patchPyvenvCfg(pythonExe);
	}
	console.log(`[Main] Spawning Python worker: ${pythonExe} ${scriptPath}`);

	if (!existsSync(scriptPath)) {
		console.error(`[Main] Python script not found at: ${scriptPath}`);
		return;
	}

	console.log(`[Main] Spawning Python worker process...`);
	console.log(`[Main]   Executable: ${pythonExe}`);
	console.log(`[Main]   Script: ${scriptPath}`);
	console.log(`[Main]   Working directory: ${is.dev ? process.cwd() : process.resourcesPath}`);

	// Detached on POSIX only (issue #13 FA-D2): the worker must LEAD its own
	// process group for the negative-PID escalation in killWorkerTree to have
	// real targets. Windows stays non-detached — taskkill /F /T is already
	// tree-correct there. lastWorkerGroupKillAllowed records the spawn mode so
	// group signals can never diverge from it.
	const posixDetached = process.platform !== "win32";
	const child = spawn(pythonExe, ["-u", scriptPath], {
		stdio: ["pipe", "pipe", "pipe"],
		cwd: is.dev ? process.cwd() : process.resourcesPath,
		// Hide window on Windows
		windowsHide: true,
		detached: posixDetached,
		// Allow-listed parent environment (issue #73): the worker no longer
		// inherits the whole parent env — PYTHONPATH, PYTHONHOME,
		// PYTHONSTARTUP, proxy and loader variables are dropped
		// (worker-supervision.ts WORKER_ENV_PASSTHROUGH lists what is kept).
		// Everything below is set explicitly and wins over the parent.
		env: buildWorkerEnv(process.env, {
			// Offline invariant: forced on, never inherited (a parent
			// HF_HUB_OFFLINE=0 used to win through the worker's setdefault).
			HF_HUB_OFFLINE: "1",
			TRANSFORMERS_OFFLINE: "1",
			PYTHONUNBUFFERED: "1", // belt-and-suspenders with -u flag
			PYTHONUTF8: "1", // Force UTF-8 file I/O on Windows (fixes charmap error reading tokenizer.json)
			// Bundled runtime only: PYTHONNOUSERSITE=1 keeps a user's own
			// site-packages off sys.path (see bundledRuntimeEnv).
			...bundledRuntimeEnv(pythonExe),
			// Issue #25 (F-090): CPU-derived pool budget (was frozen at 2/2/2/2/2/1).
			// INTER_OP stays 1 — deliberate constant, see deriveThreadCount above.
			OMP_NUM_THREADS: String(DERIVED_THREADS), // OpenMP thread pool (numpy, scipy)
			MKL_NUM_THREADS: String(DERIVED_THREADS), // Intel MKL thread pool
			TBB_NUM_THREADS: String(DERIVED_THREADS), // Intel TBB — controls OpenVINO JIT worker count
			OPENBLAS_NUM_THREADS: String(DERIVED_THREADS), // OpenBLAS thread pool
			INTRA_OP_NUM_THREADS: String(DERIVED_THREADS), // ONNX Runtime intra-op threads
			INTER_OP_NUM_THREADS: "1", // ONNX Runtime inter-op threads
			// Export the RESOLVED budget (never the raw env string) so the worker's
			// own derivation lands on the same number at every config site.
			OMSAT_NUM_THREADS: String(DERIVED_THREADS),
			ELECTRON_USER_DATA_PATH: app.getPath("userData"),
			// Backend selection: "sherpa" (default) or "openvino"
			// Set INFERENCE_BACKEND=openvino in the environment to revert to
			// the OpenVINO LASR-CTC backend. Both backends remain installed;
			// only the active one loads its model at startup. resolveBackend
			// normalizes so the spawned worker and this process agree (F-086).
			INFERENCE_BACKEND: resolveBackend(process.env.INFERENCE_BACKEND),
			// sherpa-onnx thread count (default: the CPU-derived budget; an
			// explicit SHERPA_NUM_THREADS still wins, per F-087)
			SHERPA_NUM_THREADS: process.env.SHERPA_NUM_THREADS ?? String(DERIVED_THREADS),
		}),
	});
	lastWorkerGroupKillAllowed = posixDetached;

	// Track early stdout lines for diagnostics — counting and ring capture are
	// unconditional for the whole session; only the [Python Out] log write is
	// throttled after 50 lines (issue #41 F-053).
	let stdoutLineCount = 0;
	const MAX_STARTUP_STDOUT_LINES = 50;
	// Ring of non-JSON startup lines for the timeout report (issue #9
	// E-OBS-001): the renderer/log previously got only a bare line count.
	const startupLines = createStartupLineBuffer(20);

	// Worker protocol v2 (issue #12): route ALL worker stdout through the
	// single protocol reader. The reader's envelope handlers settle THIS
	// spawn's session gate — the session reference is assigned right after
	// creation, still inside the routine's synchronous post-spawn block.
	let session: WorkerSession | null = null;
	const reader = new ProtocolReader({
		onRawLine: (line) => {
			// Count and ring-capture EVERY line (issue #41 F-053: both used to
			// sit inside the 50-line gate, so the timeout report undercounted
			// totals and "last N" described a ring that only ever saw the
			// first 50 lines). The 50-line throttle now applies only to the
			// [Python Out] log write (these are INFO lines — main.log in every
			// build, never a raw console echo); the ring self-filters envelopes
			// (PHI never enters).
			stdoutLineCount++;
			startupLines.add(line);
			if (!line.startsWith("{")) {
				if (stdoutLineCount <= MAX_STARTUP_STDOUT_LINES) {
					console.log(`[Python Out] ${line}`);
				}
				if (stdoutLineCount === MAX_STARTUP_STDOUT_LINES) {
					console.log("[Python Out] ... (stdout logging throttled after 50 lines)");
				}
			}
		},
		// Event routing: envelope ids are simply unused by this handler —
		// each kind is self-describing. (Mechanism note, PRR-013: the
		// worker's crash signal is NOT an event envelope — it is a
		// type-"error" envelope carrying the pseudo-id "worker-crash",
		// which the reader's result/error router looks up in the pending
		// map, misses, and drops via onDropped("unknown-id") without
		// touching any pending request's state. Routing is deliberately
		// on payload.kind ONLY.)
		onEvent: (payload) => {
			// A superseded worker (finalized; a replacement may be live) can
			// still flush buffered stdout. Its events must not touch shared
			// state: a late ready would mark a loading replacement ready, and
			// a late non-retryable error would disable automatic restart for
			// the replacement (review of #77, FB-17).
			if (session && workerState.active() !== session) {
				const kindChars = typeof payload.kind === "string" ? payload.kind.length : 0;
				console.warn(`[Main] Ignored event from a superseded worker (${kindChars}-char kind)`);
				return;
			}
			if (payload.kind === "ready") {
				if (workerStageRestarting) return;
				console.log("[Main] Worker ready signal received on stdout (envelope)");
				// Issue #39 (F-088): the ready event carries the worker's ACTIVE
				// backend — capture it so getBackendInfo reports worker truth,
				// never a stale local-env guess (covers the sherpa→openvino
				// fallback flip, which re-emits ready after flipping).
				const reported = payload.backend;
				if (typeof reported === "string") {
					const resolved = resolveBackend(reported);
					if (resolved !== reported.trim().toLowerCase()) {
						console.warn(`[Main] Worker reported non-canonical backend ${reported!}; using ${resolved}`);
					}
					workerBackend = resolved;
				}
				backendReady = true;
				// No restart-ladder reset here (issue #73): the worker reports
				// ready BEFORE its warm-up inference, so a worker that crashes
				// in warm-up would otherwise restart forever. The ladder resets
				// on proof instead — a completed transcription (onResult below)
				// or WORKER_STABLE_UPTIME_MS of uptime (armed here).
				if (session) armWorkerStableTimer(session);
				// Clear the startup timeout on its owning session
				session?.clearStartupTimer();
				session?.settleReady();
				sendBackendStatus({
					status: "ready",
					message: "Ready",
				});
			} else if (payload.kind === "stages") {
				if (!workerStageRestarting && backendReady && workerStageSnapshot.update(
					workerState.active()?.id, session?.id, workerBackend, payload
				)) {
					// Metadata refresh must not masquerade as a new readiness event.
					mainWindow?.webContents.send("backend-status", { ...lastBackendStatus, stagesChanged: true });
				}
			} else if (payload.kind === "progress") {
				mainWindow?.webContents.send("backend-progress", {
					percent: typeof payload.percent === "number" ? payload.percent : null,
					message: typeof payload.message === "string" ? payload.message : "",
				});
			} else if (payload.kind === "backend-status") {
				const status = typeof payload.status === "string" ? payload.status : "loading";
				const message = typeof payload.message === "string" ? payload.message : "";
				if (status === "error") {
					backendReady = false;
					// Model failed to load — surface the error immediately instead of
					// waiting up to 35 minutes for the first-run startup timeout.
					console.error("[Main] Worker startup error:", payload.error ?? message);
					// A deterministic failure (issue #73: IMPORT_FAILED, or any
					// error the worker marks retryable:false) is not retried —
					// the same install fails the same way. The close handler
					// then leaves this message as the final status.
					if (isNonRetryableWorkerError(payload)) {
						shouldRestartWorker = false;
						console.error("[Main] Worker startup error is not retryable; automatic restart disabled");
					}
					session?.clearStartupTimer();
					session?.settleReady(new Error(message));
					// The worker's own message (it names e.g. the missing
					// packages), not just its code.
					sendBackendStatus({
						status: "error",
						message: `AI engine failed to start: ${describeWorkerStartupError(payload)}`,
					});
				} else {
					sendBackendStatus({ status, message });
				}
			} else if (payload.kind === "backend-changed") {
				// Issue #15: the worker flipped inference backend (e.g. sherpa-onnx
				// import failure → openvino). Issue #39 (F-088): route through
				// sendBackendStatus so the flip is DURABLE — cached into
				// lastBackendStatus/getBackendInfo for late-mounting renderers —
				// and update the backend truth the same way the ready event does.
				const from = typeof payload.from === "string" ? payload.from : "unknown";
				const to = typeof payload.to === "string" ? payload.to : "unknown";
				const reason = typeof payload.reason === "string" ? payload.reason : "";
				console.warn(`[Main] Worker backend changed: ${from} -> ${to} (${reason})`);
				// Deliberately exact-literal (PR-review PRR-004): the worker
				// only ever emits canonical names, and resolveBackend would
				// map a malformed `to` onto "openvino" — exact match is the
				// conservative gate (reject rather than guess).
				if (to === "sherpa" || to === "openvino") {
					workerBackend = to;
				}
				sendBackendStatus({
					status: "loading",
					message: `Inference backend changed: ${from} → ${to} (${reason})`,
				});
			} else if (payload.kind === "metrics") {
				// Issue #15: periodic/shutdown worker metrics snapshots (throttled
				// to one per 30s by the worker). Log-only for now; renderer-side
				// observability is tracked separately (omsat#17).
				console.log("[Main] Worker metrics event:", JSON.stringify(payload));
			} else {
				// Sizes only (issue #73): an unrecognized event payload may
				// carry transcript text, which never reaches main.log.
				const kindChars = typeof payload.kind === "string" ? payload.kind.length : 0;
				console.warn(
					`[Main] Dropped worker event with unknown kind (${kindChars}-char kind, ${JSON.stringify(payload).length}-char payload)`,
				);
			}
		},
		// Restart-ladder proof (issue #73): a completed transcription from
		// THIS worker resets the ladder. Pongs and control-plane results do
		// not parse as a transcription and never count.
		onResult: (_id, payload) => {
			if (session && typeof payload.text === "string" && isValidTranscriptionResponse(payload)) {
				markWorkerProven(session, "completed a transcription");
			}
		},
		// `detail` is metadata only — reason, request id, sizes (issue #73;
		// built in protocol-reader.ts) — never line or payload text.
		onDropped: (reason, detail) => {
			console.warn(`[Main] Dropped worker envelope (${reason}): ${detail}`);
		},
	});

	// Atomic adoption: the session (and its settle-once ready gate) is created
	// and becomes active HERE. Everything below registers on the child in the
	// SAME synchronous block — no await between spawn and handler
	// registration, so a fast-exit close is never missed (issue #36). The
	// adoption deliberately precedes every fallible post-spawn step (pid
	// record, stdout attach): if any of them throws, the state module's
	// failure path kills the adopted child instead of orphaning it.
	session = ctx.createSession({ worker: child, reader });

	// Record pid + identity for cross-session orphan cleanup (issue #13
	// FA-D1): identity capture can fail (fast-exit race) — the record then
	// says so by its absence and the next cleanup safely kills nothing.
	if (child.pid) {
		const workerPid = child.pid;
		console.log(`[Main] Worker spawned successfully with PID: ${workerPid}`);
		// Deferred off the spawn-critical path (issue #37 F-013): identity
		// capture is async now, and the no-await window between spawn and the
		// error/close handler registrations is a frozen invariant — hence the
		// setImmediate VOID-call form, never an awaited wrapper. Known
		// fail-safe delta (disclosed): if a kill's record removal runs before
		// this deferred write fires, the write can resurrect a record for a
		// dead pid; the next session's cleanup parses it, sees a dead pid, and
		// removes it without killing anything.
		setImmediate(() => void writePidRecord(workerPid, pythonExe));
	} else {
		console.error(`[Main] Worker spawned but PID is undefined - process may have failed immediately`);
	}

	// The ONE persistent worker-stdout reader (issue #12 AC1): every line is
	// dispatched by id through the reader; no per-request listeners exist.
	child.stdout?.on("data", (data) => {
		reader.feed(data);
	});

	// Start worker startup timeout — the budget comes from a FRESH first-run
	// classification taken at spawn time (issue #10 A-startup-022), not the
	// module-load constant removed with this change. The timer is owned by
	// the session; its callback is identity-guarded inside worker-state, so
	// a stale timer can never kill the healthy replacement (issue #36).
	const isFirstRunStartup = isFirstRun();
	const startupTimeoutMs = isFirstRunStartup
		? FIRST_RUN_STARTUP_TIMEOUT_MS
		: SUBSEQUENT_STARTUP_TIMEOUT_MS;
	console.log(
		`[Main] Starting worker startup timeout: ${startupTimeoutMs}ms (${isFirstRunStartup ? 'first-run' : 'subsequent-run'})`,
	);
	ctx.armStartupTimer(startupTimeoutMs, () => {
		// Distinguish timeout context for clearer user guidance
		const timeoutContext = isFirstRunStartup
			? "first-run AI engine setup exceeded limit"
			: "recovery from incomplete startup state exceeded limit";
		console.error(
			`[Main] Worker startup timeout after ${startupTimeoutMs}ms — ${timeoutContext}`,
		);
		// Log the captured startup stdout (issue #9 E-OBS-001): the lines
		// that explain the hang, not just how many of them there were.
		// Wording matches reality since F-053: the count is the true total
		// (counted for every line), the ring really holds the LAST captured
		// non-envelope lines, and the [Python Out] log-write cap is disclosed.
		const captured = startupLines.lines();
		if (stdoutLineCount > 0) {
			console.log(
				`[Main] Captured ${stdoutLineCount} stdout lines before timeout; last ${captured.length} non-envelope lines (stdout logging capped at ${MAX_STARTUP_STDOUT_LINES}):\n${startupLines.text()}`,
			);
		}
		// Disable restart: timing out means JIT is still running; restarting would compound CPU pressure
		shouldRestartWorker = false;

		// Provide context-specific recovery guidance
		const timeoutMessage = isFirstRunStartup
			? "First-run AI engine setup is taking longer than expected (10-20 min on older hardware). Close and reopen the app — compilation will resume where it left off."
			: "Startup recovery is taking too long. The previous session may have left the engine in an inconsistent state. Close and reopen the app to start fresh.";

		sendBackendStatus( {
			status: "error",
			message: timeoutMessage,
			// Additive diagnostics payload (E-OBS-001). Non-envelope lines
			// only; the renderer currently ignores unknown fields — the
			// operator-visible surface is main.log (see above).
			detail: captured.length > 0 ? startupLines.text() : undefined,
		});
		// Kill the worker after disabling restart
		void killWorkerTree(); // kills parent + all OpenVINO JIT child processes
	});

	// Python logging stays on stderr (issue #12: it is no longer parsed for
	// control flow — readiness/progress/status arrive as structured stdout
	// envelopes routed through the protocol reader above). The stderr stream
	// gets its own admission filter (issue #41 F-052): a chunk SHAPED like an
	// envelope (leading `{`) may carry transcription text (PHI) and is never
	// persisted, and an oversized chunk is clipped before it reaches
	// console.error -> writeToLog -> main.log. Chunk-shaped by design: an
	// envelope line INTERIOR to a multi-line chunk passes (the stdout-side
	// protocol reader is the line-shaped gate; no worker stderr writer emits
	// envelope-shaped chunks).
	child.stderr?.on("data", (data) => {
		const admitted = filterWorkerStderr(data.toString());
		if (admitted !== null) {
			console.error(`[Python Err] ${admitted}`);
		}
	});

	child.on("error", (err) => {
		const s = session;
		if (!s) return;
		console.error("[Main] Python worker error:", err);
		// Cleanup is finalize's job now (issue #36): failAll + settle-ready +
		// clear-timer run HERE, not in a close handler this error path can
		// never reach (Node emits error THEN close — base nulled the global
		// first, so the close guard skipped the entire cleanup body; audit
		// F-002). The close handler's later finalize is an idempotent no-op.
		workerState.finalizeWorker(s, "worker error");
		// Same guard as the close handler: a live replacement's readiness and
		// backend truth are not this dead worker's to clear.
		if (!workerState.hasActiveSession()) {
			workerStageSnapshot.clear();
			backendReady = false;
			// PR-review PRR-003: the dead worker's last reported backend must not
			// linger in getBackendInfo while ready:false — reseed from env until
			// the next worker reports its own truth.
			workerBackend = resolveBackend(process.env.INFERENCE_BACKEND);
		}
		// No restart on error — base never restarted from the error path.
	});

	child.on("close", (code) => {
		const s = session;
		if (!s) return;
		console.log(`[Main] Python worker exited with code ${code}`);
		// finalize is idempotent and identity-checked INSIDE (issue #36): on
		// self-initiated exits it is the first finalize (restart decision
		// applies); on killWorkerTree/spawn-error paths it already ran and
		// this call no-ops with firstFinalize false — exactly the base
		// trigger set, without the skip-entirely cleanup hole (audit F-002).
		const verdict = workerState.finalizeWorker(s, `worker exited (${code})`);
		// A superseded worker's late close (a surviving grandchild can hold its
		// stdio open past a manual restart's replacement) must not clear the
		// readiness or backend truth of a replacement that is already live.
		if (!workerState.hasActiveSession()) {
			workerStageSnapshot.clear();
			backendReady = false;
			// PRR-003: same reseed as the error path — no dead worker's backend
			// truth survives its own exit.
			workerBackend = resolveBackend(process.env.INFERENCE_BACKEND);
		}
		// Hung-worker recovery (issue #73): killWorkerTree already finalized
		// this session (firstFinalize false), but its exit still takes the
		// restart decision below — unless a replacement is already live
		// (an on-demand spawn won the race), which needs no second worker.
		const recoveringHung = hungRecoverySessionId === s.id;
		if (recoveringHung) hungRecoverySessionId = null;
		const restartAfterHang = recoveringHung && !workerState.hasActiveSession();
		if (!(verdict.firstFinalize && verdict.wasActive) && !restartAfterHang) return;

		if (shouldRestartWorker && restartAttempts < MAX_RESTART_ATTEMPTS) {
			// Jittered exponential backoff (issue #10 E-RETRY-001): ±25% around
			// min(1s * 2^attempt, 16s) so repeated crashes do not
			// phase-lock; the ladder resets only on proof of a working worker
			// (markWorkerProven: a completed transcription or the stable
			// period), never on the ready envelope (issue #73).
			const delay = computeRestartDelayMs(restartAttempts);
			restartAttempts++;
			console.log(
				`[Main] Restarting Python worker in ${delay}ms (attempt ${restartAttempts}/${MAX_RESTART_ATTEMPTS})...`,
			);
			sendBackendStatus( {
				status: "loading",
				message: restartAfterHang
					? `AI engine stopped responding; restarting (${restartAttempts}/${MAX_RESTART_ATTEMPTS})...`
					: `Recovering from startup issue (${restartAttempts}/${MAX_RESTART_ATTEMPTS})...`,
			});
			// Cancel any pending respawn before arming a new one (no
			// double-arm), and store the handle for shutdown cancellation
			// (issue #37 F-007).
			stopWorkerRespawnTimer();
			respawnTimer = setTimeout(spawnPythonWorker, delay);
		} else if (restartAttempts >= MAX_RESTART_ATTEMPTS) {
			console.error(
				"[Main] Max restart attempts reached. Worker will not restart.",
			);
			sendBackendStatus( {
				status: "error",
				message: "Multiple recovery attempts failed. Close and reopen the app to retry initialization. If this persists, check that your system meets the minimum requirements.",
			});
		}
	});
}

/**
 * Resets the restart ladder once the given worker has proven itself (issue
 * #73): it completed a transcription, or it stayed up for the stable period
 * after ready. Identity-guarded — proof from a dead or replaced worker never
 * resets the ladder of the next one.
 */
function markWorkerProven(session: WorkerSession, how: string): void {
	if (workerState.active()?.id !== session.id) return;
	if (workerStableTimer) {
		clearTimeout(workerStableTimer);
		workerStableTimer = null;
	}
	if (restartAttempts !== 0) {
		console.log(`[Main] Worker ${how}; restart attempt counter reset`);
	}
	restartAttempts = 0;
}

/** Arms the stable-period proof for a worker that just reported ready. */
function armWorkerStableTimer(session: WorkerSession): void {
	if (workerStableTimer) clearTimeout(workerStableTimer);
	workerStableTimer = setTimeout(() => {
		workerStableTimer = null;
		markWorkerProven(session, `stayed up ${WORKER_STABLE_UPTIME_MS / 1000}s after ready`);
	}, WORKER_STABLE_UPTIME_MS);
	// Never holds the process open at quit.
	workerStableTimer.unref?.();
}

/**
 * Hung-worker recovery (issue #73): kills the tree of a worker that is alive
 * but not answering (missed pongs, or a stdin write that never drained). The
 * restart itself is the close handler's existing backoff path — this only
 * marks the session so that path runs after killWorkerTree's own finalize.
 * One recovery per session.
 */
async function recoverHungWorker(expected: WorkerSession, reason: string): Promise<void> {
	const session = workerState.active();
	if (!session || session.id !== expected.id || hungRecoverySessionId === session.id) return;
	hungRecoverySessionId = session.id;
	console.error(`[Main] Worker is not responding (${reason}); killing the worker tree to restart it`);
	backendReady = false;
	sendBackendStatus({
		status: "loading",
		message: "AI engine stopped responding; restarting...",
	});
	// Callers fire and forget: a kill failure is logged, never an unhandled
	// rejection.
	try {
		await killWorkerTree();
	} catch (err) {
		console.error("[Main] Failed to kill the unresponsive worker:", err);
	}
}

function stopWorkerHealthCheck(): void {
	if (workerHealthCheckInterval) {
		clearInterval(workerHealthCheckInterval);
		workerHealthCheckInterval = null;
	}
}

/** Cancels a pending worker respawn (issue #37 F-007) — no spawn after quit. */
function stopWorkerRespawnTimer(): void {
	if (respawnTimer) {
		clearTimeout(respawnTimer);
		respawnTimer = null;
	}
}

function startWorkerHealthCheck(): void {
	if (workerHealthCheckInterval) return;

	workerHealthCheckInterval = setInterval(() => {
		const session = workerState.active();
		const worker = workerState.activeWorker();
		const reader = workerState.activeReader();
		if (session && worker?.stdin && reader) {
			try {
				// Correlated ping (issue #12): the pong resolves its own request.
				// Issue #73: MISSED_PONGS_BEFORE_HUNG consecutive timeouts (after
				// this worker's first pong) mean it is hung — its tree is
				// killed and the close handler restarts it with backoff.
				const ping = reader.createRequest({
					timeoutMs: PING_TIMEOUT_MS,
					// Permissive shape guard (issue #37 F-022): the pong is an
					// object payload; a non-object can only come from a foreign
					// producer. Deliberately NOT a schema re-validation.
					validate: (p) => typeof p === "object" && p !== null,
					onTimeout: () => {
						console.warn("[Main] Worker health check timed out (no pong)");
						if (pongTracker.miss(session.id)) {
							void recoverHungWorker(session, "missed health pings");
						}
					},
				});
				void ping.promise.then((payload) => {
					if (payload.status === "pong") pongTracker.pong(session.id);
				});
				// Tiny control-plane frame (one small line, inside this
				// try/catch): the synchronous write is deliberate — the
				// drain-aware path (issue #37 F-017) applies to the bulk
				// audio frames only.
				worker.stdin.write(encodeRequest(ping.id, "ping"));
			} catch (e) {
					console.error("[Main] Failed to ping worker:", e);
				}
		}
	}, HEALTH_PING_INTERVAL_MS); // Check every 30s
}


/**
 * Kills the Python worker process and all its child processes.
 *
 * Ownership (issue #36): the ACTIVE session is captured first, then finalized
 * BEFORE the escalation — so the ready gate settles, pending requests
 * failAll, and the startup timer clears on every kill path (audit F-002/F-003)
 * instead of depending on a close handler the identity guard skips.
 *
 * Async bounded escalation (issue #13 FA-D2, final POSIX stage added by
 * issue #36 F-009):
 * 1. Direct SIGTERM to the child, bounded wait
 * 2. Direct SIGKILL, bounded wait
 * 3. Tree-level kill — POSIX: process-group SIGKILL to -pid (guarded by the
 *    detached spawn mode recorded at spawn)
 * 4. POSIX final stage INSIDE escalateKillTree (the process.kill(-pgid,
 *    SIGKILL) mirror of the Windows fallback)
 * 5. Windows tail: taskkill /F /T (tree-correct without process-group
 *    semantics) — preserved verbatim
 * 6. Survivor-safe pid-record decision: the record is removed ONLY when the
 *    worker is gone; a survivor KEEPS its record for the next session's
 *    retry (worker-lifecycle.ts keep-for-retry contract, audit F-009)
 */
async function killWorkerTree(): Promise<void> {
	// Capture session/pid BEFORE any finalize invalidates the active session.
	const session = workerState.active();
	if (!session) {
		// Worker not running, nothing to kill
		return;
	}
	const pid = session.worker?.pid;
	const worker = session.worker;

	workerState.finalizeWorker(session, "killed");

	if (!pid || !worker) {
		// No PID available, just kill the direct child
		worker?.kill();
		return;
	}

	let verdict: "terminated" | "survived" = "terminated";
	try {
		verdict = await escalateKillTree({
			pid,
			// Negative-PID signals only when this worker was spawned detached
			// on POSIX — the spawn mode and the kill mode cannot diverge.
			allowGroupKill: lastWorkerGroupKillAllowed,
			signalChild: (signal) => worker.kill(signal),
			// Exit-event wait (not PID polling): PID recycling can make a
			// liveness poll hit a replacement process and aim the group stage
			// at its process group (review CS-1).
			waitForChildExit: (graceMs) => waitForExit(worker, graceMs),
			deps: lifecycleDeps,
		});
	} catch (e) {
		console.error(`[Main] Failed to kill Python worker:`, e);
	}
	// Base parity (issue #52 review PRR-002): after ANY escalation outcome -
	// including a throw - re-derive the verdict from liveness so the Windows
	// taskkill fallback (the only tree-correct kill on that platform) cannot
	// be silently skipped.
	verdict = lifecycleDeps.isProcessAlive(pid) ? "survived" : "terminated";

	// Preserved base tail: the Windows taskkill fallback is the only
	// tree-correct kill on Windows (allowGroupKill is false there); on POSIX
	// a survivor after the in-module final stage only warns here.
	if (verdict === "survived") {
		if (isWindows()) {
			// Awaited (issue #37 F-013): the "Forcefully killed" log must fire
			// AFTER the kill completes — the former floating exec call logged
			// success before taskkill even ran (and tsc does not flag
			// expression-statement promises).
			await lifecycleDeps.exec(`taskkill /F /T /PID ${pid}`);
			console.log(`[Main] Forcefully killed Python worker tree (PID: ${pid})`);
		} else {
			console.warn(
				`[Main] Worker still alive after kill escalation (PID: ${pid})`,
			);
		}
	} else {
		console.log(`[Main] Python worker tree terminated (PID: ${pid})`);
	}

	// Survivor-safe record decision (issue #36 F-009): removed only when the
	// worker is actually gone; the record-pid guard inside
	// removePidRecordIfCurrent still protects a concurrent restart's record.
	workerState.retainOrReleasePidRecord(pid);
}

// IPC Handlers
/**
 * Drain-aware stdin write for worker frames (issue #37 F-017): when the
 * child's stdin buffer is full (write() returns false), the caller must wait
 * for 'drain' instead of piling unbounded bytes into main-process memory or
 * silently dropping frames.
 *
 * Bounded wait: settles on every terminal state that can still be observed
 * AFTER this call parks — `once` rejects on 'error' (covered by the caller's
 * try/catch), 'close' covers destroy-without-error — so the caller's catch
 * returns the error response and the in-flight slot is released (F-004
 * class: a hang here would leak the slot forever, BUSY_TRY_LATER for the
 * session). A stream ALREADY destroyed before this call fires no further
 * events at all, so that state is rejected up front (PRR-003 review finding:
 * neither 'drain' nor 'close' re-fires post-destroy).
 *
 * Time limit (issue #73): a worker that is alive but not reading its stdin
 * emits neither 'drain' nor 'close', so the wait is also bounded by
 * drainTimeoutMs. The request's own reader timeout cannot release the slot —
 * the caller is parked here, not awaiting the response. A write to the LIVE
 * worker that hits the bound means that worker is hung: it is recovered
 * (tree killed; the close handler restarts it with backoff).
 *
 * Exported for the stdin-backpressure suite, which drives THIS function —
 * not a logic mirror — under a mocked electron module.
 */
export async function writeToWorkerStdin(
	stream: NodeJS.WritableStream & { destroyed?: boolean },
	chunk: Buffer | string,
	drainTimeoutMs: number = STDIN_DRAIN_TIMEOUT_MS,
): Promise<void> {
	if (stream.write(chunk)) return;
	// Destroyed-before-park (PRR-003): a stream destroyed (and closed) before
	// this call never emits 'drain', 'close', or 'error' again, so the wait
	// below would hang forever and leak the caller's in-flight slot. Reject
	// immediately instead of parking on events that cannot fire.
	if (stream.destroyed) {
		throw new Error("worker stdin destroyed before drain");
	}
	// The loser of the race must not strand its once() listeners on the
	// stream: every backpressured frame would otherwise leave a permanent
	// close/error listener pair behind (MaxListenersExceededWarning after
	// ~10 transcribes). The AbortController detaches both waiters when the
	// race settles; Promise.race has already attached handlers to the losing
	// leg, so its post-abort AbortError rejection is swallowed.
	const ac = new AbortController();
	// Third leg: the drain bound. Its timer is cleared on every settle, so it
	// rejects only when it actually wins the race.
	let drainTimer: NodeJS.Timeout | undefined;
	const drainDeadline = new Promise<never>((_resolve, reject) => {
		drainTimer = setTimeout(() => reject(new StdinDrainTimeoutError(drainTimeoutMs)), drainTimeoutMs);
	});
	try {
		await Promise.race([
			once(stream, "drain", { signal: ac.signal }),
			once(stream, "close", { signal: ac.signal }).then(() => {
				throw new Error("worker stdin closed before drain");
			}),
			drainDeadline,
		]);
	} catch (err) {
		// Identity-checked: only a stall on the live worker's own stdin
		// recovers it; a stale or foreign stream never touches the live worker.
		const session = workerState.active();
		if (err instanceof StdinDrainTimeoutError && session && session.worker?.stdin === stream) {
			void recoverHungWorker(session, "stdin write did not drain");
		}
		throw err;
	} finally {
		clearTimeout(drainTimer);
		ac.abort();
	}
}

/**
 * CRITICAL: Error boundary wrapper for transcription handler (S2-08)
 */
const handleTranscribeWithErrorBoundary = withErrorBoundary(
	handleTranscribe,
	"transcribeAudio",
);

/**
 * CRITICAL: Input validation for transcription now lives in worker-state
 * (issue #36): workerState.validateAudioInput admits Uint8Array ONLY — the
 * old wide any-TypedArray gate accepted BigInt64Array/DataView, which threw
 * in Buffer.from between the guarded decrements and leaked an in-flight
 * slot permanently (audit F-004).
 */

/**
 * CRITICAL: Error boundary wrapper for backend info handler (S2-08)
 */
const handleGetBackendInfoWithErrorBoundary = withErrorBoundary(
	handleGetBackendInfo,
	"getBackendInfo",
);

/**
 * CRITICAL: Error boundary wrapper for vocabulary handlers (S2-08)
 */
const handleVocabularyWithErrorBoundary = withErrorBoundary(
	handleVocabulary,
	"vocabulary",
);

/**
 * CRITICAL: Error boundary wrapper for restart handler (S2-08)
 */
// In-flight latch: overlapping invocations (LoadingScreen Retry + Settings, or
// a double invoke) share one restart instead of interleaving killWorkerTree
// and spawnPythonWorker.
let restartBackendInFlight: Promise<{ success: true }> | null = null;

const handleRestartBackendWithErrorBoundary = withErrorBoundary(() => {
	if (restartBackendInFlight) return restartBackendInFlight;
	const run = (async () => {
		workerStageRestarting = true;
		workerStageSnapshot.clear();
		backendReady = false;
		sendBackendStatus({ status: "loading", message: "Restarting engine..." });
		console.log("[Main] Manual backend restart requested via IPC");
		stopWorkerHealthCheck();
		await killWorkerTree();
		restartAttempts = 0;
		shouldRestartWorker = true;
		backendReady = false;
		// PRR-003: reseed before respawn so the pre-ready window reports the env
		// request, not the previous worker's last state.
		workerBackend = resolveBackend(process.env.INFERENCE_BACKEND);
		await cleanupPreviousSession();
		await spawnPythonWorker();
		// Supervise whatever runs next, as boot does: a worker started later
		// by a recording or a transcription must still have hang detection.
		// With no session the health check does nothing.
		startWorkerHealthCheck();
		// The spawn routine can stop before launching (integrity failure, no
		// Python, missing script). Report that as a failed restart so the
		// renderer does not say the restart started.
		if (!workerState.hasActiveSession()) {
			throw new Error("The engine was stopped but a new one did not start");
		}
		return { success: true as const };
	})().finally(() => {
		restartBackendInFlight = null;
	});
	restartBackendInFlight = run;
	return run;
}, "restartBackend");

/**
 * CRITICAL: Error boundary wrapper for start recording handler (S2-08)
 */
const handleStartRecordingWithErrorBoundary = withErrorBoundary(async () => {
	return await spawnPythonWorker();
}, "startRecording");

/**
 * Handles audio transcription requests from the renderer process.
 *
 * Ordering (issue #36, base precedence preserved): VALIDATE (size cap + WAV
 * magic, before any spawn side effect) → ACQUIRE (latch + session) → RACE
 * (ready gate vs the remaining startup budget) → encode/request.
 *
 * Backpressure (issue #36): the ENTIRE sequence runs inside
 * workerState.withInFlightSlot — one scope guard owns increment→settle, so
 * no exit path (a Buffer.from throw, a spawn failure, an early return) can
 * leak an in-flight slot (audit F-003/F-004).
 *
 * Worker communication (protocol v2, issue #12):
 * - Waits for the worker's structured ready event, raced against the
 *   session's armed startup budget (WORKER_STARTUP_TIMEOUT, issue #36)
 * - Sends a correlated envelope plus a length-prefixed binary audio frame
 *   over stdin; no temp WAV file is written by the main process
 * - The single protocol reader resolves the pending request by id; the
 *   per-request timeout is stored and cleared on settle
 *
 * @param {IpcMainInvokeEvent} event - IPC invoke event (not directly used)
 * @param {Uint8Array} audioBuffer - Audio data as Uint8Array (WAV format)
 * @param {KeepRange} keepRange - The span of the overlapping window whose
 *   words this request owns (required; validated by the IPC handler and
 *   forwarded to the worker in the audio header payload)
 * @returns {Promise<TranscribeResponse>} Transcription result with text, confidence, or error
 */
async function handleTranscribe(
	_event: IpcMainInvokeEvent,
	audioBuffer: Uint8Array,
	keepRange: KeepRange,
): Promise<TranscriptionResponse> {
	const result = await workerState.withInFlightSlot(async () => {
		// SECURITY: Validate audio buffer size (max 100MB) — BEFORE any spawn
		// side effect (base precedence: invalid input must not boot the worker).
		// The cap is the shared protocol constant (issue #37 F-020), mirrored by
		// the Python worker's _MAX_AUDIO_FRAME_BYTES — src/shared/protocol-limits.ts.
		const MAX_AUDIO_BUFFER_SIZE = MAX_AUDIO_FRAME_BYTES;
		if (audioBuffer.length > MAX_AUDIO_BUFFER_SIZE) {
			return { error: "Audio buffer too large" };
		}

		// Check WAV magic bytes
		const header = audioBuffer.slice(0, 4);
		const isWav = String.fromCharCode(...header) === "RIFF";
		if (!isWav && audioBuffer.length > 0) {
			return { error: "Invalid audio format - expected WAV" };
		}

		// Start timing for audio processing
		const startTime = Date.now();
		console.log(
			`[Main] transcribeAudio: Audio data received (${audioBuffer.length} bytes)`,
		);

		// The continuation runs before any close macrotask once the gate is
		// settled (death settles session.ready via finalize), so the base
		// second re-check of the worker reference is subsumed by the
		// per-session gate — no global re-reads here (issue #36).
		try {
			await workerState.ensureSpawning();
		} catch (spawnErr) {
			console.error("[Main] Failed to spawn Python worker:", spawnErr);
			return { error: "Python worker not running" };
		}
		const session = workerState.active();
		if (!session || !session.worker?.stdin || !session.reader) {
			return { error: "Python worker not running" };
		}

		// Gate on the worker's structured ready event (issue #12 / #9
		// E-IPC-001), raced against the session's remaining startup budget
		// (issue #36 Design: WORKER_STARTUP_TIMEOUT). The deadline timer is
		// per-request and cleared in the finally on either settlement — no
		// timer handle survives a settled request. The gate itself is
		// settle-once: a race loss here settles THIS request only; co-parked
		// awaiters are untouched, and the startup timer still owns the kill.
		try {
			await raceSessionReady(session);
		} catch (readyErr) {
			if (readyErr instanceof WorkerStartupTimeoutError) {
				console.error("[Main] Worker startup budget expired while transcribe waited");
				return { error: "WORKER_STARTUP_TIMEOUT" };
			}
			console.error("[Main] Worker not ready:", readyErr);
			return { error: "Python worker not ready" };
		}

		// Protocol v2 (issue #12): the WAV bytes travel to the worker over a
		// length-prefixed binary stdin frame. No temp WAV is written by the
		// main process; userData/temp_audio is owned (created/swept) by the
		// worker.
		const buffer = Buffer.from(audioBuffer);
		const worker = session.worker;
		const reader = session.reader;
		if (!worker || !worker.stdin || !reader) {
			return { error: "Python worker not running" };
		}

		const pending = reader.createRequest({
			// The worker dequeues sequentially: scale the budget by the queue depth
			// (self included) so a request behind an in-flight transcription is not
			// timed out before the worker reaches it.
			timeoutMs: TRANSCRIBE_TIMEOUT_MS * Math.max(1, workerState.getInFlight()),
			validate: validateTranscriptionEnvelope,
		});
		const requestTimer = pending.timer;

		try {
			// Wire format (issue #12 design): ONE audio header line announcing the
			// byte count, then exactly N raw bytes. A separate transcribe-chunk
			// line would be dispatched by the worker as a frame WITHOUT a bytes
			// count and rejected INVALID_AUDIO_FRAME before the real audio arrived.
			// Drain-aware, awaited sequentially (issue #37 F-017): each frame
			// waits for the child's stdin 'drain' event before the next is
			// queued, so a full kernel buffer cannot drop audio. (The cast is a
			// type-level seam only: WorkerChild.stdin is deliberately minimal in
			// worker-state.ts, while the runtime object is the real spawned
			// ChildProcess's Writable stdin.)
			await writeToWorkerStdin(
				worker.stdin as NodeJS.WritableStream,
				encodeAudioHeader(pending.id, buffer.length, keepRangePayload(keepRange)),
			);
			await writeToWorkerStdin(worker.stdin as NodeJS.WritableStream, buffer);
		} catch (writeErr) {
			clearTimeout(requestTimer);
			console.error("[Main] Failed to send audio frame to worker:", writeErr);
			return { error: "Failed to process audio file" };
		}

		// Timing for sending to worker
		const sendTime = Date.now();
		const sendDuration = sendTime - startTime;
		if (sendDuration > 5) {
			console.log(
				`[Main] transcribeAudio: Audio frame sent to worker in ${sendDuration}ms`,
			);
		}

		try {
			const payload = await pending.promise;
			const responseTime = Date.now();
			const totalDuration = responseTime - startTime;
			if (totalDuration > 5) {
				console.log(
					`[Main] transcribeAudio: Response received in ${totalDuration}ms`,
				);
			}

			// Boundary gate (issue #12): the settled payload must be a valid
			// TranscriptionResponse. The reader already dropped schema-invalid
			// result payloads, so this only trips on unexpected shapes.
			if (!validateTranscriptionEnvelope(payload)) {
				return { error: "Invalid response from backend" };
			}
			// Issue #39 skew hatch, warn half (PR-review PRR-002): an
			// enum-unknown code parses through the schema's passthrough arm
			// (skew must never kill traffic) but is flagged here so version
			// skew is VISIBLE in the operator log instead of silent.
			if (
				typeof payload.code === "string" &&
				!isTranscriptionErrorCode(payload.code)
			) {
				console.warn(
					`[Main] Worker reported unknown transcription code "${payload.code}" — accepted via the skew hatch (newer worker than this build?)`,
				);
			}
			return { ...payload, latency_ms: totalDuration } as unknown as TranscriptionResponse;
		} finally {
			// Settle bookkeeping (issue #10 E-IPC-003): the reader cleared the
			// per-request timer on every settle path; clear it here as well so
			// no path leaves a live timer behind. The in-flight slot itself is
			// released by the withInFlightSlot finally (exactly once).
			clearTimeout(requestTimer);
		}
	});

	if (
		result &&
		typeof result === "object" &&
		"busy" in result &&
		(result as { busy: boolean }).busy
	) {
		console.log(
			`[Main] Queue overflow: inFlightCount (${workerState.getInFlight()}) >= MAX_IN_FLIGHT (2)`,
		);
		return { error: "BUSY_TRY_LATER" };
	}
	return result as TranscriptionResponse;
}

// The ready race itself lives in worker-state.ts (imported at the top of
// this file) so the behavioral suite drives the REAL implementation.


async function handleGetBackendInfo(): Promise<BackendInfoResponse> {
	// Only report ready when worker has emitted "Worker ready"
	// Issue #39 (F-086/F-088): derive from the worker-reported backend truth
	// (captured from the ready event / backend-changed flips), NOT local env —
	// env-derived reporting named the wrong backend under mixed-case values
	// and after the sherpa→openvino fallback.
	const isSherpa = workerBackend === "sherpa";
	const response = {
		runtime: "Electron/Node",
		device: isSherpa ? "CPU (sherpa-onnx)" : "CPU (OpenVINO)",
		model: isSherpa
			? "MedASR CTC INT8 (sherpa-onnx)"
			: "MedASR LASR-CTC FP32 (OpenVINO)",
		ready: backendReady,
		// Include cached status so renderer can recover state missed before listener registered
		status: lastBackendStatus.status,
		message: lastBackendStatus.message,
		stages: workerStageSnapshot.get(workerState.active()?.id),
	};
	const parsed = BackendInfoResponseSchema.safeParse(response);
	if (!parsed.success) {
		console.warn("[Main] Backend info response drifted from its schema:", parsed.error.message);
	}
	return response;
}

function notifyPythonWorkerVocabChanged(): void {
	const worker = workerState.activeWorker();
	const reader = workerState.activeReader();
	if (worker?.stdin && reader) {
		// Correlated reload request (issue #12); fire-and-forget — the response
		// settles the pending entry (dropped silently on timeout).
		const request = reader.createRequest({
			timeoutMs: GENERIC_REQUEST_TIMEOUT_MS,
			// Permissive shape guard (issue #37 F-022): the reload result is an
			// object payload; a non-object can only come from a foreign
			// producer. Deliberately NOT a schema re-validation.
			validate: (p) => typeof p === "object" && p !== null,
		});
		try {
			// Tiny control-plane frame (one small line, inside this try/catch):
			// the synchronous write is deliberate — the drain-aware path
			// (issue #37 F-017) applies to the bulk audio frames only.
			worker.stdin.write(encodeRequest(request.id, "reload_vocab"));
			console.log("[Main] Notified Python worker to reload vocabulary");
		} catch (e) {
			clearTimeout(request.timer);
			console.error("[Main] Failed to notify Python worker:", e);
		}
	}
}

/**
 * Handles vocabulary CRUD operations (create, read, delete).
 *
 * CRUD operations:
 * - 'get': Reads user_vocab.json from userData, validates structure (must have version and corrections fields)
 * - 'add': Adds new correction term, validates input types and length (max 80 chars), sanitizes control chars
 * - 'delete': Removes existing correction term if present
 *
 * Validation:
 * - Validates input types: spoken/correct must be strings
 * - Enforces 100 character limit per term to prevent abuse
 * - Sanitizes control characters (0x00-0x1F, 0x7F) from inputs
 * - Validates JSON structure on read operations
 *
 * Storage:
 * - Stores vocabulary in userData/user_vocab.json
 * - Format: { version: "1.0", corrections: { "spoken": "correct" } }
 *
 * Worker notification:
 * - After add/delete operations, notifies Python worker to reload vocabulary
 *
 * @param {IpcMainInvokeEvent} event - IPC invoke event (not directly used)
 * @param {string} action - Operation type: 'get', 'add', or 'delete'
 * @param {...unknown[]} args - Variable arguments: (spoken, correct) for 'add', (spoken) for 'delete'
 * @returns {Promise<VocabularyResponse | boolean>} Vocabulary data on 'get', true/false on add/delete, error object on failure
 */
/**
 * CRITICAL: Enhanced vocabulary handler with comprehensive input validation (S2-03)
 */
async function handleVocabulary(
	_event: IpcMainInvokeEvent,
	action: string,
	...args: unknown[]
): Promise<VocabularyData | boolean> {
	// SECURITY: Parse and validate action using Zod schema
	const actionResult = VocabularyActionSchema.safeParse(action);
	if (!actionResult.success) {
		return { error: "Invalid vocabulary action" };
	}

	const validatedAction = actionResult.data;

	// Get: serve the live cache — add/delete mutate the same object this
	// returns, so a mutation is visible to the very next get (issue #14).
	if (validatedAction === "get") {
		return vocabularyStore.getVocabulary();
	}

	// Add: Add new correction term
	if (validatedAction === "add") {
		// SECURITY: Input already validated by middleware
		const [spoken, correct] = args as [string, string];

		// Security: Ensure data types are correct (double-check)
		if (typeof spoken !== "string" || typeof correct !== "string") {
			return { error: "Invalid input types" };
		}

		// SECURITY: Limit term length to prevent abuse
		// Issue #40 (F-082): aligned with the zod schema and worker cap (80).
		if (spoken.length > 80 || correct.length > 80) {
			return { error: "Term too long (max 80 characters)" };
		}

		// SECURITY: Sanitize control characters
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Intentional security measure to block control characters
		const sanitizedSpoken = spoken.replace(/[\x00-\x1F\x7F]/g, "");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Intentional security measure to block control characters
		const sanitizedCorrect = correct.replace(/[\x00-\x1F\x7F]/g, "");

		// Atomic write + live cache + worker notification (issue #14)
		try {
			await vocabularyStore.addCorrection(sanitizedSpoken, sanitizedCorrect);
		} catch (err) {
			if (err instanceof VocabularyLimitError) {
				// Shared limit reached: the file is unchanged and the UI shows this.
				return { error: err.message };
			}
			console.error("[Vocabulary] Failed to write vocabulary:", err);
			return { error: "Failed to save vocabulary" };
		}

		return true;
	}

	// Delete: Remove correction term
	if (validatedAction === "delete") {
		// SECURITY: Input already validated by middleware
		const [spoken] = args as [string];

		// Security: Ensure data type is correct
		if (typeof spoken !== "string") {
			return { error: "Invalid input type" };
		}

		if (!vocabularyStore.getVocabulary().corrections?.[spoken]) {
			return false;
		}

		// Atomic write + live cache + worker notification (issue #14)
		try {
			await vocabularyStore.mutateVocabulary((vocab) => {
				const corrections = { ...vocab.corrections };
				delete corrections[spoken];
				return { ...vocab, corrections };
			});
		} catch (err) {
			console.error("[Vocabulary] Failed to write vocabulary:", err);
			return { error: "Failed to save vocabulary" };
		}

		return true;
	}

	// Unknown action
	return { error: "Unknown vocabulary action" };
}

function createWindow(): void {
	// Create the browser window.
	mainWindow = new BrowserWindow({
		width: 900,
		height: 650,
		minWidth: 750,
		minHeight: 550,
		show: false,
		autoHideMenuBar: true,
		...(process.platform === "linux" ? { icon } : {}),
		webPreferences: {
			preload: join(__dirname, "../preload/index.js"),
			// Sandboxed since the Electron 44 bump (issue #24): the preload
			// imports only contextBridge/ipcRenderer, which is the documented
			// sandbox-compatible subset.
			sandbox: true,
			contextIsolation: true,
		},
	});

	// Reload roles are only available with the live Vite development server.
	if (!is.dev || !process.env.ELECTRON_RENDERER_URL) {
		const template: Electron.MenuItemConstructorOptions[] = [
			...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
			{ role: 'fileMenu' },
			{ role: 'editMenu' },
			{ label: 'View', submenu: [
				{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
				{ type: 'separator' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' },
			] },
			{ role: 'windowMenu' },
		];
		Menu.setApplicationMenu(Menu.buildFromTemplate(template));
	}
	const createdWindow = mainWindow;
	rendererEstablished = false;
	rendererAvailable = false;
	createdWindow.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
		if (isMainFrame) { rendererAvailable = false; cancelCloseRequest(); }
	});
	createdWindow.webContents.on('did-finish-load', () => {
		rendererEstablished = true;
		rendererAvailable = true;
	});
	createdWindow.webContents.on('render-process-gone', () => {
		// A terminated renderer no longer owns a recoverable in-memory note.
		rendererEstablished = false;
		rendererAvailable = false;
		cancelCloseRequest();
	});
	createdWindow.on('close', event => {
		if (closeApproved) { closeApproved = false; return; }
		if (!rendererEstablished) return;
		event.preventDefault();
		requestWindowClose('close');
	});

	mainWindow.on("ready-to-show", () => {
		mainWindow?.show();
	});

	mainWindow.on("closed", () => {
		cancelCloseRequest();
		rendererAvailable = false;
		mainWindow = null;
	});

	mainWindow.webContents.setWindowOpenHandler((details) => {
		// Only hand http(s) URLs to the OS shell (issue #14): file:, javascript:,
		// data:, and custom application schemes must never reach openExternal.
		if (isSafeExternalUrl(details.url)) {
			shell.openExternal(details.url);
		}
		return { action: "deny" };
	});

	// Navigation guard (issue #14): the renderer is an app surface, not a
	// browser — block in-page navigations to any other origin.
	mainWindow.webContents.on("will-navigate", (event) => {
		event.preventDefault();
	});

	// Handle permission requests (microphone, clipboard, etc)
	mainWindow.webContents.session.setPermissionRequestHandler(
		(_webContents, permission, callback) => {
			// Electron uses 'media' for microphone/camera
			const allowedPermissions = [
				"media",
				"microphone",
				"clipboard-read",
				"clipboard-write",
				"clipboard-sanitized-write",
			];
			if (allowedPermissions.includes(permission)) {
				// console.log(`[Main] Permission request APPROVED: ${permission}`);
				callback(true); // Approve
			} else {
				console.log(`[Main] Permission request DENIED: ${permission}`);
				callback(false); // Deny
			}
		},
	);

	// Also handle device permission checks (newer Electron versions)
	mainWindow.webContents.session.setPermissionCheckHandler(
		(_webContents, permission) => {
			const allowed = [
				"media",
				"microphone",
				"clipboard-read",
				"clipboard-write",
				"clipboard-sanitized-write",
			];
			if (allowed.includes(permission)) {
				return true;
			}
			return false;
		},
	);

	// HMR for renderer base on electron-vite cli.
	// Load the remote URL for development or the local html file for production.
	if (is.dev && process.env.ELECTRON_RENDERER_URL) {
		mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
	} else {
		mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
	}
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
	// Single-instance guard (issue #37 F-006, defense in depth): a refused
	// lock quits at module scope above; if ready fires anyway, none of the
	// ready work below may run.
	if (!gotSingleInstanceLock) return;

	// Check and request microphone access on startup (Windows/macOS only)
	if (process.platform !== "linux") {
		const status = systemPreferences.getMediaAccessStatus("microphone");
		console.log(`[Main] Microphone access status: ${status}`);

		if (status !== "granted") {
			try {
				const access = await systemPreferences.askForMediaAccess("microphone");
				console.log(
					`[Main] Microphone access requested: ${access ? "Granted" : "Denied"}`,
				);
			} catch (e) {
				console.error("[Main] Failed to request media access:", e);
			}
		}
	} else {
		console.log("[Main] Microphone permission check skipped on Linux");
	}

	// Set the app user model id for Windows. This must match the packaged
	// appId in electron-builder.yml ("appId": "com.omsat.clinical") so
	// taskbar grouping and notifications use the app's real identity
	// (issue #14: the Electron scaffold default appId leaked here before).
	electronApp.setAppUserModelId("com.omsat.clinical");

	// Default open or close DevTools by F12 in development
	// and ignore CommandOrControl + R in production.
	// see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
	app.on("browser-window-created", (_, window) => {
		optimizer.watchWindowShortcuts(window);
	});

	/**
	 * Sender guard + registrar (issue #14): the guard authenticates the
	 * sender's IDENTITY (the main window's webContents), not just liveness;
	 * the registrar performs the namespace + sender checks once instead of
	 * eleven copy-pasted preambles. Rejection payloads are unchanged.
	 */
	const validateIpcSender = createIpcGuard({
		getMainWindowId: () => mainWindow?.webContents.id ?? null,
	});

	const registerIpcHandler = createIpcHandlerRegistrar({
		ipcMain,
		isValidNamespace: validateIpcNamespace,
		validateSender: validateIpcSender,
	});

	// Register IPC handlers with security layers
	// CRITICAL: Namespace validation + sender identity + error boundaries (S2-04, S2-08)

	// Readiness contract (issue #37 F-014 — documented, deliberately no code
	// change): every handler below is registered BEFORE createWindow() at the
	// bottom of this callback, and the renderer recovers state it might have
	// missed (events fired before its listener existed) by polling the cached
	// lastBackendStatus through getBackendInfo on mount. A dedicated
	// ready-signal channel is deliberately NOT added.

	registerIpcHandler("omsat:completeWindowClose", (event: IpcMainInvokeEvent, id: unknown, discard: unknown) => {
		const pending = closeRequest;
		if (!pending || Date.now() >= pending.expiresAt || !Number.isSafeInteger(id) || pending.id !== id ||
			typeof discard !== 'boolean' || event.senderFrame !== pending.frame ||
			event.senderFrame !== mainWindow?.webContents.mainFrame) return { success: false };
		const window = mainWindow;
		cancelCloseRequest();
		if (!discard || !window) return { success: true };
		setImmediate(() => {
			if (mainWindow !== window || window.isDestroyed() || !rendererAvailable ||
				window.webContents.mainFrame !== pending.frame) return;
			closeApproved = true;
			if (pending.action === 'quit') {
				quitApproved = true;
				app.quit();
			} else {
				window.close();
			}
		});
		return { success: true };
	});

	// Start recording - spawns worker
	registerIpcHandler("omsat:startRecording", async (event) =>
		handleStartRecordingWithErrorBoundary(event),
	);

	// Stop recording - no-op (keep worker running)
	registerIpcHandler("omsat:stopRecording", () => ({ success: true }));

	// Transcribe audio - with input validation and error boundary
	registerIpcHandler("omsat:transcribeAudio", async (event, audioBuffer, keepRange) => {
		// Validate input — Uint8Array ONLY (issue #36): a BigInt64Array or
		// DataView previously passed the wide any-view gate and
		// threw inside Buffer.from, leaking an in-flight slot permanently.
		if (!workerState.validateAudioInput(audioBuffer)) {
			console.warn("[Security] Invalid transcribeAudio input");
			return { error: "INVALID_AUDIO" };
		}
		// The keep range of the overlapping window is required (#71: the worker
		// has no other decode path): exact shape only, so nothing but the
		// range reaches the worker header.
		if (!isKeepRange(keepRange)) {
			console.warn("[Security] Invalid transcribeAudio keep range");
			return { error: "INVALID_AUDIO" };
		}
		return await handleTranscribeWithErrorBoundary(event, audioBuffer, keepRange);
	});

	// Get backend info
	registerIpcHandler("omsat:getBackendInfo", async (event) =>
		handleGetBackendInfoWithErrorBoundary(event),
	);

	// Add vocabulary term - with input validation
	registerIpcHandler("omsat:addVocabularyTerm", (event, spoken, correct) => {
		// Input validation middleware
		const { valid, sanitized } = validateVocabularyAction(
			"add",
			spoken,
			correct,
		);
		if (!valid || !sanitized) {
			return { error: "Invalid vocabulary input" };
		}
		return handleVocabularyWithErrorBoundary(event, "add", ...sanitized);
	});

	// Delete vocabulary term - with input validation
	registerIpcHandler("omsat:deleteVocabularyTerm", (event, spoken) => {
		// Input validation middleware
		const { valid, sanitized } = validateVocabularyAction("delete", spoken);
		if (!valid || !sanitized) {
			return { error: "Invalid vocabulary input" };
		}
		return handleVocabularyWithErrorBoundary(event, "delete", ...sanitized);
	});

	// Get vocabulary terms
	registerIpcHandler("omsat:getVocabularyTerms", (event) =>
		handleVocabularyWithErrorBoundary(event, "get"),
	);

	// Restart backend - with error boundary
	registerIpcHandler("omsat:restartBackend", async (event) =>
		handleRestartBackendWithErrorBoundary(event),
	);

	// Always-on-top toggle
	registerIpcHandler("omsat:setAlwaysOnTop", (_event, enabled: unknown) => {
		const schema = z.boolean();
		const result = schema.safeParse(enabled);
		if (!result.success) {
			console.warn("[Security] Invalid setAlwaysOnTop parameter:", enabled);
			return { error: "Invalid parameter: enabled must be boolean" };
		}
		mainWindow?.setAlwaysOnTop(result.data);
		return { success: true };
	});

	createWindow();

	// Clean up any orphaned worker from previous session (identity-guarded)
	await cleanupPreviousSession();

	// Start worker immediately
	await spawnPythonWorker();
	startWorkerHealthCheck();

	// Start periodic process monitoring (every 30 seconds). The handle is
	// stored (issue #37 F-012) so will-quit clears the interval — the base
	// fire-and-forget form kept the reporter alive on a quitting app.
	metricsTimer = setInterval(reportProcessMetrics, 30000);

	app.on("activate", () => {
		// On macOS it's common to re-create a window in the app when the
		// dock icon is clicked and there are no other windows open.
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
// Graceful worker shutdown state (issue #12): the first will-quit pass, after all
// windows close, holds quit while the worker sweeps temp_audio. The second pass
// (after settle/timeout calls app.quit()) proceeds for real.
let workerShutdownStarted = false;
app.on("before-quit", (event) => {
	if (!quitApproved && mainWindow && rendererEstablished) {
		event.preventDefault();
		requestWindowClose('quit');
		return;
	}
});

app.on("will-quit", (event) => {
	stopWorkerHealthCheck();
	// Timer ownership at quit (issue #37 F-007/F-012): a pending respawn or a
	// live metrics interval must not outlive the app.
	stopWorkerRespawnTimer();
	clearInterval(metricsTimer);
	if (workerShutdownStarted) {
		return; // graceful pass already ran — let the quit proceed
	}
	try {
		const quitWorker = workerState.activeWorker();
		const quitReader = workerState.activeReader();
		if (quitWorker?.stdin && quitReader) {
			// Hold the quit open: without preventDefault Electron tears the
			// process down before the shutdown request/response/sweep completes.
			event.preventDefault();
			workerShutdownStarted = true;
			// Idempotent and reachable from EVERY post-preventDefault path —
			// including a synchronous stdin.write throw — so a held quit can
			// never be stranded (final-critic round 3, issue #12).
			let finishRan = false;
			const finishShutdown = () => {
				if (finishRan) return;
				finishRan = true;
				// The kill escalation is async and bounded; hold the quit until
				// it completes so the (detached, POSIX) worker cannot outlive us
				// mid-escalation (issue #13 FA-D2).
				void killWorkerTree().finally(() => {
					app.quit();
				});
			};
			const shutdown = quitReader.createRequest({
				timeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS,
				onTimeout: finishShutdown,
			});
			shutdown.promise.then(finishShutdown).catch(finishShutdown);
			try {
				// Tiny control-plane frame (one small line, inside this
				// try/catch): the synchronous write is deliberate — the
				// drain-aware path (issue #37 F-017) applies to the bulk
				// audio frames only.
				quitWorker.stdin.write(encodeRequest(shutdown.id, "shutdown"));
			} catch (writeErr) {
				console.error("[Main] Shutdown write failed:", writeErr);
				finishShutdown();
			}
			return;
		}
	} catch (shutdownErr) {
		console.error("[Main] Graceful shutdown request failed:", shutdownErr);
	}
	// Fallback kill without a graceful path: hold the quit for the bounded
	// escalation the same way (issue #13); the workerShutdownStarted guard
	// lets the re-entrant app.quit() pass proceed.
	workerShutdownStarted = true;
	event.preventDefault();
	void killWorkerTree().finally(() => {
		app.quit();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") {
		app.quit();
	}
});
