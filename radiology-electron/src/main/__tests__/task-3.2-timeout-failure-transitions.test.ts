/**
 * Task 3.2: Startup Timeout and Failure Transition Refinement (rewritten
 * for issue #43).
 *
 * Two honest strategies replace the old in-body constant/ternary retypings:
 *   - EXTRACT-AND-COMPARE: the timeout and restart-cap constants are
 *     regex-extracted from index.ts source at runtime into prefixed
 *     bindings and compared against their expected values (never
 *     self-asserted local copies);
 *   - REAL IMPORTS: the restart backoff and the in-flight backpressure
 *     default are driven behaviorally through the production modules
 *     (worker-lifecycle, worker-state), and the wiring site of the
 *     in-flight cap is pinned delimiter-bearing in index.ts source — the
 *     pin that kills the maxInFlight mutant (M13), which the behavioral
 *     default alone cannot catch because it tests worker-state's own
 *     default, not index.ts's wiring argument.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
	computeRestartDelayMs,
	RESTART_BASE_DELAY_MS,
	RESTART_MAX_DELAY_MS,
} from "../worker-lifecycle";
import { createWorkerState } from "../worker-state";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

// Prefixed, extracted — never the audited production constant names.
const extractedFirstRunTimeoutMs = Number(
	INDEX_SOURCE.match(/const FIRST_RUN_STARTUP_TIMEOUT_MS = (\d+);/)?.[1] ?? Number.NaN,
);
const extractedSubsequentTimeoutMs = Number(
	INDEX_SOURCE.match(/const SUBSEQUENT_STARTUP_TIMEOUT_MS = (\d+);/)?.[1] ?? Number.NaN,
);
const extractedMaxRestartAttempts = Number(
	INDEX_SOURCE.match(/const MAX_RESTART_ATTEMPTS = (\d+);/)?.[1] ?? Number.NaN,
);

describe("Task 3.2: Startup Timeout and Failure Transition Refinement", () => {
	describe("Timeout Value Constants (extracted from source, compared)", () => {
		it("first-run budget is 2100000ms (35 minutes)", () => {
			expect(extractedFirstRunTimeoutMs).toBe(2100000);
		});

		it("recovery/subsequent-run budget is 180000ms (3 minutes)", () => {
			expect(extractedSubsequentTimeoutMs).toBe(180000);
		});

		it("both budgets extracted cleanly and the first-run budget is the longer one", () => {
			expect(Number.isFinite(extractedFirstRunTimeoutMs)).toBe(true);
			expect(Number.isFinite(extractedSubsequentTimeoutMs)).toBe(true);
			expect(extractedFirstRunTimeoutMs).toBeGreaterThan(extractedSubsequentTimeoutMs);
		});
	});

	describe("Timeout Context Distinguishing", () => {
		it("the per-spawn selection ternary reads the fresh classification into the two budgets", () => {
			expect(INDEX_SOURCE).toContain("? FIRST_RUN_STARTUP_TIMEOUT_MS");
			expect(INDEX_SOURCE).toContain(": SUBSEQUENT_STARTUP_TIMEOUT_MS;");
		});

		it("timeout context distinguishes first-run setup from recovery", () => {
			expect(INDEX_SOURCE).toContain("first-run AI engine setup exceeded limit");
			expect(INDEX_SOURCE).toContain("recovery from incomplete startup state exceeded limit");
		});

		it("the guidance message is selected by the same classification", () => {
			expect(INDEX_SOURCE).toContain("const timeoutMessage = isFirstRunStartup");
			expect(INDEX_SOURCE).toContain("compilation will resume where it left off");
			expect(INDEX_SOURCE).toContain("Startup recovery is taking too long");
		});
	});

	describe("Restart Attempt Progress Messages", () => {
		it("restart progress names the attempt and the cap", () => {
			expect(INDEX_SOURCE).toContain(
				"Recovering from startup issue (${restartAttempts}/${MAX_RESTART_ATTEMPTS})",
			);
		});

		it("restart delay grows exponentially from a 1s base with a 16s cap (real computeRestartDelayMs)", () => {
			expect(RESTART_BASE_DELAY_MS).toBe(1000);
			expect(RESTART_MAX_DELAY_MS).toBe(16000);
			// rng 0.5 is the jitter midpoint: exact exponential, attempt by attempt.
			const midpoint = computeRestartDelayMs(4, () => 0.5);
			expect(midpoint).toBe(16000);
			for (const [attempt, expected] of [
				[0, 1000],
				[1, 2000],
				[2, 4000],
				[3, 8000],
			] as const) {
				expect(computeRestartDelayMs(attempt, () => 0.5)).toBe(expected);
			}
		});

		it("jitter stays within ±25% of the exponential delay; only the upper edge clamps at the cap (real injectable rng)", () => {
			for (const rng of [0, 0.25, 0.5, 0.75, 1]) {
				const delay = computeRestartDelayMs(1, () => rng);
				expect(delay).toBeGreaterThanOrEqual(1500);
				expect(delay).toBeLessThanOrEqual(2500);
			}
			// Deep attempts clamp the upper jitter edge only: the midpoint and
			// the +25% draw land at the 16s cap, the -25% draw passes through.
			expect(computeRestartDelayMs(20, () => 0.5)).toBe(16000);
			expect(computeRestartDelayMs(20, () => 1)).toBe(16000);
			expect(computeRestartDelayMs(20, () => 0)).toBe(12000);
		});
	});

	describe("Final Failure Transition", () => {
		it("the restart cap extracted from source is 5 attempts", () => {
			expect(extractedMaxRestartAttempts).toBe(5);
		});

		it("the exhaustion branch gates on the attempt cap", () => {
			expect(INDEX_SOURCE).toContain("} else if (restartAttempts >= MAX_RESTART_ATTEMPTS) {");
		});

		it("exhaustion stops restarting and tells the user to reopen", () => {
			expect(INDEX_SOURCE).toContain("Max restart attempts reached. Worker will not restart.");
			expect(INDEX_SOURCE).toContain(
				"Multiple recovery attempts failed. Close and reopen the app to retry initialization.",
			);
		});
	});

	describe("Startup Error Handling", () => {
		it("python-resolution failures surface the typed startup error to the renderer", () => {
			expect(INDEX_SOURCE).toContain("Initialization failed: ${error.code}");
		});

		it("persistent startup errors disable auto-restart (integrity, resolution, timeout, non-retryable worker error)", () => {
			// Issue #73 added the fourth site: a worker backend-status error
			// marked non-retryable (IMPORT_FAILED) stops restarts; its
			// behaviour is pinned in engine-supervision.test.ts.
			const noRetrySites = [...INDEX_SOURCE.matchAll(/^[ \t]*shouldRestartWorker = false;$/gm)];
			expect(noRetrySites.length, `expected 4 no-retry sites, found ${noRetrySites.length}`).toBe(4);
		});
	});

	describe("Status Code Consistency", () => {
		it("the timeout emission carries the guidance message under an error status", () => {
			expect(INDEX_SOURCE).toContain("message: timeoutMessage,");
		});
	});

	describe("In-flight backpressure (wiring pin + behavioral default)", () => {
		it("index.ts wires the in-flight cap as 2 (delimiter-bearing source pin)", () => {
			// The trailing comma keeps a 2x mutation (e.g. 25) from matching.
			expect(INDEX_SOURCE).toContain("maxInFlight: 2,");
		});

		it("createWorkerState default cap: a third concurrent request resolves with the busy sentinel", async () => {
			const state = createWorkerState({
				spawnRoutine: () => Promise.resolve(),
				isProcessAlive: () => false,
				removePidRecord: () => {},
			});
			const parked = new Promise<never>(() => {});
			const first = state.withInFlightSlot(() => parked);
			const second = state.withInFlightSlot(() => parked);
			const third = state.withInFlightSlot(() => parked);
			// The gate is full: RESOLVES with the sentinel — not a rejection.
			await expect(third).resolves.toEqual({ busy: true });
			expect(state.getInFlight()).toBe(2);
			// first/second stay parked on the never-settling body; they hold
			// their slots for the remainder of this test worker's lifetime.
			void first;
			void second;
		});
	});
});
