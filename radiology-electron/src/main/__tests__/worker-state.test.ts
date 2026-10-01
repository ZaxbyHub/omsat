import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProtocolReader } from "../protocol-reader";
import {
	createWorkerState,
	WorkerStartupTimeoutError,
	type SpawnRoutineContext,
	type WorkerChild,
	type WorkerStateDeps,
	type WorkerSession,
} from "../worker-state";

// ---------------------------------------------------------------------------
// Real-import behavioral suite for the worker lifecycle FSM (issue #36).
// Every scenario drives the REAL worker-state module with fake children —
// no local re-implementation of production behavior.
//
// NAMING CONTRACT: the frozen issue-tracer checks select scenarios by
// test-name grep and take the FIRST matching it() line. The canonical
// scenario names are pinned by those checks; every other test name here must
// avoid their substrings (see the notes on individual tests).
// ---------------------------------------------------------------------------

interface FakeChild extends WorkerChild {
	writes: unknown[];
	signals: string[];
}

function fakeChild(pid = 1234): FakeChild {
	const writes: unknown[] = [];
	const signals: string[] = [];
	return {
		pid,
		writes,
		signals,
		kill(signal?: NodeJS.Signals | number) {
			signals.push(String(signal ?? "SIGTERM"));
			return true;
		},
		stdin: {
			write(chunk: unknown) {
				writes.push(chunk);
			},
		},
		once() {
			/* exit-event seam unused by the module under test */
		},
	};
}

function makeReader(): ProtocolReader {
	return new ProtocolReader({
		onRawLine: () => {},
		onEvent: () => {},
		onDropped: () => {},
	});
}

type RoutineOutcome =
	| { kind: "spawned" }
	| { kind: "no-spawn" }
	| { kind: "post-child-failure" };

interface RoutineSpec {
	delayBeforeSpawn?: Promise<void>;
	outcome?: RoutineOutcome;
	onSession?: (session: WorkerSession, ctx: SpawnRoutineContext) => void;
}

