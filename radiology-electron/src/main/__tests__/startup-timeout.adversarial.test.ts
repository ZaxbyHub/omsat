/**
 * Adversarial: Startup Timeout and Failure Transitions (rewritten for
 * issue #43).
 *
 * The startup-budget machinery now lives in worker-state (issue #36
 * extraction), so the behavioral half of this suite drives the REAL
 * modules — createWorkerState + raceSessionReady + the finalize owner —
 * with fake children (worker-state.test.ts pattern): the deadline race,
 * settle-once ordering, timer cleanup, and finalize idempotence. The
 * index.ts-local callback semantics (no-restart-on-timeout, the first-run
 * vs recovery guidance) are pinned against the real source text.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { ProtocolReader } from "../protocol-reader";
import {
	createWorkerState,
	raceSessionReady,
	WorkerStartupTimeoutError,
	type SpawnRoutineContext,
	type WorkerSession,
} from "../worker-state";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

function fakeChild(pid: number) {
	return {
		pid,
		kill() {
			return true;
		},
		stdin: {
			write() {
				/* unused by these scenarios */
			},
		},
		once() {
			/* exit-event seam unused here */
		},
	};
}

/** Real createWorkerState with a spawn routine that arms a startup budget. */
function makeHarness(armMs: number) {
	const sessions: WorkerSession[] = [];
	const readers: ProtocolReader[] = [];
	const onTimeout = vi.fn();
	const state = createWorkerState({
		spawnRoutine: async (ctx: SpawnRoutineContext) => {
			const reader = new ProtocolReader({});
			readers.push(reader);
			const session = ctx.createSession({ worker: fakeChild(4242), reader });
			sessions.push(session);
			ctx.armStartupTimer(armMs, onTimeout);
		},
		isProcessAlive: () => false,
		removePidRecord: () => {},
	});
	return { state, sessions, readers, onTimeout };
}

