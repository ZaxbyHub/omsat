import type { ProtocolReader } from "./protocol-reader";

// ---------------------------------------------------------------------------
// Worker lifecycle state (issue #36, Workstream J-1)
//
// The single owner of the spawn-scoped worker session: child process, protocol
// reader, ready gate, startup timer, and the in-flight backpressure counter.
// index.ts previously ran all of this on mutable module globals with
// check-then-act guards separated from their assignments by await boundaries —
// the defect class behind audit F-001/F-002/F-003/F-004/F-005. Every rule here
// has one owner and one atomic transition:
//
// - ensureSpawning() is the ONLY spawn path (memoized promise latch): guard
//   and assignment are the same transition, so the probe window can never
//   double-spawn (F-001).
// - finalizeWorker(session, reason) is the ONLY cleanup owner: failAll,
//   settle-ready, clear-timer happen exactly once per session, on every kill
//   path, with the identity check INSIDE (idempotent — never skip-entirely,
//   F-002) and the memo invalidated so the next spawn is fresh.
// - every ready-gate is settle-once with a pre-attached catch, so killed
//   spawns always settle their awaiters (F-003) and never emit unhandled
//   rejections.
// - validateAudioInput admits Uint8Array only — no other ArrayBuffer view
//   reaches Buffer.from (F-004).
// - the startup timer captures its session and no-ops unless that session is
//   still active — a stale timer cannot kill the replacement (F-005).
//
// NO Electron imports: every OS boundary is injected (deps) or supplied by the
// injected spawnRoutine, exactly like worker-lifecycle.ts. This module is
// imported by real vitest suites with fake child processes.
// ---------------------------------------------------------------------------

/** Structural shape of the spawned child this module touches. Kept minimal:
 * this module never registers listeners on the child (the injected
 * spawnRoutine owns its own real/fake child reference for that). */
export interface WorkerChild {
	pid?: number;
	kill(signal?: NodeJS.Signals | number): boolean;
	stdin: { write(chunk: unknown): void } | null;
	/** Exit-event seam for waitForExit (worker-lifecycle.ts). */
	once(event: string, listener: (...args: never[]) => void): unknown;
}

/** Settle-once ready gate: the first settle wins, later settles no-op. */
export interface WorkerSession {
	readonly id: number;
	readonly worker: WorkerChild | null;
	readonly reader: ProtocolReader | null;
	/** Resolves when the worker reports ready; rejects on death/startup error. */
	readonly ready: Promise<void>;
	/**
	 * Absolute armed startup deadline (Date.now()-based) recorded by
	 * armStartupTimer; transcribe races its ready gate against the remaining
	 * budget (issue #36, WORKER_STARTUP_TIMEOUT semantics).
	 */
	armedDeadline?: number;
	/** Settle the gate once: an error rejects, no error resolves. */
	settleReady(error?: Error): void;
	/** Clear this session's startup timer (no-op when already fired/cleared). */
	clearStartupTimer(): void;
}

/** Internal session surface: timer handle + finalize idempotence latch. */
interface InternalSession extends WorkerSession {
	startupTimerInternal: NodeJS.Timeout | null;
	finalized: boolean;
}

/** Result of finalizeWorker: the close handler's restart rule consumes this. */
export interface WorkerFinalizeVerdict {
	/** True when THIS call was the session's first finalize. */
	firstFinalize: boolean;
	/** True when the session was the active one at finalize time. */
	wasActive: boolean;
}

/** Helpers the injected spawnRoutine uses to hand ownership to this module. */
export interface SpawnRoutineContext {
	/**
	 * Create the session for a freshly spawned child and adopt it atomically
	 * (activeSession set before the latch resolves). Call in the routine's
	 * synchronous post-spawn block and register the child's error/close
	 * handlers in that same block — no await between spawn and registration,
	 * so a fast-exit close is never missed.
	 */
	createSession(input: {
		worker: WorkerChild | null;
		reader: ProtocolReader | null;
	}): WorkerSession;
	/**
	 * Arm the per-spawn startup timer on the active session. The callback
	 * fires only while this session is still the active one (per-spawn
	 * identity — a stale timer cannot kill the replacement).
	 */
	armStartupTimer(ms: number, onTimeout: () => void): void;
}

export type SpawnRoutine = (ctx: SpawnRoutineContext) => Promise<void>;