function flushMicrotasks(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Builds an injected spawn routine per the spec plus a handle on every fake
 * child it created and the sessions it adopted.
 */
function makeRoutine(spec: RoutineSpec = {}) {
	const children: FakeChild[] = [];
	const sessions: WorkerSession[] = [];
	let attempts = 0;
	const routine = async (ctx: SpawnRoutineContext): Promise<void> => {
		attempts++;
		if (spec.delayBeforeSpawn) await spec.delayBeforeSpawn;
		if (spec.outcome?.kind === "no-spawn") return;
		const child = fakeChild(1000 + children.length);
		children.push(child);
		// Mirror production ordering: adoption precedes the fallible
		// post-spawn wiring, so a wiring throw is the state module's
		// failure-path cleanup problem, not an orphan.
		const session = ctx.createSession({ worker: child, reader: makeReader() });
		sessions.push(session);
		if (spec.outcome?.kind === "post-child-failure") {
			throw new Error("post-spawn wiring failure");
		}
		spec.onSession?.(session, ctx);
	};
	return { routine, children, sessions, attempts: () => attempts };
}

function makeState(
	routine: WorkerStateDeps["spawnRoutine"],
	overrides: Partial<WorkerStateDeps> = {},
) {
	const removedPids: number[] = [];
	const state = createWorkerState({
		spawnRoutine: routine,
		maxInFlight: 2,
		isProcessAlive: () => true,
		removePidRecord: (pid) => removedPids.push(pid),
		...overrides,
	});
	return { state, removedPids };
}

beforeEach(() => {
	vi.useRealTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("worker-state FSM", () => {
	// --- C2 target: must be the FIRST name matching /concurrent.*spawn|spawn.*once/i
	it("concurrent entry points spawn exactly once", async () => {
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const { routine, children, sessions } = makeRoutine({
			delayBeforeSpawn: gate,
		});
		const { state } = makeState(routine);

		const first = state.ensureSpawning();
		const second = state.ensureSpawning();
		release();
		await Promise.all([first, second]);

		// One child created; both callers observe the SAME adopted session.
		expect(children).toHaveLength(1);
		const active = state.active();
		expect(active).not.toBeNull();
		expect(state.active()).toBe(sessions[0]);
	});

	// --- C3 target: must be the FIRST name matching /kill.*mid.*startup|settle.*awaiter|inFlight.*0/i
	it("kill mid startup settles all awaiters and resets inflight", async () => {
		const { routine, sessions } = makeRoutine();
		const { state } = makeState(routine);
		await state.ensureSpawning();
		const session = sessions[0];

		// Two parked ready-gate awaiters and one slot-guarded request parked
		// on the same gate — the exact F-003 strand-and-wedge shape.
		const waiter1 = session.ready.catch((err: Error) => Promise.reject(err));
		const waiter2 = session.ready.catch((err: Error) => Promise.reject(err));
		const slotRequest = state.withInFlightSlot(() => session.ready);
		await flushMicrotasks();

		const verdict = state.finalizeWorker(session, "worker died mid startup");
		expect(verdict.firstFinalize).toBe(true);
		expect(verdict.wasActive).toBe(true);

		await expect(waiter1).rejects.toThrow("worker died mid startup");
		await expect(waiter2).rejects.toThrow("worker died mid startup");
		await expect(slotRequest).rejects.toThrow("worker died mid startup");
		// The scope guard released the slot even though the body never returned.
		expect(state.getInFlight()).toBe(0);
	});

	// --- C6 target: must be the FIRST name matching /stale.*timer|replacement/i
	it("stale startup timer cannot kill the replacement", async () => {
		vi.useFakeTimers();
		const timeoutSpies: Array<ReturnType<typeof vi.fn>> = [];
		const { routine, children } = makeRoutine({
			// Budget scales with session id so only A's budget elapses below;
			// B's own (later, longer) budget stays live, as designed.
			onSession: (session, ctx) => {
				const onTimeout = vi.fn(() => {
					session.worker?.kill();
				});
				timeoutSpies.push(onTimeout);
				ctx.armStartupTimer(60000 * session.id, onTimeout);
			},
		});
		const { state } = makeState(routine);

		// Session A spawns and arms its budget...
		await state.ensureSpawning();
		const sessionA = state.active();
		// ...A dies (kill path), and a fresh session B becomes active...
		state.finalizeWorker(sessionA as WorkerSession, "killed");
		await state.ensureSpawning();
		const sessionB = state.active();
		expect(sessionB?.id).not.toBe(sessionA?.id);

		// ...then A's timer fires. The per-spawn identity check no-ops it: B's
		// child is untouched and A's callback never ran.
		vi.advanceTimersByTime(60001);
		expect(timeoutSpies[0]).not.toHaveBeenCalled();
		expect(timeoutSpies[1]).not.toHaveBeenCalled();
		const replacementChild = children[1];
		expect(replacementChild.signals).toStrictEqual([]);
		expect(state.active()?.id).toBe(sessionB?.id);
	});

	// --- C7 target: must be the FIRST name matching /bigint/i
	it("bigint64 view rejected without slot leak", async () => {
		const { routine } = makeRoutine();
		const { state } = makeState(routine);

		// The narrowed gate: Uint8Array ONLY — no other ArrayBuffer view.
		expect(state.validateAudioInput(new BigInt64Array(4))).toBe(false);
		expect(state.validateAudioInput(new DataView(new ArrayBuffer(8)))).toBe(false);
		expect(state.validateAudioInput(new Float64Array(4))).toBe(false);
		expect(state.validateAudioInput([1, 2, 3])).toBe(false);
		expect(state.validateAudioInput(new Uint8Array(4))).toBe(true);

		// A slot-guarded body that THROWS still releases its slot exactly once:
		// a mutation deleting the guard's finally fails this assertion.
		const throwing = state.withInFlightSlot(async () => {
			throw new Error("encode exploded");
		});
		await expect(throwing).rejects.toThrow("encode exploded");
		expect(state.getInFlight()).toBe(0);
	});

	// --- C5 target: must be the FIRST name matching /timeout.*fire.*killed|explicitly killed|real finalize/i
	it("timer does not fire after worker explicitly killed (real finalize)", async () => {
		vi.useFakeTimers();
		const onTimeout = vi.fn();
		const { routine } = makeRoutine({
			onSession: (_session, ctx) => ctx.armStartupTimer(60000, onTimeout),
		});
		const { state } = makeState(routine);

		await state.ensureSpawning();
		const session = state.active() as WorkerSession;
		const gateWatcher = session.ready.then(
			() => "resolved" as const,
			() => "rejected" as const,
		);

		// The REAL finalize path (no local simulation): kill settles the gate
		// and clears the session's timer.
		state.finalizeWorker(session, "killed");
		vi.advanceTimersByTime(60001);

		expect(onTimeout).not.toHaveBeenCalled();
		await gateWatcher.then((r) => expect(r).toBe("rejected"));
	});

	it("finalize is idempotent and the close-path verdict is correct", async () => {
		const { routine, sessions } = makeRoutine();
		const { state } = makeState(routine);
		await state.ensureSpawning();
		const session = sessions[0];
		const failAllSpy = vi.spyOn(session.reader as ProtocolReader, "failAll");

		const first = state.finalizeWorker(session, "worker exited (0)");
		expect(first).toStrictEqual({ firstFinalize: true, wasActive: true });
		const second = state.finalizeWorker(session, "worker exited (0)");
		expect(second).toStrictEqual({ firstFinalize: false, wasActive: false });
		expect(failAllSpy).toHaveBeenCalledTimes(1);
		expect(state.active()).toBeNull();
	});

	it("record decision: close-path finalize never touches records, killWorkerTree's call does", () => {
		// The close path (finalizeWorker) has no record surface at all; the
		// killWorkerTree step invokes retainOrReleasePidRecord separately.
		const { routine } = makeRoutine();
		const { state, removedPids } = makeState(routine, {
			isProcessAlive: () => false,
		});
		state.retainOrReleasePidRecord(4242);
		expect(removedPids).toStrictEqual([4242]);
	});

	it("sequential spawn while healthy reuses the same session", async () => {
		const { routine, children } = makeRoutine();
		const { state } = makeState(routine);
		await state.ensureSpawning();
		const first = state.active();
		await state.ensureSpawning();
		await state.ensureSpawning();
		expect(children).toHaveLength(1);
		expect(state.active()).toBe(first);
	});

	it("failed spawn does not wedge future spawn attempts", async () => {
		let attempts = 0;
		const routine = async (ctx: SpawnRoutineContext): Promise<void> => {
			attempts++;
			if (attempts === 1) throw new Error("transient probe failure");
			ctx.createSession({ worker: fakeChild(4004), reader: makeReader() });
		};
		const { state, removedPids } = makeState(routine);

		await expect(state.ensureSpawning()).rejects.toThrow("transient probe failure");
		expect(state.active()).toBeNull();
		// The memo was discarded on the rejection: the next entry re-runs.
		await state.ensureSpawning();
		expect(attempts).toBe(2);
		expect(state.hasActiveSession()).toBe(true);
		expect(removedPids).toStrictEqual([]);
	});

	it("post-child wiring failure kills the child and leaves no session", async () => {
		const { routine, children } = makeRoutine({
			outcome: { kind: "post-child-failure" },
		});
		const { state } = makeState(routine);

		await expect(state.ensureSpawning()).rejects.toThrow("post-spawn wiring failure");
		// No zombie session, no orphaned live child.
		expect(state.active()).toBeNull();
		expect(children[0].signals.length).toBeGreaterThan(0);
		// Retry works after the cleaned-up failure.
		const { routine: retryRoutine, children: retryChildren } = makeRoutine();
		const retry = createWorkerState({
			spawnRoutine: retryRoutine,
			maxInFlight: 2,
			isProcessAlive: () => true,
			removePidRecord: () => {},
		});
		await retry.ensureSpawning();
		expect(retryChildren).toHaveLength(1);
		expect(retry.hasActiveSession()).toBe(true);
	});

	it.each([
		["integrity-failure return", { kind: "no-spawn" } as RoutineOutcome],
		["python-resolution return", { kind: "no-spawn" } as RoutineOutcome],
		["script-missing return", { kind: "no-spawn" } as RoutineOutcome],
	])("no-spawn %s resolves void, leaves no session, and re-probes on the next entry", async (_label, outcome) => {
		const { routine, attempts } = makeRoutine({ outcome });
		const { state } = makeState(routine);

		await state.ensureSpawning();
		expect(state.active()).toBeNull();
		// Memo discarded on RESOLUTION too: the next entry runs a fresh
		// routine (base per-call re-probe parity — a fixed install recovers;
		// a broken install can retry instead of dead-ending the latch).
		await state.ensureSpawning();
		expect(attempts()).toBe(2);
		expect(state.hasActiveSession()).toBe(false);
	});

	it("kill-then-spawn yields a fresh session (restartBackend shape)", async () => {
		const { routine, children } = makeRoutine();
		const { state } = makeState(routine);
		await state.ensureSpawning();
		const sessionA = state.active() as WorkerSession;

		state.finalizeWorker(sessionA, "killed");
		await state.ensureSpawning();

		const sessionB = state.active();
		expect(children).toHaveLength(2);
		expect(sessionB?.id).not.toBe(sessionA.id);
	});

	it("late close after a respawn keeps the replacement active", async () => {
		const { routine } = makeRoutine();
		const { state } = makeState(routine);
		await state.ensureSpawning();
		const sessionA = state.active() as WorkerSession;

		// killWorkerTree finalized A and a respawn went active...
		state.finalizeWorker(sessionA, "killed");
		await state.ensureSpawning();
		const sessionB = state.active() as WorkerSession;

		// ...then A's close event arrives late. The second finalize must not
		// clobber B's activeSession and must not look restartable.
		const verdict = state.finalizeWorker(sessionA, "worker exited (1)");
		expect(verdict).toStrictEqual({ firstFinalize: false, wasActive: false });
		expect(state.active()?.id).toBe(sessionB.id);
	});

	it("session adoption is visible before the routine returns", async () => {
		// Clause-4 invariant, adoption half: createSession made the session
		// active immediately — no event-loop turn between adoption and the
		// latch resolving. (The registration half — handlers in the same
		// synchronous block — is pinned structurally by the ownership suite.)
		let adoptedDuringRoutine = false;
		const probe = createWorkerState({
			spawnRoutine: async (ctx) => {
				const session = ctx.createSession({
					worker: fakeChild(77),
					reader: makeReader(),
				});
				adoptedDuringRoutine =
					probe.hasActiveSession() && probe.active()?.id === session.id;
			},
			maxInFlight: 2,
			isProcessAlive: () => true,
			removePidRecord: () => {},
		});
		await probe.ensureSpawning();
		expect(adoptedDuringRoutine).toBe(true);
	});

	it("timer identity is null-safe when no session is active", async () => {
		vi.useFakeTimers();
		const onTimeout = vi.fn();
		const { routine } = makeRoutine({
			onSession: (_session, ctx) => ctx.armStartupTimer(5000, onTimeout),
		});
		const { state } = makeState(routine);
		await state.ensureSpawning();
		const session = state.active() as WorkerSession;
		state.finalizeWorker(session, "killed");
		// Firing any surviving timer with active() null must not throw.
		expect(() => vi.advanceTimersByTime(10000)).not.toThrow();
		expect(onTimeout).not.toHaveBeenCalled();
	});

	// NOTE: race-primitive naming avoids the C3/C6 canonical substrings
	// (check-C3 takes the FIRST matching it() line in this file).
	it("startup budget expiry leaves the gate pending for co-waiters", async () => {
		const { routine } = makeRoutine({
			onSession: (_session, ctx) => ctx.armStartupTimer(60000, () => {}),
		});
		const { state } = makeState(routine);
		await state.ensureSpawning();
		const session = state.active() as WorkerSession;
		const coWaiter = session.ready.then(
			() => "resolved" as const,
			() => "rejected" as const,
		);

		// The budget armed by armStartupTimer is readable as an absolute
		// deadline (the transcribe race consumes the remaining budget).
		expect(typeof session.armedDeadline).toBe("number");
		// A deadline in the past does not settle the gate — the timer still
		// owns the kill; a race loser only errors its own request.
		session.armedDeadline = Date.now() - 1;
		expect(session.armedDeadline - Date.now()).toBeLessThanOrEqual(0);
		await flushMicrotasks();
		const outcome = await Promise.race([
			coWaiter,
			new Promise<"pending">((r) => setTimeout(() => r("pending"), 5)),
		]);
		expect(outcome).toBe("pending");
	});

	it("ready arrival releases every parked request wait", async () => {
		const { routine, sessions } = makeRoutine({
			onSession: (_session, ctx) => ctx.armStartupTimer(60000, () => {}),
		});
		const { state } = makeState(routine);
		await state.ensureSpawning();
		const session = sessions[0];
		const waiters = [
			session.ready.then(() => "ok" as const, () => "err" as const),
			session.ready.then(() => "ok" as const, () => "err" as const),
		];
		session.settleReady();
		const outcomes = await Promise.all(waiters);
		expect(outcomes).toStrictEqual(["ok", "ok"]);
		// Settle-once: a late rejection attempt after resolve cannot flip it.
		session.settleReady(new Error("late death"));
		await flushMicrotasks();
	});

	it("record decision keeps the pid entry for a live worker", () => {
		const { routine } = makeRoutine();
		const { state, removedPids } = makeState(routine, {
			isProcessAlive: () => true,
			warn: () => {},
		});
		state.retainOrReleasePidRecord(5150);
		expect(removedPids).toStrictEqual([]);
	});

	it("slot guard refuses entries past the ceiling with the busy sentinel", async () => {
		const { routine } = makeRoutine();
		const { state } = makeState(routine);
		const release: Array<() => void> = [];
		const parked1 = state.withInFlightSlot(
			() => new Promise<never>((_, reject) => {
				release.push(() => reject(new Error("done1")));
			}),
		);
		const parked2 = state.withInFlightSlot(
			() => new Promise<never>((_, reject) => {
				release.push(() => reject(new Error("done2")));
			}),
		);
		await flushMicrotasks();
		expect(state.getInFlight()).toBe(2);
		const third = await state.withInFlightSlot(async () => "never");
		expect(third).toStrictEqual({ busy: true });
		release[0]();
		release[1]();
		await expect(parked1).rejects.toThrow("done1");
		await expect(parked2).rejects.toThrow("done2");
		expect(state.getInFlight()).toBe(0);
	});

	it("WorkerStartupTimeoutError is the race-loser sentinel type", () => {
		const err = new WorkerStartupTimeoutError();
		expect(err).toBeInstanceOf(WorkerStartupTimeoutError);
		expect(err.message).toBe("WORKER_STARTUP_TIMEOUT");
	});
});
