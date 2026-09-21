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
	parsePidRecord,
	serializePidRecord,
	waitForExit,
	type LifecycleDeps,
} from "./worker-lifecycle";
import {
	app,
	BrowserWindow,
	ipcMain,
	shell,
	systemPreferences,
} from "electron";
import { z } from "zod";
import { isValidTranscriptionResponse } from "../shared/types";
import {
	BackendInfoResponseSchema,
	BackendStatusResponseSchema,
	ProtocolReader,
	TranscriptionResponseSchema,
	encodeAudioHeader,
	encodeRequest,
} from "./protocol-reader";

// CRITICAL: Ensure audio input is enabled in Chromium
// These flags override any defaults that might disable audio
app.commandLine.appendSwitch("enable-features", "AudioServiceOutOfProcess");
app.commandLine.appendSwitch("disable-features", "AudioServiceSandbox");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

import { type ChildProcess, execSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, unlinkSync, lstatSync, statSync, mkdtempSync, renameSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { electronApp, is, optimizer } from "@electron-toolkit/utils";
import type { IpcMainInvokeEvent } from "electron";
import icon from "../../resources/icon.png?asset";

// PID file path for cross-session orphan cleanup
const PID_FILE = join(app.getPath("userData"), "worker.pid");

// Injected OS boundary for the worker-lifecycle core (issue #13): keeps the
// Windows/POSIX branches unit-testable from any host.
const lifecycleDeps: LifecycleDeps = {
	platform: process.platform,
	exec(command) {
		try {
			// Bounded: a hung PowerShell (cold .NET start, AV scan) must never
			// freeze the Electron main thread — identity work is best-effort.
			return execSync(command, {
				windowsHide: true,
				stdio: "pipe",
				timeout: 10000,
			})
				.toString()
				.trim();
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

/** Writes the identity-bearing pid record atomically (tmp + rename). */
function writePidRecord(pid: number, exe: string): void {
	const tmp = `${PID_FILE}.tmp`;
	try {
		const { startTime } = captureProcessIdentity(pid, lifecycleDeps);
		if (startTime === null) {
			console.error(
				`[PID file] Could not capture process identity for pid ${pid} — cross-session cleanup will treat the record as unverifiable (no kill)`,
			);
			return;
		}
		writeFileSync(tmp, serializePidRecord({ pid, start_time: startTime, exe }), "utf8");
		renameSync(tmp, PID_FILE);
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

// Vocabulary cache (declared early to avoid TDZ - used in logging setup)
let vocabularyCache: { version?: string; corrections?: Record<string, string>; error?: string } | null = null;
let vocabCachePath: string | null = null;

// Memory tracking for process metrics (tracks delta, not absolute value)
let lastReportedMemoryMB = 0;

// CRITICAL: Error boundary wrapper for IPC handlers (S2-08)
// Ensures errors don't crash the main process and provides structured error responses
function withErrorBoundary<T>(
	handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<T> | T,
	contextName: string,
): (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> {
	return async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
		try {
			console.log(`[${contextName}] Handling request`);
			const result = await handler(event, ...args);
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

// CRITICAL: IPC handler isolation - validates namespaces before handling (S2-04)
function validateIpcNamespace(channel: string): boolean {
	if (!ValidIpcNamespaces.has(channel)) {
		console.warn(
			`[Security] Attempt to access unauthorized IPC channel: ${channel}`,
		);
		return false;
	}
	return true;
}

// CRITICAL: Worker integrity verification (S2-05)
// Pre-computed SHA-256 hash of the Python worker script (LF-normalized)
// Hash is computed over LF-normalized content so it is platform-independent
// (Windows git autocrlf produces CRLF on checkout; we normalize before hashing)
const _PYTHON_WORKER_HASH = "SHA256_HASH_PLACEHOLDER";
const EXPECTED_PYTHON_WORKER_HASH = "7342acdedbc37e3c0292a4e73b2095003b12ec2421d8c05dbbf4653915e53e7a";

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
			EXPECTED_PYTHON_WORKER_HASH !== "SHA256_HASH_PLACEHOLDER"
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
 * Uses node:os memory info + process.cpuUsage() deltas — no external deps.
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
function reportProcessMetrics(): void {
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

		// Get memory info
		const freeMemory = freemem();
		const totalMemory = totalmem();
		const usedMemory = totalMemory - freeMemory;
		const usedMemoryMB = Math.round(usedMemory / (1024 * 1024));
		const memoryDelta = Math.abs(usedMemoryMB - lastReportedMemoryMB);

		// Log only when threshold exceeded (>10% CPU or >100MB RSS change)
		if (cpuPercentage > 10 || memoryDelta > 100) {
			console.log(
				`[Main] Process Metrics - CPU: ${cpuPercentage.toFixed(2)}%, RSS: ${usedMemoryMB}MB`,
			);
			lastReportedMemoryMB = usedMemoryMB;
		}
	} catch (err) {
		console.warn("[Main] Failed to report process metrics:", err);
	}
}

async function cleanupPreviousSession(): Promise<void> {
	await cleanupStaleWorker({ pidFile: PID_FILE, deps: lifecycleDeps });
}

// Setup persistent file logging to userData for crash diagnostics
const userDataPath = app.getPath("userData");
const logDir = join(userDataPath, "logs");
if (!existsSync(logDir)) {
	mkdirSync(logDir, { recursive: true });
}
const mainLogFile = join(logDir, "main.log");

// Initialize vocabulary cache
vocabCachePath = join(userDataPath, "user_vocab.json");
loadVocabularyCache();

// Override console methods to also write to file
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

// Bounded async log queue (issue #9 E-MEM-001 / #10 E-LOG-001): drains in
// batches, drops oldest past a hard bound with a synchronous rate-limited
// report, and keeps a single write path on append failure. INFO lines are
// file-only; warn/error still echo to the real console (single console write).
const logEngine = createLogEngine({
	append: (line) => fs.appendFile(mainLogFile, line),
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

	// Also log warnings and errors to console immediately
	if (level === "ERROR") originalConsoleError.apply(console, args);
	else if (level === "WARN") originalConsoleWarn.apply(console, args);
}

console.log = (...args: unknown[]) => writeToLog("INFO", ...args);
console.warn = (...args: unknown[]) => writeToLog("WARN", ...args);
console.error = (...args: unknown[]) => writeToLog("ERROR", ...args);

console.log(`[Main] Logging to ${mainLogFile}`);

/**
 * Load vocabulary from cache file and return cached version
 * Parses JSON only once at startup
 */
function loadVocabularyCache(): void {
	try {
		if (vocabCachePath && existsSync(vocabCachePath)) {
			const data = JSON.parse(readFileSync(vocabCachePath, "utf-8"));
			vocabularyCache = VocabularyResponseSchema.parse(data);
			console.log(`[Vocabulary] Loaded ${Object.keys(vocabularyCache.corrections || {}).length} corrections from cache`);
		} else {
			vocabularyCache = { version: "1.0", corrections: {} };
		}
	} catch (err) {
		console.error("[Vocabulary] Failed to load vocabulary cache, using empty dict:", err);
		vocabularyCache = { version: "1.0", corrections: {} };
	}
}

// IPC Type Definitions

// CRITICAL: Zod schemas for type-safe JSON deserialization (S2-02)
// These schemas define the expected structure of IPC messages and responses

// Response validation schemas (S2-02) moved live into protocol-reader.ts
// (issue #12: the formerly underscore-prefixed, never-referenced schemas are
// now the validation gate for inbound worker envelopes).

/**
 * Boundary gate for transcription results (issue #12): every payload that
 * settles a transcribe request must be a valid TranscriptionResponse — both
 * the shared type-guard and the live Zod schema must accept it. The protocol
 * reader already drops schema-invalid results at dispatch; this re-check
 * pins the transcription contract at the IPC boundary.
 */
function validateTranscriptionEnvelope(payload: Record<string, unknown>): boolean {
	if (!isValidTranscriptionResponse(payload)) return false;
	return TranscriptionResponseSchema.safeParse(payload).success;
}

const VocabularyResponseSchema = z
	.object({
		version: z.string().optional(),
		corrections: z.record(z.string()).optional(),
		error: z.string().optional(),
	})
	.strict();

// Input validation schemas (S2-03)
const VocabularyActionSchema = z.enum(["get", "add", "delete"]);
const VocabularyAddInputSchema = z.object({
	spoken: z.string().min(1).max(100),
	correct: z.string().min(1).max(100),
});
const VocabularyDeleteInputSchema = z.object({
	spoken: z.string().min(1),
});

// IPC namespace validation (S2-04)
const ValidIpcNamespaces = new Set([
	"omsat:startRecording",
	"omsat:stopRecording",
	"omsat:transcribeAudio",
	"omsat:getBackendInfo",
	"omsat:getBackendStatus",
	"omsat:addVocabularyTerm",
	"omsat:deleteVocabularyTerm",
	"omsat:getVocabularyTerms",
	"omsat:clearTranscript",
	"omsat:restartBackend",
	"omsat:setAlwaysOnTop",
]);

// Startup Error Type Definition
interface StartupError {
	code:
		| "PYTHON_NOT_FOUND"
		| "PYTHON_INVALID"
		| "PYTHON_EXEC_FAILED"
		| "PYTHON_TIMEOUT";
	detail: string;
	remediation: string;
	source: string;
}

interface TranscriptionResponse {
	text?: string;
	confidence?: number;
	latency_ms?: number;
	error?: string;
	code?: string;
}

interface VocabularyResponse {
	version?: string;
	corrections?: Record<string, string>;
	error?: string;
}

interface BackendInfoResponse {
	runtime: string;
	device: string;
	model: string;
	ready: boolean;
	status: string;
	message: string;
}

interface BackendStatusResponse {
	status: "ready" | "loading" | "stopped";
	ready: boolean;
	running: boolean;
}

let mainWindow: BrowserWindow | null = null;
let pythonWorker: ChildProcess | null = null;
// Set at spawn (issue #13 AC2): negative-PID group signals are issued only
// when the CURRENT worker was spawned as a POSIX group leader.
let lastWorkerGroupKillAllowed = false;
let shouldRestartWorker = true;
let restartAttempts = 0;
const MAX_RESTART_ATTEMPTS = 5;
const MAX_IN_FLIGHT = 2;
let inFlightCount = 0;

// Per-request timeout for worker requests (issue #10 E-IPC-003: stored and
// cleared on settle by the protocol reader; see protocol-reader.ts).
const TRANSCRIBE_TIMEOUT_MS = 10000;
const PING_TIMEOUT_MS = 15000;
const GENERIC_REQUEST_TIMEOUT_MS = 10000;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2000;

// Worker protocol v2 (issue #12): the single reader owning the worker's
// stdout, and the startup gate every request awaits instead of a fixed sleep.
// workerReadyPromise is recreated on every spawn (see spawnPythonWorker).
let workerProtocolReader: ProtocolReader | null = null;
let workerReadyPromise: Promise<void> = Promise.resolve();
let resolveWorkerReady: () => void = () => {};
let rejectWorkerReady: (reason?: unknown) => void = () => {};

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
	lastBackendStatus = { status: payload.status, message: payload.message };
	mainWindow?.webContents.send("backend-status", payload);
}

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
		const activeBackend = process.env.INFERENCE_BACKEND ?? "sherpa";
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
let backendReady = false;
let workerStartupTimeout: NodeJS.Timeout | null = null;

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
		return process.platform === "win32" ? "python" : "python3";
	}

	// Production mode: use deterministic resolution algorithm
	try {
		const resolved = await resolvePythonExecutable();
		return resolved;
	} catch (err) {
		// Legacy fallback in case of unexpected errors
		console.error(
			"[Main] Deterministic resolution failed, using legacy fallback:",
			err,
		);
		return getPythonExecutableLegacy();
	}
}

/**
 * Legacy fallback for getPythonExecutable (synchronous).
 * Used only as safe fallback if deterministic resolution fails unexpectedly.
 */
function getPythonExecutableLegacy(): string {
	if (process.platform === "win32") {
		return join(process.resourcesPath, "python", "python.exe");
	}
	return join(process.resourcesPath, "python", "bin", "python3");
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
	const isWindows = process.platform === "win32";
	const resourcesPath = process.resourcesPath;
	const allowedBases = [resourcesPath, process.cwd()];

	// Step 1: Try bundled Python interpreter (OS-specific paths)
	const bundledPaths = isWindows
		? [
				join(resourcesPath, "python-runtime", "Scripts", "python.exe"),
				join(resourcesPath, "python", "python.exe"),
				join(resourcesPath, "python.exe"),
				join(resourcesPath, "runtime", "python.exe"),
			]
		: [
				join(resourcesPath, "python-runtime", "bin", "python3"),
				join(resourcesPath, "python", "bin", "python3"),
				join(resourcesPath, "bin", "python3"),
				join(resourcesPath, "python3"),
			];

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
	const systemPython = await findSystemPython(isWindows);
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
				const fs = require('node:fs');
				fs.rmSync(tempDir, { recursive: true, force: true });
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
				// to ensure the entire probe process tree is cleaned up if it spawned children
				if (process.platform === "win32" && pid) {
					try {
						execSync(`taskkill /F /T /PID ${pid}`, {
							windowsHide: true,
							stdio: "ignore",
						});
					} catch {
						/* already dead — ignore */
					}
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

		child.on("error", (err: Error) => {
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
					// Differentiate between corrupted file and other execution issues
					if (code !== 0) {
						resolve({
							valid: false,
							reason: `Execution failed with exit code ${code}. File may be corrupted or incompatible.`,
						});
					} else {
						resolve({
							valid: false,
							reason: `Output does not contain 'Python': ${output}`,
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
 * - Resets restartAttempts counter on successful "Worker ready" message
 * - Closes stderr stream and unregisters handlers on errors
 * - Notifies UI via 'backend-status' events for loading/error states
 * - Handles StartupError from deterministic Python resolution
 */
async function spawnPythonWorker(): Promise<void> {
	if (pythonWorker) return;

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
	if (pythonExe.includes("python-runtime")) {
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
	pythonWorker = spawn(pythonExe, ["-u", scriptPath], {
		stdio: ["pipe", "pipe", "pipe"],
		cwd: is.dev ? process.cwd() : process.resourcesPath,
		// Hide window on Windows
		windowsHide: true,
		detached: posixDetached,
		env: {
			...process.env,
			PYTHONUNBUFFERED: "1", // belt-and-suspenders with -u flag
			PYTHONUTF8: "1", // Force UTF-8 file I/O on Windows (fixes charmap error reading tokenizer.json)
			OMP_NUM_THREADS: "2", // OpenMP thread pool (numpy, scipy)
			MKL_NUM_THREADS: "2", // Intel MKL thread pool
			TBB_NUM_THREADS: "2", // Intel TBB — controls OpenVINO JIT worker count
			OPENBLAS_NUM_THREADS: "2", // OpenBLAS thread pool
			INTRA_OP_NUM_THREADS: "2", // ONNX Runtime intra-op threads
			INTER_OP_NUM_THREADS: "1", // ONNX Runtime inter-op threads
			ELECTRON_USER_DATA_PATH: app.getPath("userData"),
			// Backend selection: "sherpa" (default) or "openvino"
			// Set INFERENCE_BACKEND=openvino in the environment to revert to
			// the OpenVINO LASR-CTC backend. Both backends remain installed;
			// only the active one loads its model at startup.
			INFERENCE_BACKEND: process.env.INFERENCE_BACKEND ?? "sherpa",
			// sherpa-onnx thread count (default 2 — conservative for 4C/8T mobile i5)
			SHERPA_NUM_THREADS: process.env.SHERPA_NUM_THREADS ?? "2",
		},
	});
	// Identity for this spawn: the close/error handlers below ignore callbacks
	// from any earlier worker so a stale callback cannot clobber the new
	// spawn's reader/ready-gate (restart race, PR #28 review F3).
	const thisWorker = pythonWorker;
	lastWorkerGroupKillAllowed = posixDetached;

	// Record pid + identity for cross-session orphan cleanup (issue #13
	// FA-D1): identity capture can fail (fast-exit race) — the record then
	// says so by its absence and the next cleanup safely kills nothing.
	if (pythonWorker.pid) {
		console.log(`[Main] Worker spawned successfully with PID: ${pythonWorker.pid}`);
		writePidRecord(pythonWorker.pid, pythonExe);
	} else {
		console.error(`[Main] Worker spawned but PID is undefined - process may have failed immediately`);
	}

	// Track early stdout lines for diagnostics (capped to avoid flooding)
	let stdoutLineCount = 0;
	const MAX_STARTUP_STDOUT_LINES = 50;
	// Ring of non-JSON startup lines for the timeout report (issue #9
	// E-OBS-001): the renderer/log previously got only a bare line count.
	const startupLines = createStartupLineBuffer(20);

	// Worker protocol v2 (issue #12): recreate the ready gate for this spawn
	// and route ALL worker stdout through the single protocol reader.
	workerReadyPromise = new Promise<void>((res, rej) => {
		resolveWorkerReady = res;
		rejectWorkerReady = rej;
	});
	// Mark rejections handled (startup failure with no in-flight request is a
	// normal path); handleTranscribe still observes the rejection via await.
	workerReadyPromise.catch(() => {});
	const reader = new ProtocolReader({
		onRawLine: (line) => {
			if (stdoutLineCount < MAX_STARTUP_STDOUT_LINES) {
				stdoutLineCount++;
				// Diagnostics only: never persist protocol envelopes — a result
				// envelope carries transcription text (PHI) and protocol data is
				// not diagnostic. Non-JSON lines (banners, DIAG) still log.
				if (!line.startsWith("{")) {
					console.log(`[Python Out] ${line}`);
					startupLines.add(line);
					if (stdoutLineCount === MAX_STARTUP_STDOUT_LINES) {
						console.log("[Python Out] ... (stdout logging throttled after 50 lines)");
					}
				}
			}
		},
		onEvent: (payload) => {
			if (payload.kind === "ready") {
				console.log("[Main] Worker ready signal received on stdout (envelope)");
				backendReady = true;
				restartAttempts = 0;
				// Clear the startup timeout
				if (workerStartupTimeout) {
					clearTimeout(workerStartupTimeout);
					workerStartupTimeout = null;
				}
				resolveWorkerReady();
				sendBackendStatus({
					status: "ready",
					message: "Ready",
				});
			} else if (payload.kind === "progress") {
				mainWindow?.webContents.send("backend-progress", {
					percent: typeof payload.percent === "number" ? payload.percent : null,
					message: typeof payload.message === "string" ? payload.message : "",
				});
			} else if (payload.kind === "backend-status") {
				const status = typeof payload.status === "string" ? payload.status : "loading";
				const message = typeof payload.message === "string" ? payload.message : "";
				if (status === "error") {
					// Model failed to load — surface the error immediately instead of
					// waiting up to 35 minutes for the first-run startup timeout.
					console.error("[Main] Worker startup error:", payload.error ?? message);
					if (workerStartupTimeout) {
						clearTimeout(workerStartupTimeout);
						workerStartupTimeout = null;
					}
					rejectWorkerReady(new Error(message));
					sendBackendStatus({ status: "error", message: `AI engine failed to start: ${payload.error ?? message}` });
				} else {
					sendBackendStatus({ status, message });
				}
			} else {
				console.warn(`[Main] Dropped worker event with unknown kind:`, payload);
			}
		},
		onDropped: (reason, detail) => {
			console.warn(`[Main] Dropped worker envelope (${reason}): ${detail}`);
		},
	});
	workerProtocolReader = reader;

	// The ONE persistent worker-stdout reader (issue #12 AC1): every line is
	// dispatched by id through the reader; no per-request listeners exist.
	pythonWorker.stdout?.on("data", (data) => {
		reader.feed(data);
	});

	// Start worker startup timeout — the budget comes from a FRESH first-run
	// classification taken at spawn time (issue #10 A-startup-022), not the
	// module-load constant removed with this change.
	const isFirstRunStartup = isFirstRun();
	const startupTimeoutMs = isFirstRunStartup
		? FIRST_RUN_STARTUP_TIMEOUT_MS
		: SUBSEQUENT_STARTUP_TIMEOUT_MS;
	console.log(
		`[Main] Starting worker startup timeout: ${startupTimeoutMs}ms (${isFirstRunStartup ? 'first-run' : 'subsequent-run'})`,
	);
	workerStartupTimeout = setTimeout(() => {
		if (!backendReady && pythonWorker) {
			// Distinguish timeout context for clearer user guidance
			const timeoutContext = isFirstRunStartup
				? "first-run AI engine setup exceeded limit"
				: "recovery from incomplete startup state exceeded limit";
			console.error(
				`[Main] Worker startup timeout after ${startupTimeoutMs}ms — ${timeoutContext}`,
			);
			// Log the captured startup stdout (issue #9 E-OBS-001): the lines
			// that explain the hang, not just how many of them there were.
			const captured = startupLines.lines();
			if (stdoutLineCount > 0) {
				console.log(
					`[Main] Captured ${stdoutLineCount} stdout lines before timeout; last ${captured.length} non-envelope lines:\n${startupLines.text()}`,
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
		}
	}, startupTimeoutMs);

	// Python logging stays on stderr (issue #12: it is no longer parsed for
	// control flow — readiness/progress/status arrive as structured stdout
	// envelopes routed through the protocol reader above).
	pythonWorker.stderr?.on("data", (data) => {
		console.error(`[Python Err] ${data.toString()}`);
	});

	pythonWorker.on("error", (err) => {
		if (pythonWorker !== thisWorker) return; // stale callback from a killed worker
		console.error("[Main] Python worker error:", err);
		pythonWorker = null;
		backendReady = false;
		// Close handler will manage restart logic
	});

	pythonWorker.on("close", (code) => {
		if (pythonWorker !== thisWorker) return; // stale callback from a killed worker
		console.log(`[Main] Python worker exited with code ${code}`);
		pythonWorker = null;
		backendReady = false;

		// Settle every in-flight request immediately (issue #12): without this,
		// a worker crash would leave the backpressure gate stuck until each
		// request's timeout fired. Each pending settles exactly once.
		workerProtocolReader?.failAll("Worker exited before response");
		rejectWorkerReady(new Error("Worker exited before ready"));
		workerProtocolReader = null;

		// Clear startup timeout if worker closes before being ready
		if (workerStartupTimeout) {
			clearTimeout(workerStartupTimeout);
			workerStartupTimeout = null;
		}

		if (shouldRestartWorker && restartAttempts < MAX_RESTART_ATTEMPTS) {
			// Jittered exponential backoff (issue #10 E-RETRY-001): ±25% around
			// min(1s * 2^attempt, 16s) so repeated crashes do not
			// phase-lock; reset happens on the ready envelope.
			const delay = computeRestartDelayMs(restartAttempts);
			restartAttempts++;
			console.log(
				`[Main] Restarting Python worker in ${delay}ms (attempt ${restartAttempts}/${MAX_RESTART_ATTEMPTS})...`,
			);
			sendBackendStatus( {
				status: "loading",
				message: `Recovering from startup issue (${restartAttempts}/${MAX_RESTART_ATTEMPTS})...`,
			});
			setTimeout(spawnPythonWorker, delay);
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

function stopWorkerHealthCheck(): void {
	if (workerHealthCheckInterval) {
		clearInterval(workerHealthCheckInterval);
		workerHealthCheckInterval = null;
	}
}

function startWorkerHealthCheck(): void {
	if (workerHealthCheckInterval) return;

	workerHealthCheckInterval = setInterval(() => {
		if (pythonWorker?.stdin && workerProtocolReader) {
			try {
				// Correlated ping (issue #12): the pong resolves its own request;
				// a dropped/timed-out ping only logs, it never affects transcribes.
				const ping = workerProtocolReader.createRequest({
					timeoutMs: PING_TIMEOUT_MS,
					onTimeout: () => {
						console.warn("[Main] Worker health check timed out (no pong)");
					},
				});
				pythonWorker.stdin.write(encodeRequest(ping.id, "ping"));
			} catch (e) {
				console.error("[Main] Failed to ping worker:", e);
			}
		}
	}, 30000); // Check every 30s
}

function stopPythonWorker(): void {
	if (pythonWorker) {
		shouldRestartWorker = false;
		pythonWorker.kill();
		pythonWorker = null;
	}
}

/**
 * Kills the Python worker process and all its child processes.
 *
 * Async bounded escalation (issue #13 FA-D2):
 * 1. Direct SIGTERM to the child, bounded wait
 * 2. Direct SIGKILL, bounded wait
 * 3. Tree-level kill — POSIX: process-group SIGKILL to -pid (guarded by the
 *    detached spawn mode recorded at spawn); Windows: taskkill /F /T, which
 *    is tree-correct without process-group semantics
 * 4. Cleans up the PID file
 */
async function killWorkerTree(): Promise<void> {
	if (!pythonWorker) {
		// Worker not running, nothing to kill
		return;
	}

	const pid = pythonWorker.pid;
	const worker = pythonWorker;
	pythonWorker = null;
	if (!pid) {
		// No PID available, just kill the direct child
		worker.kill();
		return;
	}

	try {
		await escalateKillTree({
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

	if (lifecycleDeps.isProcessAlive(pid)) {
		if (process.platform === "win32") {
			lifecycleDeps.exec(`taskkill /F /T /PID ${pid}`);
			console.log(`[Main] Forcefully killed Python worker tree (PID: ${pid})`);
		} else {
			console.warn(
				`[Main] Worker still alive after kill escalation (PID: ${pid})`,
			);
		}
	} else {
		console.log(`[Main] Python worker tree terminated (PID: ${pid})`);
	}

	// Clean up the PID record ONLY if it still refers to the worker we just
	// killed: a concurrent restart can spawn a new worker while this async
	// escalation runs, and that spawn's fresh record must survive.
	try {
		const record = parsePidRecord(readFileSync(PID_FILE, "utf8"));
		if (record === null || record.pid === pid) {
			unlinkSync(PID_FILE);
		}
	} catch {
		/* file already gone or unreadable — nothing to clean up */
	}
}

// IPC Handlers
/**
 * CRITICAL: Error boundary wrapper for transcription handler (S2-08)
 */
const handleTranscribeWithErrorBoundary = withErrorBoundary(
	handleTranscribe,
	"transcribeAudio",
);

/**
 * CRITICAL: Input validation middleware for transcription (S2-03)
 */
function validateTranscribeInput(
	audioBuffer: unknown,
): audioBuffer is Uint8Array {
	return (
		audioBuffer !== null &&
		typeof audioBuffer === "object" &&
		typeof audioBuffer.length === "number" &&
		audioBuffer.length >= 0
	);
}

/**
 * CRITICAL: Input validation middleware for vocabulary handlers (S2-03)
 */
function validateVocabularyAction(
	action: unknown,
	...args: unknown[]
): { valid: boolean; sanitized?: unknown[] } {
	// Validate action
	const actionResult = VocabularyActionSchema.safeParse(action);
	if (!actionResult.success) {
		console.warn("[Security] Invalid vocabulary action:", actionResult.error);
		return { valid: false };
	}

	// Validate arguments based on action type
	if (actionResult.data === "get") {
		return { valid: true, sanitized: [] };
	}

	if (actionResult.data === "add") {
		const addResult = VocabularyAddInputSchema.safeParse(args);
		if (!addResult.success) {
			console.warn("[Security] Invalid vocabulary add input:", addResult.error);
			return { valid: false };
		}
		return {
			valid: true,
			sanitized: [addResult.data.spoken, addResult.data.correct],
		};
	}

	if (actionResult.data === "delete") {
		const deleteResult = VocabularyDeleteInputSchema.safeParse(args);
		if (!deleteResult.success) {
			console.warn(
				"[Security] Invalid vocabulary delete input:",
				deleteResult.error,
			);
			return { valid: false };
		}
		return { valid: true, sanitized: [deleteResult.data.spoken] };
	}

	return { valid: false };
}

/**
 * CRITICAL: Error boundary wrapper for backend info handler (S2-08)
 */
const handleGetBackendInfoWithErrorBoundary = withErrorBoundary(
	handleGetBackendInfo,
	"getBackendInfo",
);

/**
 * CRITICAL: Error boundary wrapper for backend status handler (S2-08)
 */
const handleGetBackendStatusWithErrorBoundary = withErrorBoundary(
	handleGetBackendStatus,
	"getBackendStatus",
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
const handleRestartBackendWithErrorBoundary = withErrorBoundary(async () => {
	console.log("[Main] Manual backend restart requested via IPC");
	stopWorkerHealthCheck();
	await killWorkerTree();
	restartAttempts = 0;
	shouldRestartWorker = true;
	backendReady = false;
	await cleanupPreviousSession();
	await spawnPythonWorker();
	startWorkerHealthCheck();
	return { success: true };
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
 * Buffer validation:
 * - Validates audioBuffer has a 'length' property (IPC serialization converts Uint8Array)
 * - Enforces maximum buffer size limit (100MB) to prevent DoS attacks
 * - Verifies WAV format by checking 'RIFF' magic bytes
 *
 * Worker communication (protocol v2, issue #12):
 * - Waits for the worker's structured ready event (no fixed startup sleep)
 * - Sends a correlated envelope plus a length-prefixed binary audio frame
 *   over stdin; no temp WAV file is written by the main process
 * - The single protocol reader resolves the pending request by id; the
 *   per-request timeout is stored and cleared on settle
 *
 * @param {IpcMainInvokeEvent} event - IPC invoke event (not directly used)
 * @param {Uint8Array} audioBuffer - Audio data as Uint8Array (WAV format)
 * @returns {Promise<TranscribeResponse>} Transcription result with text, confidence, or error
 */
async function handleTranscribe(
	_event: IpcMainInvokeEvent,
	audioBuffer: Uint8Array,
): Promise<TranscriptionResponse> {
	// Check for backpressure limit
	if (inFlightCount >= MAX_IN_FLIGHT) {
		console.log(
			`[Main] Queue overflow: inFlightCount (${inFlightCount}) >= MAX_IN_FLIGHT (${MAX_IN_FLIGHT})`,
		);
		return { error: "BUSY_TRY_LATER" };
	}

	// Increment in-flight count
	inFlightCount++;

	// Validate audioBuffer - IPC serializes Uint8Array as plain object with length
	if (!audioBuffer || typeof audioBuffer.length !== "number") {
		inFlightCount--;
		return { error: "Invalid audio buffer: expected array-like object" };
	}

	// SECURITY: Validate audio buffer size (max 100MB)
	const MAX_AUDIO_BUFFER_SIZE = 100 * 1024 * 1024;
	if (audioBuffer.length > MAX_AUDIO_BUFFER_SIZE) {
		inFlightCount--;
		return { error: "Audio buffer too large" };
	}

	// Check WAV magic bytes
	const header = audioBuffer.slice(0, 4);
	const isWav = String.fromCharCode(...header) === "RIFF";
	if (!isWav && audioBuffer.length > 0) {
		inFlightCount--;
		return { error: "Invalid audio format - expected WAV" };
	}

	// Start timing for audio processing
	const startTime = Date.now();
	console.log(
		`[Main] transcribeAudio: Audio data received (${audioBuffer.length} bytes)`,
	);

	try {
		if (!pythonWorker) {
			await spawnPythonWorker();
		}
		if (!pythonWorker || !pythonWorker.stdin || !workerProtocolReader) {
			inFlightCount--;
			return { error: "Python worker not running" };
		}
		// Gate on the worker's structured ready event (issue #12 / #9 E-IPC-001):
		// replaces the fixed 1s post-spawn sleep. Rejects on STARTUP_ERROR or
		// worker exit, so requests fail fast instead of hanging.
		try {
			await workerReadyPromise;
		} catch (readyErr) {
			inFlightCount--;
			console.error("[Main] Worker not ready:", readyErr);
			return { error: "Python worker not ready" };
		}
	} catch (spawnErr) {
		inFlightCount--;
		console.error("[Main] Failed to spawn Python worker:", spawnErr);
		return { error: "Python worker not running" };
	}

	// Protocol v2 (issue #12): the WAV bytes travel to the worker over a
	// length-prefixed binary stdin frame. No temp WAV is written by the main
	// process; userData/temp_audio is owned (created/swept) by the worker.
	const buffer = Buffer.from(audioBuffer);
	const worker = pythonWorker;
	const reader = workerProtocolReader;
	if (!worker || !worker.stdin || !reader) {
		inFlightCount--;
		return { error: "Python worker not running" };
	}

	const pending = reader.createRequest({
		// The worker dequeues sequentially: scale the budget by the queue depth
		// (self included) so a request behind an in-flight transcription is not
		// timed out before the worker reaches it.
		timeoutMs: TRANSCRIBE_TIMEOUT_MS * Math.max(1, inFlightCount),
		validate: validateTranscriptionEnvelope,
	});
	const requestTimer = pending.timer;

	try {
		// Wire format (issue #12 design): ONE audio header line announcing the
		// byte count, then exactly N raw bytes. A separate transcribe-chunk
		// line would be dispatched by the worker as a frame WITHOUT a bytes
		// count and rejected INVALID_AUDIO_FRAME before the real audio arrived.
		worker.stdin.write(encodeAudioHeader(pending.id, buffer.length));
		worker.stdin.write(buffer);
	} catch (writeErr) {
		clearTimeout(requestTimer);
		inFlightCount--;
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
		return { ...payload, latency_ms: totalDuration } as unknown as TranscriptionResponse;
	} finally {
		// Settle bookkeeping (issue #10 E-IPC-003): the reader cleared the
		// per-request timer on every settle path; clear it here as well so no
		// path leaves a live timer behind, and decrement exactly once.
		clearTimeout(requestTimer);
		inFlightCount--;
	}
}

async function handleGetBackendInfo(): Promise<BackendInfoResponse> {
	// Only report ready when worker has emitted "Worker ready"
	const activeBackend = process.env.INFERENCE_BACKEND ?? "sherpa";
	const isSherpa = activeBackend === "sherpa";
	const response = {
		runtime: "Electron/Node",
		device: isSherpa ? "CPU (sherpa-onnx)" : "CPU (OpenVINO)",
		model: isSherpa
			? "MedASR CTC INT8 — Clinical Dictation"
			: "Whisper Small Medical (OpenVINO)",
		ready: backendReady,
		// Include cached status so renderer can recover state missed before listener registered
		status: lastBackendStatus.status,
		message: lastBackendStatus.message,
	};
	const parsed = BackendInfoResponseSchema.safeParse(response);
	if (!parsed.success) {
		console.warn("[Main] Backend info response drifted from its schema:", parsed.error.message);
	}
	return response;
}

async function handleGetBackendStatus(): Promise<BackendStatusResponse> {
	// Return current backend state for UI
	const isRunning = !!pythonWorker;
	const isReady = backendReady; // Use true startup readiness signal
	const response = {
		status: isReady ? "ready" : isRunning ? "loading" : "stopped",
		ready: isReady,
		running: isRunning,
	};
	const parsed = BackendStatusResponseSchema.safeParse(response);
	if (!parsed.success) {
		console.warn("[Main] Backend status response drifted from its schema:", parsed.error.message);
	}
	return response;
}

function notifyPythonWorkerVocabChanged(): void {
	if (pythonWorker?.stdin && workerProtocolReader) {
		// Correlated reload request (issue #12); fire-and-forget — the response
		// settles the pending entry (dropped silently on timeout).
		const request = workerProtocolReader.createRequest({
			timeoutMs: GENERIC_REQUEST_TIMEOUT_MS,
		});
		try {
			pythonWorker.stdin.write(encodeRequest(request.id, "reload_vocab"));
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
 * - 'add': Adds new correction term, validates input types and length (max 100 chars), sanitizes control chars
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
): Promise<VocabularyResponse | boolean> {
	const vocabPath = join(app.getPath("userData"), "user_vocab.json");

	// SECURITY: Parse and validate action using Zod schema
	const actionResult = VocabularyActionSchema.safeParse(action);
	if (!actionResult.success) {
		return { error: "Invalid vocabulary action" };
	}

	const validatedAction = actionResult.data;

 	// Get: Return cached vocabulary
 	if (validatedAction === "get") {
 		// Return cached vocabulary instead of parsing file every time
 		return vocabularyCache || { version: "1.0", corrections: {} };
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
		if (spoken.length > 100 || correct.length > 100) {
			return { error: "Term too long (max 100 characters)" };
		}

		// SECURITY: Sanitize control characters
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Intentional security measure to block control characters
		const sanitizedSpoken = spoken.replace(/[\x00-\x1F\x7F]/g, "");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Intentional security measure to block control characters
		const sanitizedCorrect = correct.replace(/[\x00-\x1F\x7F]/g, "");

		// Load existing vocabulary or create default
		let vocab: VocabularyResponse;
		if (existsSync(vocabPath)) {
			try {
				const data = JSON.parse(readFileSync(vocabPath, "utf-8"));
				vocab = VocabularyResponseSchema.parse(data); // Use Zod to validate existing data
			} catch {
				vocab = { version: "1.0", corrections: {} as Record<string, string> };
			}
		} else {
			vocab = { version: "1.0", corrections: {} as Record<string, string> };
		}

		// Add new term
		vocab.corrections[sanitizedSpoken] = sanitizedCorrect;

		// Write to file with error handling
		try {
			writeFileSync(vocabPath, JSON.stringify(vocab, null, 2));
		} catch (err) {
			console.error("[Vocabulary] Failed to write vocabulary:", err);
			return { error: "Failed to save vocabulary" };
		}

		// Notify Python worker to reload vocabulary
		notifyPythonWorkerVocabChanged();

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

		if (existsSync(vocabPath)) {
			try {
				const data = JSON.parse(readFileSync(vocabPath, "utf-8"));
				const vocab = VocabularyResponseSchema.parse(data);

				if (vocab.corrections?.[spoken]) {
					delete vocab.corrections[spoken];

					try {
						writeFileSync(vocabPath, JSON.stringify(vocab, null, 2));
					} catch (err) {
						console.error("[Vocabulary] Failed to write vocabulary:", err);
						return { error: "Failed to save vocabulary" };
					}

					// Notify Python worker to reload vocabulary
					notifyPythonWorkerVocabChanged();

					return true;
				}
			} catch (err) {
				console.error("[Vocabulary] Failed to read vocabulary:", err);
			}
		}
		return false;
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
			sandbox: false,
			contextIsolation: true,
		},
	});

	mainWindow.on("ready-to-show", () => {
		mainWindow?.show();
	});

	mainWindow.on("closed", () => {
		mainWindow = null;
	});

	mainWindow.webContents.setWindowOpenHandler((details) => {
		shell.openExternal(details.url);
		return { action: "deny" };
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

	// Set app user model id for windows
	electronApp.setAppUserModelId("com.electron");

	// Default open or close DevTools by F12 in development
	// and ignore CommandOrControl + R in production.
	// see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
	app.on("browser-window-created", (_, window) => {
		optimizer.watchWindowShortcuts(window);
	});

	/**
	 * Validates IPC sender for secure API access
	 * Only allows requests from renderer process
	 */
	function validateIpcSender(event: IpcMainInvokeEvent): boolean {
		// CRITICAL: Security - Only allow calls from renderer (webContents)
		if (!event.sender) {
			return false;
		}

		// Verify sender is a webContents instance and not destroyed
		const webContents = event.sender;
		if (typeof webContents.isDestroyed !== "function") {
			return false;
		}

		if (webContents.isDestroyed()) {
			return false;
		}

		return true;
	}

	// Register IPC handlers with security layers
	// CRITICAL: Namespace validation + error boundaries (S2-04, S2-08)

	// Start recording - spawns worker
	ipcMain.handle("omsat:startRecording", async (event) => {
		// Validate namespace
		if (!validateIpcNamespace("omsat:startRecording")) {
			return { error: "Unauthorized IPC channel" };
		}
		// Validate sender
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized startRecording attempt");
			return { error: "Unauthorized access" };
		}
		return await handleStartRecordingWithErrorBoundary(event);
	});

	// Stop recording - no-op (keep worker running)
	ipcMain.handle("omsat:stopRecording", async (event) => {
		if (!validateIpcNamespace("omsat:stopRecording")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized stopRecording attempt");
			return { error: "Unauthorized access" };
		}
		return { success: true }; // No-op handler
	});

	// Transcribe audio - with input validation and error boundary
	ipcMain.handle("omsat:transcribeAudio", async (event, audioBuffer) => {
		// Validate namespace
		if (!validateIpcNamespace("omsat:transcribeAudio")) {
			return { error: "Unauthorized IPC channel" };
		}
		// Validate sender
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized transcribeAudio attempt");
			return { error: "Unauthorized access" };
		}
		// Validate input
		if (!validateTranscribeInput(audioBuffer)) {
			console.warn("[Security] Invalid transcribeAudio input");
			return { error: "Invalid audio buffer" };
		}
		return await handleTranscribeWithErrorBoundary(event, audioBuffer);
	});

	// Get backend info
	ipcMain.handle("omsat:getBackendInfo", async (event) => {
		if (!validateIpcNamespace("omsat:getBackendInfo")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized getBackendInfo attempt");
			return { error: "Unauthorized access" };
		}
		return await handleGetBackendInfoWithErrorBoundary(event);
	});

	// Get backend status
	ipcMain.handle("omsat:getBackendStatus", async (event) => {
		if (!validateIpcNamespace("omsat:getBackendStatus")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized getBackendStatus attempt");
			return { error: "Unauthorized access" };
		}
		return await handleGetBackendStatusWithErrorBoundary(event);
	});

	// Add vocabulary term - with input validation
	ipcMain.handle("omsat:addVocabularyTerm", async (event, spoken, correct) => {
		if (!validateIpcNamespace("omsat:addVocabularyTerm")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized vocabulary add attempt");
			return { error: "Unauthorized access" };
		}
		// Input validation middleware
		const { valid, sanitized } = validateVocabularyAction(
			"add",
			spoken,
			correct,
		);
		if (!valid || !sanitized) {
			return { error: "Invalid vocabulary input" };
		}
		return await handleVocabularyWithErrorBoundary(event, "add", ...sanitized);
	});

	// Delete vocabulary term - with input validation
	ipcMain.handle("omsat:deleteVocabularyTerm", async (event, spoken) => {
		if (!validateIpcNamespace("omsat:deleteVocabularyTerm")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized vocabulary delete attempt");
			return { error: "Unauthorized access" };
		}
		// Input validation middleware
		const { valid, sanitized } = validateVocabularyAction("delete", spoken);
		if (!valid || !sanitized) {
			return { error: "Invalid vocabulary input" };
		}
		return await handleVocabularyWithErrorBoundary(
			event,
			"delete",
			...sanitized,
		);
	});

	// Get vocabulary terms
	ipcMain.handle("omsat:getVocabularyTerms", async (event) => {
		if (!validateIpcNamespace("omsat:getVocabularyTerms")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized vocabulary get attempt");
			return { error: "Unauthorized access" };
		}
		return await handleVocabularyWithErrorBoundary(event, "get");
	});

	// Clear transcript - no-op (frontend handles state)
	ipcMain.handle("omsat:clearTranscript", async (event) => {
		if (!validateIpcNamespace("omsat:clearTranscript")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized clearTranscript attempt");
			return { error: "Unauthorized access" };
		}
		return { success: true };
	});

	// Restart backend - with error boundary
	ipcMain.handle("omsat:restartBackend", async (event) => {
		if (!validateIpcNamespace("omsat:restartBackend")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized restart attempt");
			return { error: "Unauthorized access" };
		}
		return await handleRestartBackendWithErrorBoundary(event);
	});

	// Always-on-top toggle
	ipcMain.handle("omsat:setAlwaysOnTop", (event, enabled: unknown) => {
		if (!validateIpcNamespace("omsat:setAlwaysOnTop")) {
			return { error: "Unauthorized IPC channel" };
		}
		if (!validateIpcSender(event)) {
			console.warn("[Security] Unauthorized setAlwaysOnTop attempt");
			return { error: "Unauthorized access" };
		}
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

	// Start periodic process monitoring (every 30 seconds)
	setInterval(reportProcessMetrics, 30000);

	app.on("activate", () => {
		// On macOS it's common to re-create a window in the app when the
		// dock icon is clicked and there are no other windows open.
		if (BrowserWindow.getAllWindows().length === 0) createWindow();
	});
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
// Graceful worker shutdown state (issue #12): the first before-quit pass
// holds the quit open while the worker sweeps temp_audio; the second pass
// (after settle/timeout calls app.quit()) proceeds for real.
let workerShutdownStarted = false;
app.on("before-quit", (event) => {
	stopWorkerHealthCheck();
	if (workerShutdownStarted) {
		return; // graceful pass already ran — let the quit proceed
	}
	try {
		if (pythonWorker?.stdin && workerProtocolReader) {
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
			const shutdown = workerProtocolReader.createRequest({
				timeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS,
				onTimeout: finishShutdown,
			});
			shutdown.promise.then(finishShutdown).catch(finishShutdown);
			try {
				pythonWorker.stdin.write(encodeRequest(shutdown.id, "shutdown"));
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