export interface WorkerStateDeps {
	/** The real spawn flow (probe + spawn + wiring); fakes in tests. */
	spawnRoutine: SpawnRoutine;
	/** Backpressure ceiling (base MAX_IN_FLIGHT = 2). */
	maxInFlight?: number;
	/** Liveness probe for the survivor-safe pid-record decision. */
	isProcessAlive(pid: number): boolean;
	/** Removes the pid record (only called when the worker is gone). */
	removePidRecord(pid: number): void;
	warn?(message: string): void;
}

/** Sentinel returned by withInFlightSlot when the backpressure gate is full. */
export interface BusySentinel {
	busy: true;
}

/** Error thrown by the transcribe ready-race when the startup budget expires. */
export class WorkerStartupTimeoutError extends Error {
	constructor() {
		super("WORKER_STARTUP_TIMEOUT");
		this.name = "WorkerStartupTimeoutError";
	}
}

let nextSessionId = 1;

export function createWorkerState(deps: WorkerStateDeps) {
	const maxInFlight = deps.maxInFlight ?? 2;
	let activeSession: WorkerSession | null = null;
	/** The memo holds only the PENDING spawn promise; discarded on ANY
	 * settlement (resolution or rejection), so the next ensureSpawning()
	 * re-runs the routine — base per-call re-probe/recovery parity. */
	let pendingSpawn: Promise<void> | null = null;
	let inFlightCount = 0;

	async function ensureSpawning(): Promise<void> {
		// Clause 1: a live session satisfies every caller.
		if (activeSession) return;
		// Clause 2: share the in-flight spawn; the memo is pending-only.
		if (pendingSpawn) return pendingSpawn;
		const attempt = (async () => {
			try {
				await deps.spawnRoutine({
					createSession({ worker, reader }) {
						const session = makeSession(worker, reader);
						// Atomic adoption: activeSession set here, before the
						// latch resolves (no event-loop turn in between).
						activeSession = session;
						return session;
					},
					armStartupTimer(ms, onTimeout) {
						const session = activeSession as InternalSession | null;
						if (!session) return;
						session.armedDeadline = Date.now() + ms;
						session.startupTimerInternal = setTimeout(() => {
							session.startupTimerInternal = null;
							// Per-spawn identity: a stale timer never fires its
							// body against the replacement (F-005).
							if (activeSession?.id !== session.id) return;
							onTimeout();
						}, ms);
					},
				});
			} catch (err) {
				// Clause 5: a routine failure AFTER the child existed must not
				// leave a zombie session or an orphaned live child. Kill and
				// finalize whatever this attempt adopted (clause 1 guarantees
				// any adopted session belongs to THIS attempt), keep
				// activeSession unset, then reject — the memo clears via the
				// finally below.
				// The `as` defeats clause 1's `null` narrowing: the routine's
				// createSession callback reassigns activeSession, which the
				// control-flow analysis cannot see across the closure.
				const adopted = activeSession as WorkerSession | null;
				if (adopted) {
					try {
						adopted.worker?.kill();
					} catch {
						/* already dead */
					}
					finalizeWorker(adopted, "spawn routine failed");
				}
				throw err;
			}
		})();
		pendingSpawn = attempt;
		try {
			await attempt;
		} finally {
			// Clause 2: the memo is discarded on ANY settlement.
			pendingSpawn = null;
		}
	}

	function makeSession(
		worker: WorkerChild | null,
		reader: ProtocolReader | null,
	): InternalSession {
		let settled = false;
		let resolveReady: () => void = () => {};
		let rejectReady: (err: Error) => void = () => {};
		const ready = new Promise<void>((res, rej) => {
			resolveReady = res;
			rejectReady = rej;
		});
		// Pre-attached no-op catch (base :1169 parity): a rejection with zero
		// parked awaiters is a normal path, never an unhandled rejection.
		ready.catch(() => {});
		const session: InternalSession = {
			id: nextSessionId++,
			worker,
			reader,
			ready,
			armedDeadline: undefined,
			settleReady(error) {
				if (settled) return;
				settled = true;
				// Once the gate settles RESOLVED the startup budget is moot: a
				// stale armedDeadline must never reject a later transcribe
				// against a healthy ready worker (issue #52 review PRR-001).
				// A rejection leaves it armed — the deadline then legitimately
				// expires parked requests while the startup timer owns the kill.
				if (!error) session.armedDeadline = undefined;
				if (error) rejectReady(error);
				else resolveReady();
			},
			clearStartupTimer() {
				if (session.startupTimerInternal) {
					clearTimeout(session.startupTimerInternal);
					session.startupTimerInternal = null;
				}
			},
			startupTimerInternal: null,
			finalized: false,
		};
		return session;
	}

	function finalizeWorker(
		session: WorkerSession,
		reason: string,
	): WorkerFinalizeVerdict {
		const internal = session as InternalSession;
		// Identity check INSIDE, idempotent — never skip-entirely (F-002).
		if (internal.finalized) {
			return { firstFinalize: false, wasActive: false };
		}
		internal.finalized = true;
		const wasActive = activeSession?.id === session.id;
		try {
			// Settle every in-flight request immediately (base :1330 parity).
			session.reader?.failAll(reason);
		} catch {
			/* reader already torn down */
		}
		session.settleReady(new Error(reason));
		session.clearStartupTimer();
		if (wasActive) {
			activeSession = null;
		}
		// Clause 6: a death makes the next ensureSpawning() spawn fresh.
		pendingSpawn = null;
		return { firstFinalize: true, wasActive };
	}

	async function withInFlightSlot<T>(
		fn: () => Promise<T>,
	): Promise<T | BusySentinel> {
		// BUSY precedes spawn/ready waiting (base :1563 ordering).
		if (inFlightCount >= maxInFlight) {
			return { busy: true };
		}
		inFlightCount++;
		try {
			return await fn();
		} finally {
			// Exactly one decrement, on every path — including throws between
			// acquire and request (F-004's leak, closed by construction).
			inFlightCount--;
		}
	}

	function validateAudioInput(v: unknown): v is Uint8Array {
		return v instanceof Uint8Array;
	}

	/**
	 * Survivor-safe pid-record decision (F-009): the record is removed ONLY
	 * when the worker is actually gone; a survivor keeps its record for the
	 * next session's retry (worker-lifecycle.ts keep-for-retry contract).
	 * Invoked only from killWorkerTree — the close path never touches records.
	 */
	function retainOrReleasePidRecord(pid: number): void {
		if (deps.isProcessAlive(pid)) {
			deps.warn?.(
				`[Main] Worker still alive after kill escalation (PID: ${pid}) — keeping pid record for retry`,
			);
			return;
		}
		deps.removePidRecord(pid);
	}

	return {
		ensureSpawning,
		finalizeWorker,
		withInFlightSlot,
		validateAudioInput,
		retainOrReleasePidRecord,
		active(): WorkerSession | null {
			return activeSession;
		},
		activeWorker(): WorkerChild | null {
			return activeSession?.worker ?? null;
		},
		activeReader(): ProtocolReader | null {
			return activeSession?.reader ?? null;
		},
		hasActiveSession(): boolean {
			return activeSession !== null;
		},
		getInFlight(): number {
			return inFlightCount;
		},
	};
}

