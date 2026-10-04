/**
 * Worker lifecycle core (issue #13) — process-identity verification, guarded
 * cleanup, bounded kill escalation, restart backoff, self-CPU metrics, and the
 * bounded log engine.
 *
 * This module has NO Electron imports: every OS boundary (exec, file reads,
 * process signals, time) is injected via `LifecycleDeps`, so the Windows and
 * POSIX branches are honestly testable from any host.
 */

export interface PidRecord {
	pid: number;
	/**
	 * Platform-scoped process start stamp, stored as a string. Windows: UTC
	 * ISO-8601 (PowerShell). Linux: /proc/<pid>/stat starttime in clock ticks.
	 * darwin: `ps -o lstart=` wall-clock text. The forms are intentionally
	 * stringly-typed per platform — matching MUST use the same capture path
	 * that produced the stored value; never compare stamps across platforms.
	 */
	start_time: string;
	exe: string;
	/**
	 * Owning app-instance token (issue #37 F-006): each app launch mints a
	 * fresh token; cleanup NEVER kills a record stamped with the CURRENT
	 * session's token (the restart window can re-write a record for a worker
	 * this instance is about to manage). Records from a pre-token build fail
	 * parse and are removed — never killed (fail-safe direction).
	 */
	session_token: string;
}

/** Bounded-wait knobs for the kill escalation (overridable in tests). */
export interface EscalationOpts {
	/** Per-stage grace period before escalating (default 2000ms). */
	graceMs?: number;
	/** Liveness poll interval while waiting out a stage (default 100ms). */
	pollMs?: number;
}

export interface LifecycleDeps {
	platform: NodeJS.Platform;
	/**
	 * Runs a shell command asynchronously (issue #37 F-013): resolves to
	 * trimmed stdout, or null on any failure. Identity capture happens off the
	 * Electron main thread — a hung PowerShell must never block event loop
	 * dispatch, only the awaiting capture.
	 */
	exec(command: string): Promise<string | null>;
	/** Reads a UTF-8 text file; null on any error (missing, EACCES, ...). */
	readTextFile(path: string): string | null;
	fileExists(path: string): boolean;
	unlinkFile(path: string): void;
	writeTextFile(path: string, data: string): void;
	renameFile(from: string, to: string): void;
	/**
	 * Signals an arbitrary (not-necessarily-ours) process. `signal` 0 probes
	 * liveness; throws when the process does not exist.
	 */
	killProcess(pid: number, signal: number | string): void;
	isProcessAlive(pid: number): boolean;
	/** Signals the process GROUP led by `pid` (negative-PID form). */
	killProcessGroup(pid: number, signal: number | string): void;
	sleep(ms: number): Promise<void>;
	warn(message: string): void;
	info(message: string): void;
}

// ---------------------------------------------------------------------------
// PID record schema
// ---------------------------------------------------------------------------

export function serializePidRecord(record: PidRecord): string {
	return JSON.stringify(record);
}

/** Parses a `worker.pid` record; null for anything that is not the schema. */
export function parsePidRecord(raw: string): PidRecord | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return null;
		const cand = parsed as Record<string, unknown>;
		if (
			typeof cand.pid !== "number" ||
			!Number.isInteger(cand.pid) ||
			cand.pid <= 0 ||
			typeof cand.start_time !== "string" ||
			cand.start_time.length === 0 ||
			typeof cand.exe !== "string" ||
			cand.exe.length === 0 ||
			typeof cand.session_token !== "string" ||
			cand.session_token.length === 0
		) {
			return null;
		}
		return {
			pid: cand.pid,
			start_time: cand.start_time,
			exe: cand.exe,
			session_token: cand.session_token,
		};
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Process identity capture (single clock domain per platform)
// ---------------------------------------------------------------------------

export interface ProcessIdentity {
	exe: string | null;
	startTime: string | null;
}

