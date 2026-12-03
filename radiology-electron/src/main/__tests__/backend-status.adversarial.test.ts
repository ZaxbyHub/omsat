/**
 * ADVERSARIAL: backend status derivation truth (Task 2.1 fix surface,
 * rewritten source-anchored for issue #43).
 *
 * The status handler is deliberately module-local in src/main/index.ts, so
 * this suite reads index.ts as text and pins the value-bearing tokens of
 * its contract (ipc-registry.test.ts style): the derivation ternary, the
 * response vocabulary, the schema-drift warning, the stale-flag clearing
 * discipline, and the IPC registration. No local restatement of the
 * handler exists here — when index.ts drifts from this contract (e.g.
 * mutation M20 flipping the ready branch of the derivation), these
 * assertions go red against the real source text.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

/** The status union members extracted from the response interface's own text. */
function extractResponseStatusUnion(source: string): string[] {
	const interfaceBody = source.match(/interface BackendStatusResponse\s*\{[^}]*\}/);
	const statusLine = interfaceBody?.[0].match(/status:\s*([^;]+);/);
	return (statusLine?.[1] ?? "")
		.split("|")
		.map((part) => part.trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
}

describe("ADVERSARIAL: backend status derivation (source-anchored)", () => {
	describe("Attack Vector 1: status derivation truth", () => {
		it('derives "ready" from the true readiness signal, never from session liveness', () => {
			// Mutation M20 flips this branch; this pin is what turns red.
			expect(INDEX_SOURCE).toContain('isReady ? "ready"');
		});

		it('derives "loading" only while a session is actually running, else "stopped"', () => {
			expect(INDEX_SOURCE).toContain('isRunning ? "loading"');
			expect(INDEX_SOURCE).toContain(': "stopped"');
		});

		it("running truth comes from the worker-state session, not a local process handle", () => {
			expect(INDEX_SOURCE).toContain("const isRunning = workerState.hasActiveSession();");
			expect(INDEX_SOURCE).toContain("const isReady = backendReady;");
		});
	});

	describe("Attack Vector 5: status enumeration completeness", () => {
		it("the response status union is exactly ready/loading/stopped (exact-set equality)", () => {
			const union = extractResponseStatusUnion(INDEX_SOURCE);
			expect([...union].sort()).toEqual(["loading", "ready", "stopped"]);
		});

		it("no phantom status vocabulary: a quoted warming literal appears nowhere in index.ts", () => {
			// Scoped to quoted string literals so prose comments cannot trip it.
			expect(/["']warming["']/.test(INDEX_SOURCE)).toBe(false);
		});

		it("schema drift between the response and its zod schema is warned, not silent", () => {
			expect(INDEX_SOURCE).toContain("Backend status response drifted from its schema");
		});
	});

	describe("Attack Vector 3: stale-ready flag scenarios (the real clearing sites)", () => {
		it("backendReady is cleared on all five lifecycle paths: spawn start, worker error, worker close, manual restart, hung-worker recovery", () => {
			// The old suite documented this discipline with expect(true); this
			// counts the real assignment sites at line start (the declaration's
			// `let backendReady = false;` does not match this anchored pattern).
			// Issue #73 added the fifth: hung-worker recovery clears ready
			// before its kill escalation runs.
			const clearingSites = [...INDEX_SOURCE.matchAll(/^[ \t]*backendReady = false;$/gm)];
			expect(clearingSites.length, `expected 5 clearing sites, found ${clearingSites.length}`).toBe(5);
		});
	});

	describe("IPC registration", () => {
		it("the status handler is registered on the omsat:getBackendStatus channel", () => {
			expect(INDEX_SOURCE).toContain('registerIpcHandler("omsat:getBackendStatus"');
		});
	});
});
