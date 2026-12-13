/**
 * ADVERSARIAL: backend readiness truth (Task 2.1 fix surface, source-anchored
 * for issue #43; the dead getBackendStatus handler and its derivation pins
 * were removed in issue #74).
 *
 * This suite reads src/main/index.ts as text and pins the stale-flag
 * clearing discipline and the readiness IPC registration.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

describe("ADVERSARIAL: backend readiness (source-anchored)", () => {
	describe("Attack Vector 5: status vocabulary", () => {
		it("no phantom status vocabulary: a quoted warming literal appears nowhere in index.ts", () => {
			// Scoped to quoted string literals so prose comments cannot trip it.
			expect(/["']warming["']/.test(INDEX_SOURCE)).toBe(false);
		});
	});

	describe("Attack Vector 3: stale-ready flag scenarios (the real clearing sites)", () => {
		it("backendReady clears at the status and worker lifecycle boundaries", () => {
			// The old suite documented this discipline with expect(true); this
			// counts the real assignment sites at line start (the declaration's
			// `let backendReady = false;` does not match this anchored pattern).
			// The shared non-ready status path clears readiness for both worker
			// status errors and manual restart. The original direct guards still
			// clear it on spawn, worker error/close, and hung-worker recovery.
			const clearingSites = [...INDEX_SOURCE.matchAll(/^[ \t]*backendReady = false;$/gm)];
			expect(clearingSites.length, `expected 5 clearing sites, found ${clearingSites.length}`).toBe(5);
			const statusStart = INDEX_SOURCE.indexOf("function sendBackendStatus(");
			const statusEnd = INDEX_SOURCE.indexOf("\n}", statusStart);
			const statusBody = INDEX_SOURCE.slice(statusStart, statusEnd);
			expect(statusBody).toMatch(/payload\.status !== "ready"[\s\S]*backendReady = false;/);
			const restartStart = INDEX_SOURCE.indexOf("const handleRestartBackendWithErrorBoundary");
			const restartEnd = INDEX_SOURCE.indexOf("await killWorkerTree()", restartStart);
			const beforeKill = INDEX_SOURCE.slice(restartStart, restartEnd);
			expect(beforeKill).toContain('sendBackendStatus({ status: "loading"');
			expect(beforeKill).toContain("workerStageSnapshot.clear()");
		});
	});

	describe("IPC registration", () => {
		it("readiness is served by getBackendInfo; the removed getBackendStatus channel is gone (issue #74)", () => {
			expect(INDEX_SOURCE).toContain('registerIpcHandler("omsat:getBackendInfo"');
			expect(INDEX_SOURCE).not.toContain("getBackendStatus");
		});
	});
});