/**
 * Captures the live identity of `pid` in the SAME domain the record stores:
 * Windows → image path + UTC ISO-8601 creation (one PowerShell call);
 * Linux → /proc/<pid>/cmdline arg0 + /proc/<pid>/stat starttime (field 22,
 * parsed after the LAST `)` so a comm containing spaces or parens is safe);
 * darwin → `ps -o command=` first token + `ps -o lstart=`. Any read failure
 * yields null fields, which callers MUST treat as unverifiable → never kill.
 */
export async function captureProcessIdentity(
	pid: number,
	deps: LifecycleDeps,
): Promise<ProcessIdentity> {
	// Defensive: every current caller passes a validated positive pid, but a
	// malformed one here would build nonsense /proc paths or shell commands.
	if (!Number.isInteger(pid) || pid <= 0) {
		return { exe: null, startTime: null };
	}
	if (deps.platform === "win32") {
		// wmic is deprecated/removed (Win11 24H2+) — PowerShell only.
		// Get-Process exposes StartTime (CreationDate is the CIM/WMI property
		// name and is NOT present on the process object).
		const out = await deps.exec(
			`powershell -NoProfile -Command "$p = Get-Process -Id ${pid}; $p.Path; $p.StartTime.ToUniversalTime().ToString('o')"`,
		);
		if (out === null) return { exe: null, startTime: null };
		const lines = out
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.length > 0);
		if (lines.length < 2) return { exe: null, startTime: null };
		return { exe: lines[lines.length - 2], startTime: lines[lines.length - 1] };
	}

	if (deps.platform === "linux") {
		const stat = deps.readTextFile(`/proc/${pid}/stat`);
		const cmdline = deps.readTextFile(`/proc/${pid}/cmdline`);
		let startTime: string | null = null;
		if (stat !== null) {
			// Fields: 1 pid, 2 comm (may contain spaces/parens) ... 22 starttime.
			// Skip to after the LAST ')' so the comm contents cannot shift fields.
			const closeIdx = stat.lastIndexOf(")");
			if (closeIdx !== -1) {
				const after = stat.slice(closeIdx + 1).trim().split(/\s+/);
				// after[0] is field 3 (state) → field 22 is after[19].
				startTime = after.length >= 20 ? (after[19] ?? null) : null;
			}
		}
		const exe =
			cmdline !== null
				? (cmdline.split("\0")[0]?.trim() || null)
				: null;
		return { exe, startTime };
	}

	// darwin (and other POSIX without /proc): ps in wall-clock text domain.
	const exe = await deps.exec(`ps -o command= -p ${pid}`);
	const startTime = await deps.exec(`ps -o lstart= -p ${pid}`);
	const exeToken = exe !== null ? (exe.split(/\s+/)[0] ?? null) : null;
	return { exe: exeToken, startTime };
}

/**
 * Windows Get-Process StartTime has second granularity: a same-second PID
 * reuse with a coincidentally matching image would compare equal. Any delta
 * below this bound is treated as UNVERIFIABLE (→ no kill), never as a match.
 */
const WINDOWS_MIN_TRUST_DELTA_MS = 2000;

export type IdentityVerdict = "verified" | "mismatch" | "unverifiable";

/**
 * Compares a stored record against the live process. `mismatch` and
 * `unverifiable` BOTH forbid killing; they are distinguished only for logs.
 */