export type WorkerState = ReturnType<typeof createWorkerState>;

/**
 * Standalone finalize form (the per-instance method is the primary API):
 * `finalizeWorker(state, session, reason)` delegates to the state's finalize
 * owner. Exported so the finalize OWNER symbol is part of the module's public
 * surface, not buried in a factory return (issue #36 check contract).
 */
export function finalizeWorker(
	state: WorkerState,
	session: WorkerSession,
	reason: string,
): WorkerFinalizeVerdict {
	return state.finalizeWorker(session, reason);
}

/**
 * Races the session's ready gate against its remaining armed startup budget
 * (issue #36 Design item 3, WORKER_STARTUP_TIMEOUT semantics). The deadline
 * timer is created PER REQUEST and cleared in the finally when the race
 * settles on either side — no timer handle survives a settled request. A
 * deadline already in the past rejects immediately; the gate itself stays
 * settle-once and untouched by a race loss (co-parked awaiters are unaffected;
 * the armed startup timer still owns the kill). Lives here so the behavioral
 * suite drives the REAL race, not a re-implementation.
 */
export function raceSessionReady(session: WorkerSession): Promise<void> {
	const remaining =
		session.armedDeadline !== undefined
			? session.armedDeadline - Date.now()
			: Number.POSITIVE_INFINITY;
	if (remaining <= 0) {
		return Promise.reject(new WorkerStartupTimeoutError());
	}
	// A settled gate (armedDeadline cleared on ready) has no deadline leg:
	// awaiting the gate directly skips arming a pointless timer per request.
	if (remaining === Number.POSITIVE_INFINITY) {
		return session.ready;
	}
	let deadlineTimer: NodeJS.Timeout | null = null;
	const deadline = new Promise<never>((_, reject) => {
		deadlineTimer = setTimeout(() => {
			deadlineTimer = null;
			reject(new WorkerStartupTimeoutError());
		}, remaining);
	});
	return Promise.race([session.ready, deadline]).finally(() => {
		if (deadlineTimer) {
			clearTimeout(deadlineTimer);
			deadlineTimer = null;
		}
	});
}
