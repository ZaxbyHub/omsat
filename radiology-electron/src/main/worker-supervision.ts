/*
 * Worker supervision policy (issue #73): the thresholds and pure helpers the
 * main process uses to decide when the Python worker is hung, when a failure
 * must not be retried, when the restart ladder may reset, and which parent
 * environment variables the worker may inherit.
 *
 * Electron-free on purpose (same pattern as worker-lifecycle.ts): index.ts
 * owns the process and the timers; this module owns the decisions, so the
 * engine-supervision suite can import the real constants instead of copying
 * them.
 */

/** Health-check cadence: one correlated ping every 30 s, each answered within 15 s. */
export const HEALTH_PING_INTERVAL_MS = 30_000;
export const HEALTH_PING_TIMEOUT_MS = 15_000;

/**
 * Consecutive unanswered health pings (one every 30 s, each with a 15 s
 * timeout) after which the worker counts as hung and its tree is killed so
 * the close handler restarts it. Three misses means at least 75 s without a
 * single pong — far beyond one transcription (the per-request budget is 10 s
 * per queued request) — so a busy worker is not mistaken for a hung one.
 */
export const MISSED_PONGS_BEFORE_HUNG = 3;

/**
 * Upper bound on one stdin write waiting for 'drain'. The worker reads a
 * frame only after it finishes the request ahead of it, so a legitimate wait
 * can last as long as one queued transcription (10 s per in-flight request,
 * at most two in flight = 20 s). A wait past 30 s means the worker is not
 * reading its stdin at all.
 */
export const STDIN_DRAIN_TIMEOUT_MS = 30_000;

/** A stdin write that did not drain within its bound: the worker is not reading. */
export class StdinDrainTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`worker stdin did not drain within ${timeoutMs}ms`);
		this.name = "StdinDrainTimeoutError";
	}
}

/**
 * Uptime after the ready event that proves a worker stable. Until a worker
 * has completed one transcription or stayed up this long, its exit counts
 * toward the restart limit (the ready event arrives BEFORE the worker's
 * warm-up inference, so ready alone proves nothing about stability).
 */
export const WORKER_STABLE_UPTIME_MS = 5 * 60_000;

/**
 * Worker error codes that a restart cannot fix: the same interpreter and
 * the same install will fail the same way. IMPORT_FAILED is emitted when a
 * required package is missing (inference_worker.py dependency pre-flight).
 */
export const NON_RETRYABLE_WORKER_ERRORS: ReadonlySet<string> = new Set(["IMPORT_FAILED"]);

/**
 * True when a worker backend-status error must stop automatic restarts:
 * either the worker marked it `retryable: false`, or its code is in
 * NON_RETRYABLE_WORKER_ERRORS.
 */
export function isNonRetryableWorkerError(payload: Record<string, unknown>): boolean {
	if (payload.retryable === false) return true;
	return typeof payload.error === "string" && NON_RETRYABLE_WORKER_ERRORS.has(payload.error);
}

/**
 * The user-facing text for a worker startup error: the worker's own message
 * (which names, for example, the missing packages), with the machine code
 * appended when it adds information.
 */
export function describeWorkerStartupError(payload: Record<string, unknown>): string {
	const message = typeof payload.message === "string" ? payload.message.trim() : "";
	const code = typeof payload.error === "string" ? payload.error.trim() : "";
	if (message && code && code !== message) return `${message} (${code})`;
	return message || code || "unknown error";
}

/**
 * Counts consecutive missed pongs for ONE worker session. Misses are counted
 * only after the session has answered at least one ping: the worker reports
 * ready before its warm-up inference and only then starts reading stdin, so
 * silence before the first pong is warm-up, not a hang (a worker that never
 * reaches its read loop is caught by the stdin drain bound instead, as soon
 * as audio is sent). A new session id resets the count.
 */