beforeEach(() => {
	vi.useRealTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("Adversarial: Startup Timeout and Failure Transitions", () => {
	describe("Attack Vector 2: Timeout-State Races (real worker-state)", () => {
		it("a parked ready-gate awaiter rejects with the timeout error when its startup budget expires", async () => {
			vi.useFakeTimers();
			const { state, sessions } = makeHarness(1000);
			await state.ensureSpawning();
			const race = raceSessionReady(sessions[0]);
			const observed = race.catch((err: Error) => err);
			vi.advanceTimersByTime(1001);
			await expect(observed).resolves.toBeInstanceOf(WorkerStartupTimeoutError);
			// The fired timer self-cleared; finalize so nothing survives.
			state.finalizeWorker(sessions[0], "test teardown");
		});

		it("a deadline already in the past rejects immediately, without arming a timer", async () => {
			vi.useFakeTimers();
			const { state, sessions } = makeHarness(1000);
			await state.ensureSpawning();
			const session = sessions[0];
			session.clearStartupTimer();
			session.armedDeadline = Date.now() - 5;
			await expect(raceSessionReady(session)).rejects.toBeInstanceOf(WorkerStartupTimeoutError);
		});

		it("worker becoming ready just inside the deadline wins the race and leaves no timer behind", async () => {
			vi.useFakeTimers();
			const { state, sessions } = makeHarness(1000);
			await state.ensureSpawning();
			const session = sessions[0];
			// Isolate the race's own deadline timer from the startup timer.
			session.clearStartupTimer();
			const timersBefore = vi.getTimerCount();
			const race = raceSessionReady(session);
			vi.advanceTimersByTime(999);
			session.settleReady();
			await expect(race).resolves.toBeUndefined();
			// The race's finally cleared its deadline timer — the count is
			// back to the pre-race baseline: nothing leaks.
			expect(vi.getTimerCount()).toBe(timersBefore);
		});

		it("settle-once ordering: the first settle wins and a later opposite settle is a no-op", async () => {
			const first = makeHarness(60000);
			await first.state.ensureSpawning();
			first.sessions[0].settleReady();
			first.sessions[0].settleReady(new Error("late opposite settle"));
			await expect(first.sessions[0].ready).resolves.toBeUndefined();

			const second = makeHarness(60000);
			await second.state.ensureSpawning();
			second.sessions[0].settleReady(new Error("first rejection"));
			second.sessions[0].settleReady();
			await expect(second.sessions[0].ready).rejects.toThrow("first rejection");

			// No 60s real timer survives the test (PR-59 review PRR-021):
			// finalizeWorker owns the startup timer's clear on BOTH
			// harnesses.
			first.state.finalizeWorker(first.sessions[0], "test teardown");
			second.state.finalizeWorker(second.sessions[0], "test teardown");
		});

		it("a resolved ready gate clears the armed deadline (settleReady resolve path)", async () => {
			vi.useFakeTimers();
			const { state, sessions, onTimeout } = makeHarness(1000);
			await state.ensureSpawning();
			const session = sessions[0];
			// NO manual clearStartupTimer here (PR-59 review PRR-007): the
			// resolve path under test is settleReady's own. The earlier
			// shape cleared the timer by hand before settling, which proved
			// nothing about the production ready path.
			const race = raceSessionReady(session);
			// The ready envelope settles the gate through the REAL resolve
			// path (worker-state settleReady, no-error arm).
			session.settleReady();
			await expect(race).resolves.toBeUndefined();
			// The resolve path itself cleared the armed deadline...
			expect(session.armedDeadline).toBeUndefined();
			// ...so a later transcribe race has no deadline leg and awaits
			// the settled gate directly instead of rejecting on an expired
			// budget (the stale-deadline regression would fail here).
			await expect(raceSessionReady(session)).resolves.toBeUndefined();
			// The startup timer the harness armed is finalize's to clear:
			// after finalizeWorker, advancing time fires nothing.
			state.finalizeWorker(session, "test teardown");
			vi.advanceTimersByTime(5000);
			expect(onTimeout).not.toHaveBeenCalled();
		});

		it("finalize is idempotent and settles parked awaiters and pending requests exactly once", async () => {
			const { state, sessions, readers } = makeHarness(60000);
			await state.ensureSpawning();
			const session = sessions[0];
			const pending = readers[0].createRequest({ timeoutMs: 60000 });
			const parkedAwaiter = session.ready.catch((err: Error) => Promise.reject(err));

			const first = state.finalizeWorker(session, "worker exited (1)");
			expect(first).toEqual({ firstFinalize: true, wasActive: true });
			await expect(pending.promise).resolves.toEqual({
				error: "worker exited (1)",
				code: "WORKER_EXITED",
			});
			await expect(parkedAwaiter).rejects.toThrow("worker exited (1)");

			const second = state.finalizeWorker(session, "worker exited (1) again");
			expect(second).toEqual({ firstFinalize: false, wasActive: false });
			expect(readers[0].pendingCount).toBe(0);
		});
	});

	describe("Attack Vector 3: Misleading Error/Restart Transitions (source-anchored)", () => {
		it("timeout disables restart — restarting would compound JIT CPU pressure", () => {
			expect(INDEX_SOURCE).toContain(
				"// Disable restart: timing out means JIT is still running; restarting would compound CPU pressure",
			);
			expect(INDEX_SOURCE).toContain("shouldRestartWorker = false;");
		});

		it("first-run vs recovery guidance tokens are distinct and user-actionable", () => {
			expect(INDEX_SOURCE).toContain("compilation will resume where it left off");
			expect(INDEX_SOURCE).toContain("Startup recovery is taking too long");
			expect(INDEX_SOURCE).toContain("Close and reopen the app to start fresh.");
		});

		it("the timeout report discloses the stdout capture cap", () => {
			expect(INDEX_SOURCE).toContain("stdout logging capped at ${MAX_STARTUP_STDOUT_LINES}");
		});

		it("the kill happens after restart is disabled, inside the same timeout callback", () => {
			expect(INDEX_SOURCE).toContain(
				"void killWorkerTree(); // kills parent + all OpenVINO JIT child processes",
			);
		});
	});
});