export async function verifyPidIdentity(
	record: PidRecord,
	deps: LifecycleDeps,
): Promise<IdentityVerdict> {
	if (!deps.isProcessAlive(record.pid)) return "mismatch";
	const live = await captureProcessIdentity(record.pid, deps);
	if (live.exe === null || live.startTime === null) return "unverifiable";

	if (deps.platform === "win32") {
		const exeMatches =
			live.exe.toLowerCase().replace(/\//g, "\\") ===
			record.exe.toLowerCase().replace(/\//g, "\\");
		if (!exeMatches) return "mismatch";
		if (live.startTime !== record.start_time) {
			// Same-second PID reuse guard: near-identical stamps are suspect.
			const liveMs = Date.parse(live.startTime);
			const storedMs = Date.parse(record.start_time);
			if (
				Number.isFinite(liveMs) &&
				Number.isFinite(storedMs) &&
				Math.abs(liveMs - storedMs) < WINDOWS_MIN_TRUST_DELTA_MS
			) {
				return "unverifiable";
			}
			return "mismatch";
		}
		return "verified";
	}

	if (live.exe !== record.exe) return "mismatch";
	if (live.startTime !== record.start_time) return "mismatch";
	return "verified";
}

// ---------------------------------------------------------------------------
// Guarded cross-session cleanup
// ---------------------------------------------------------------------------

const ESCALATION_DEFAULTS: Required<EscalationOpts> = {
	graceMs: 2000,
	pollMs: 100,
};

async function waitUntilGone(
	pid: number,
	deps: LifecycleDeps,
	opts: Required<EscalationOpts>,
): Promise<boolean> {
	const deadline = opts.graceMs;
	// pollMs is externally supplied: a 0 (or negative) value would never
	// advance `waited`, spinning forever — clamp it to a real interval.
	const pollMs = Math.max(1, opts.pollMs);
	let waited = 0;
	while (waited < deadline) {
		if (!deps.isProcessAlive(pid)) return true;
		// Don't sleep past the deadline — the final liveness check below is
		// the authoritative answer, and overshooting only adds quit latency.
		if (waited + pollMs > deadline) break;
		await deps.sleep(pollMs);
		waited += pollMs;
	}
	return !deps.isProcessAlive(pid);
}

/**
 * Cross-session stale-worker cleanup (issue #13, FA-D1): NEVER force-kills a
 * PID whose identity cannot be verified. Unparseable/legacy records, unread
 * process metadata, and any exe/start-time mismatch all take the safe path:
 * delete the stale file, warn, kill nothing. Only a FULLY verified record is
 * signalled, with direct TERM first and (POSIX) the process-group escalation
 * behind the detached-spawn guard — a pre-upgrade bare-pid file can never
 * verify, so the group form only ever fires for workers we spawned detached.
 */
export async function cleanupStaleWorker(opts: {
	pidFile: string;
	deps: LifecycleDeps;
	/** Session token of the CURRENT app instance (issue #37 F-006). */
	currentSessionToken: string;
	escalation?: EscalationOpts;
}): Promise<{ killed: boolean; reason: string }> {
	const { pidFile, deps, currentSessionToken } = opts;
	const esc = { ...ESCALATION_DEFAULTS, ...(opts.escalation ?? {}) };
	const removeStale = (reason: string): { killed: boolean; reason: string } => {
		try {
			deps.unlinkFile(pidFile);
		} catch {
			/* already gone */
		}
		deps.warn(`[Main] Stale worker.pid NOT killed (${reason}); file removed`);
		return { killed: false, reason };
	};

	if (!deps.fileExists(pidFile)) return { killed: false, reason: "absent" };
	const raw = deps.readTextFile(pidFile);
	if (raw === null) return removeStale("unreadable pid file");
	const record = parsePidRecord(raw);
	if (record === null) return removeStale("unparseable or legacy pid record");

	// Session-token guard (issue #37 F-006): a record stamped with THIS
	// instance's token is never a cross-session orphan. The restart window
	// (a fresh record written by this instance during a kill escalation)
	// must survive the follow-up cleanup — placed BEFORE identity
	// verification so neither the exec probes nor any kill path can run.
	if (record.session_token === currentSessionToken) {
		return { killed: false, reason: "current-session" };
	}

	const verdict = await verifyPidIdentity(record, deps);
	if (verdict !== "verified") {
		return removeStale(`identity ${verdict} for pid ${record.pid}`);
	}

	// Identity verified — this is our own previous worker (or a same-identity
	// re-execution of it); terminate it and its tree.
	deps.info(
		`[Main] Previous-session worker identity verified (pid ${record.pid}); terminating`,
	);
	// PID-recycling guard (CS-1): a raw liveness poll can be fooled when the
	// worker dies mid-escalation and its PID is recycled — every SUBSEQUENT
	// signal therefore re-verifies the target's identity first and stops the
	// escalation if the pid now belongs to someone else.
	const targetStillOurs = async (): Promise<boolean> =>
		(await verifyPidIdentity(record, deps)) === "verified";
	const stopEscalation = (): { killed: boolean; reason: string } => {
		deps.info(
			`[Main] Previous-session worker ${record.pid} exited during escalation (or PID replaced) — no further signals sent`,
		);
		// The cleanup goal is met either way: our worker is gone, and an
		// unrelated replacement is deliberately untouched.
		return { killed: true, reason: "exited-during-escalation" };
	};
	try {
		deps.killProcess(record.pid, "SIGTERM");
	} catch {
		return { killed: false, reason: "died before signal" };
	}
	if (await waitUntilGone(record.pid, deps, esc)) {
		return { killed: true, reason: "sigterm" };
	}
	if (deps.platform !== "win32") {
		// The verified record was written by a previous run of THIS app, which
		// (post-fix) spawned its worker detached — the negative-PID forms are
		// guarded by that spawn mode (AC2). Pre-upgrade records never get here.
		if (!(await targetStillOurs())) return stopEscalation();
		let groupTermDelivered = true;
		try {
			deps.killProcessGroup(record.pid, "SIGTERM");
		} catch {
			/* group may not exist (pre-upgrade session) — direct signal already sent */
			groupTermDelivered = false;
		}
		if (await waitUntilGone(record.pid, deps, esc)) {
			return {
				killed: true,
				reason: groupTermDelivered ? "group-sigterm" : "sigterm",
			};
		}
		if (!(await targetStillOurs())) return stopEscalation();
		let groupKillDelivered = true;
		try {
			deps.killProcessGroup(record.pid, "SIGKILL");
		} catch {
			/* already gone */
			groupKillDelivered = false;
		}
		const gone = await waitUntilGone(record.pid, deps, esc);
		if (!gone) {
			// Survived even the group SIGKILL (stuck in uninterruptible I/O).
			// Keep the record so the next session can retry cleanup.
			deps.warn(
				`[Main] Previous-session worker ${record.pid} survived full kill escalation — keeping pid record for retry`,
			);
			return { killed: false, reason: "survived-escalation" };
		}
		return {
			killed: true,
			reason: groupKillDelivered ? "group-sigkill" : "exited-during-escalation",
		};
	}
	// Windows: taskkill /F /T is tree-correct for a verified pid — but only
	// for OUR pid, never for a recycled one.
	if (!(await targetStillOurs())) return stopEscalation();
	const taskkillOutput = await deps.exec(`taskkill /F /T /PID ${record.pid}`);
	if (taskkillOutput === null) {
		// taskkill failed (process gone between verify and kill, or blocked).
		// Keep the record: if the worker is still alive the next session can
		// retry; if it is dead the liveness check will discard it then.
		deps.warn(
			`[Main] taskkill /F /T failed for verified pid ${record.pid} — keeping pid record for retry`,
		);
		return { killed: false, reason: "taskkill-failed" };
	}
	return { killed: true, reason: "taskkill" };
}

// ---------------------------------------------------------------------------
// In-session kill escalation (killWorkerTree core)
// ---------------------------------------------------------------------------

/**
 * In-session escalation against OUR child (issue #13, FA-D2; final stage and
 * survival verdict added by issue #36 F-009): direct SIGTERM → bounded wait →
 * direct SIGKILL → bounded wait → group SIGKILL (guarded by `allowGroupKill`)
 * → POSIX FINAL stage → bounded wait. The negative-PID group signal fires ONLY
 * when `allowGroupKill` is true, which the spawner sets exactly when it
 * spawned the child detached on POSIX — the guard that makes the semantics
 * real instead of assumed.
 *
 * Returns the survival verdict. Exit-event proof (waitForChildExit) wins
 * whenever it exists; a liveness poll produces the verdict only on paths that
 * never waited (the `!allowGroupKill` fall-through and Windows) — a poll that
 * contradicts exit-event proof would only over-keep a pid record, which is
 * safe under the keep-for-retry contract, so polls never override proof.
 */
export async function escalateKillTree(opts: {
	pid: number;
	allowGroupKill: boolean;
	signalChild: (signal: NodeJS.Signals) => void;
	/**
	 * Resolves true when OUR child exited within `graceMs` (child exit/error
	 * event), false on timeout. Exit-event binding is deliberate (CS-1): a
	 * raw PID liveness poll can be fooled by PID recycling, which would aim
	 * the later group signal at an unrelated process group.
	 */
	waitForChildExit: (graceMs: number) => Promise<boolean>;
	deps: LifecycleDeps;
	escalation?: EscalationOpts;
}): Promise<"terminated" | "survived"> {
	const { pid, allowGroupKill, signalChild, waitForChildExit, deps } = opts;
	const esc = { ...ESCALATION_DEFAULTS, ...(opts.escalation ?? {}) };

	try {
		signalChild("SIGTERM");
	} catch {
		/* fall through to the exit wait — the SIGKILL stages remain armed */
	}
	if (await waitForChildExit(esc.graceMs)) {
		deps.info(`[Main] Worker terminated on SIGTERM (pid ${pid})`);
		return "terminated";
	}
	try {
		signalChild("SIGKILL");
	} catch {
		/* fall through to the exit wait */
	}
	if (await waitForChildExit(esc.graceMs)) {
		deps.info(`[Main] Worker terminated on SIGKILL (pid ${pid})`);
		return "terminated";
	}
	if (allowGroupKill) {
		let groupKillDelivered = true;
		try {
			deps.killProcessGroup(pid, "SIGKILL");
		} catch {
			/* group already gone */
			groupKillDelivered = false;
		}
		if (await waitForChildExit(esc.graceMs)) {
			deps.info(`[Main] Worker group killed (pid ${pid})`);
			return "terminated";
		}
		deps.warn(
			`[Main] Worker survived kill escalation stages (pid ${pid}${groupKillDelivered ? "" : ", group signal failed"})`,
		);
	}
	// Final POSIX stage (issue #36 F-009): the process.kill(-pgid, SIGKILL)
	// mirror of the Windows taskkill /F /T fallback. Fires on POSIX survivors
	// of every prior stage — a group re-fire when the spawn was detached with
	// its own group, a direct SIGKILL re-escalation otherwise. Windows is
	// excluded: its tree-correct taskkill fallback stays in killWorkerTree's
	// preserved tail.
	if (deps.platform !== "win32") {
		let finalDelivered = true;
		try {
			if (allowGroupKill) {
				deps.killProcessGroup(pid, "SIGKILL");
			} else {
				signalChild("SIGKILL");
			}
		} catch {
			/* target already gone */
			finalDelivered = false;
		}
		if (await waitForChildExit(esc.graceMs)) {
			deps.info(`[Main] Worker killed by final POSIX escalation stage (pid ${pid})`);
			return "terminated";
		}
		deps.warn(
			`[Main] Worker survived final POSIX escalation stage (pid ${pid}${finalDelivered ? "" : ", final signal failed"})`,
		);
		return "survived";
	}
	// Windows (and any never-waited path): the verdict comes from a final
	// liveness poll — used only where no exit-event proof exists.
	if (deps.isProcessAlive(pid)) {
		return "survived";
	}
	return "terminated";
}

// ---------------------------------------------------------------------------
// Restart backoff
// ---------------------------------------------------------------------------

export const RESTART_BASE_DELAY_MS = 1000;
export const RESTART_MAX_DELAY_MS = 16000;

/**
 * Exponential restart delay with ±25% jitter, capped at 16s (issue #10
 * E-RETRY-001). Jitter prevents phase-locked retry storms across replicas of
 * the same crash; the clamp keeps the schedule bounded in both directions.
 */
export function computeRestartDelayMs(
	attempt: number,
	rng: () => number = Math.random,
): number {
	const exponential = Math.min(
		RESTART_BASE_DELAY_MS * 2 ** Math.max(0, attempt),
		RESTART_MAX_DELAY_MS,
	);
	const jittered = exponential * (0.75 + rng() * 0.5);
	return Math.max(1, Math.min(RESTART_MAX_DELAY_MS, Math.round(jittered)));
}

// ---------------------------------------------------------------------------
// Self-CPU metric (issue #8 E-METRICS-001 / #6 C10)
// ---------------------------------------------------------------------------

/**
 * Percent of TOTAL core capacity used by this process over a sampling window:
 * `(deltaMicros / 1e6) / (windowMs / 1000 * cpuCount) * 100`. Normalization
 * shape matches the old `loadavg/cpuCount` formula so the >10% threshold
 * keeps its intent — but unlike `os.loadavg()` (always [0,0,0] on Windows),
 * `process.cpuUsage()` deltas are real on every platform.
 */
export function computeCpuPercentage(
	deltaMicroseconds: number,
	windowMs: number,
	cpuCount: number,
): number {
	if (windowMs <= 0 || cpuCount <= 0) return 0;
	const seconds = deltaMicroseconds / 1e6;
	const capacitySeconds = (windowMs / 1000) * cpuCount;
	return Math.min(100, (seconds / capacitySeconds) * 100);
}

// ---------------------------------------------------------------------------
// Bounded log engine (issue #9 E-MEM-001 / #10 E-LOG-001)
// ---------------------------------------------------------------------------

export interface LogEngine {
	enqueue(line: string): void;
	pendingCount(): number;
	droppedCount(): number;
}

// Abort a drain after this many consecutive failed appends, keeping the
// batch queued (retried on the next enqueue). Bounds the in-loop retry under
// synchronous scheduleTick implementations and permanent failures.
const MAX_CONSECUTIVE_APPEND_FAILURES = 3;

/**
 * Admission filter for worker stderr chunks (issue #41 F-052) — the same
 * PHI shape the stdout path applies to protocol lines (a `{`-prefixed
 * envelope may carry transcription text and is never persisted), plus a
 * size bound so a raw multi-KB traceback cannot reach main.log in full.
 * Chunk-shaped by design: chunks arrive per stderr write; an envelope line
 * INTERIOR to a multi-line chunk passes (the stdout-side protocol reader is
 * the line-shaped gate). Returns null to drop, otherwise the admitted text.
 */
export function filterWorkerStderr(chunk: string): string | null {
	if (chunk.startsWith("{")) {
		return null; // envelope-shaped — may carry PHI (issue #12 rule, mirrored)
	}
	const MAX_STDERR_CHUNK_CHARS = 2000;
	if (chunk.length > MAX_STDERR_CHUNK_CHARS) {
		return chunk.slice(0, MAX_STDERR_CHUNK_CHARS) + "[...clipped]";
	}
	return chunk;
}

export function createLogEngine(opts: {
	append: (line: string) => Promise<void>;
	scheduleTick: (fn: () => void) => void;
	/** Synchronous console (originalConsoleError) — never queued. */
	syncError: (message: string) => void;
	maxEntries?: number;
	batchSize?: number;
	dropReportInterval?: number;
}): LogEngine {
	const maxEntries = opts.maxEntries ?? 10_000;
	const batchSize = opts.batchSize ?? 32;
	const dropReportInterval = opts.dropReportInterval ?? 1000;
	const queue: string[] = [];
	let draining = false;
	let dropped = 0;
	let lastReportedDrop = 0;
	let writeFailures = 0;
	let lastReportedWriteFailure = 0;

	const reportDrop = (): void => {
		// Rate-limited SYNCHRONOUS report: a queued warning could itself be
		// dropped, and one line per drop would flood the console under pressure.
		if (dropped === 1 || dropped - lastReportedDrop >= dropReportInterval) {
			lastReportedDrop = dropped;
			opts.syncError(
				`[Log queue] Dropped ${dropped} log line(s) (queue overflow bound ${maxEntries})`,
			);
		}
	};

	const drain = async (): Promise<void> => {
		if (draining) return;
		draining = true;
		try {
			// Issue #41 F-010: a failed append used to lose its batch (spliced
			// off, reported, gone). The batch is now re-enqueued at the head
			// (original order preserved) and retried inside the same drain
			// after one scheduleTick yield. The consecutive-failure cap ends
			// the loop with the batch RETAINED — mandatory for termination
			// when scheduleTick is synchronous (an uncapped in-loop retry
			// recurses forever in microtasks) and under a permanent failure.
			let consecutiveFailures = 0;
			while (queue.length > 0) {
				const batch = queue.splice(0, batchSize);
				try {
					await opts.append(batch.join(""));
					consecutiveFailures = 0;
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					// Re-queue at the head, then keep FIFO order intact by
					// dropping from the TAIL past the hard bound (counted +
					// reported through the same rate-limited overflow path).
					// Policy note: enqueue-side overflow drops the incoming
					// OLDEST line to protect recent diagnostics; this side
					// drops the queued NEWEST lines to preserve the write
					// order of already-accepted lines.
					queue.unshift(...batch);
					while (queue.length > maxEntries) {
						queue.pop();
						dropped += 1;
						reportDrop();
					}
					// Rate-limited synchronous report on its own counter, so
					// write failures never suppress overflow reports (and
					// fire on the FIRST failure, not only past an interval).
					writeFailures += 1;
					if (
						writeFailures === 1 ||
						writeFailures - lastReportedWriteFailure >= dropReportInterval
					) {
						lastReportedWriteFailure = writeFailures;
						opts.syncError(
							`[File write failed] batch retained for retry: ${msg}`,
						);
					}
					consecutiveFailures += 1;
					if (consecutiveFailures >= MAX_CONSECUTIVE_APPEND_FAILURES) {
						break; // batch stays queued; the next enqueue retries it
					}
				}
				// Yield between batches so a burst of writes cannot starve the
				// loop (also the retry delay after a failed append).
				await new Promise<void>((resolve) => opts.scheduleTick(resolve));
			}
		} finally {
			draining = false;
		}
	};

	return {
		enqueue(line: string): void {
			if (queue.length >= maxEntries) {
				queue.shift(); // drop oldest; surviving order stays FIFO
				dropped += 1;
				reportDrop();
			}
			queue.push(line);
			void drain();
		},
		pendingCount: () => queue.length,
		droppedCount: () => dropped,
	};
}

// ---------------------------------------------------------------------------
// Startup stdout diagnostics buffer (issue #9 E-OBS-001)
// ---------------------------------------------------------------------------

export interface StartupLineBuffer {
	/** Adds a line if it is not a protocol envelope (PHI never enters). */
	add(line: string): void;
	lines(): string[];
	text(): string;
}

/** Keeps the LAST `max` non-JSON startup stdout lines for timeout reports. */
export function createStartupLineBuffer(max = 20): StartupLineBuffer {
	const lines: string[] = [];
	return {
		add(line: string): void {
			if (line.startsWith("{")) return; // envelopes may carry PHI (issue #12)
			lines.push(line);
			if (lines.length > max) lines.shift();
		},
		lines: () => [...lines],
		text: () => lines.join("\n"),
	};
}

// ---------------------------------------------------------------------------
// Child-process reaping (issue #10 A-startup-021)
// ---------------------------------------------------------------------------

/** Minimal surface of a ChildProcess needed to await its exit. */
export interface ExitEventTarget {
	pid?: number;
	kill(signal?: NodeJS.Signals | number): boolean;
	once(event: "close", listener: (code: number | null) => void): unknown;
	once(event: "error", listener: (err: Error) => void): unknown;
}

/**
 * Resolves once `target` exits (close/error) or `timeoutMs` elapses, whichever
 * comes first. Used after a fire-and-forget kill so callers stop resolving
 * before the OS has reaped the child.
 */
export function waitForExit(
	target: ExitEventTarget,
	timeoutMs: number,
): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (exited: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(exited);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		target.once("close", () => finish(true));
		target.once("error", () => finish(true));
	});
}