export function createPongTracker(maxMissed: number = MISSED_PONGS_BEFORE_HUNG) {
	let sessionId: number | null = null;
	let answered = false;
	let missed = 0;
	function bind(id: number): void {
		if (id !== sessionId) {
			sessionId = id;
			answered = false;
			missed = 0;
		}
	}
	return {
		/** A pong arrived for this session: it is alive; the miss count resets. */
		pong(id: number): void {
			bind(id);
			answered = true;
			missed = 0;
		},
		/** A ping timed out. Returns true when the session now counts as hung. */
		miss(id: number): boolean {
			bind(id);
			if (!answered) return false;
			missed++;
			return missed >= maxMissed;
		},
	};
}

/**
 * Parent environment variables the worker may inherit, compared
 * case-insensitively (Windows environment names are case-insensitive and
 * Node reports them in their original case, e.g. `Path`, `SystemRoot`).
 * Everything else is dropped — notably PYTHONPATH, PYTHONHOME,
 * PYTHONSTARTUP and every other PYTHON* variable, HF_* and TRANSFORMERS_*
 * (main sets the offline pair itself), proxy variables, and loader
 * injection variables such as LD_PRELOAD.
 *
 * What is kept and why: the Windows system variables the interpreter and its
 * DLL loading need (SYSTEMROOT, WINDIR, PATH, ...), the temp and profile
 * directories (the worker reads APPDATA and LOCALAPPDATA directly, and
 * Python's user site-packages lives under APPDATA in development), locale
 * and time zone, and the worker's own optional tuning knobs (LOG_LEVEL,
 * OV_CONFIG_MODE). Any OMSAT_* variable is the app's own flag and passes.
 */
export const WORKER_ENV_PASSTHROUGH: readonly string[] = [
	// Windows system
	"SYSTEMROOT",
	"WINDIR",
	"SYSTEMDRIVE",
	"COMSPEC",
	"PATH",
	"PATHEXT",
	"PROGRAMDATA",
	"ALLUSERSPROFILE",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"PROGRAMW6432",
	"COMMONPROGRAMFILES",
	"COMMONPROGRAMFILES(X86)",
	"COMMONPROGRAMW6432",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
	"PROCESSOR_IDENTIFIER",
	"OS",
	// Temp and profile directories
	"TEMP",
	"TMP",
	"TMPDIR",
	"APPDATA",
	"LOCALAPPDATA",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"HOME",
	"USERNAME",
	"USER",
	"LOGNAME",
	// Locale and time
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	// Worker tuning knobs it reads itself
	"LOG_LEVEL",
	"OV_CONFIG_MODE",
];

const PASSTHROUGH_UPPER = new Set(WORKER_ENV_PASSTHROUGH.map((name) => name.toUpperCase()));
const APP_FLAG_PREFIX = "OMSAT_";

/**
 * True when `pythonExe` is the interpreter bundled in the install
 * (`<resources>/python-runtime/...`) rather than a developer or system
 * Python found on PATH.
 */
export function isBundledPythonRuntime(pythonExe: string): boolean {
	return /[\\/]python-runtime[\\/]/i.test(pythonExe);
}

/**
 * Env that only the bundled runtime gets: it is a relocated interpreter, not
 * a venv (bundle-python.js drops pyvenv.cfg), so nothing else keeps a user's
 * own %APPDATA%\Python\Python3xx\site-packages ahead of the bundled
 * packages. A dev or system Python keeps its user site (pip --user packages).
 */
export function bundledRuntimeEnv(pythonExe: string): Record<string, string> {
	return isBundledPythonRuntime(pythonExe) ? { PYTHONNOUSERSITE: "1" } : {};
}

/**
 * Builds the worker environment: the allow-listed subset of `parent`, then
 * `explicit` on top. An explicit key replaces any parent variable whose name
 * differs only in case, so the worker never sees two spellings of one name.
 */
export function buildWorkerEnv(
	parent: NodeJS.ProcessEnv,
	explicit: Record<string, string>,
): Record<string, string> {
	const explicitUpper = new Set(Object.keys(explicit).map((key) => key.toUpperCase()));
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(parent)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (explicitUpper.has(upper)) continue;
		if (PASSTHROUGH_UPPER.has(upper) || upper.startsWith(APP_FLAG_PREFIX)) {
			env[key] = value;
		}
	}
	return { ...env, ...explicit };
}
