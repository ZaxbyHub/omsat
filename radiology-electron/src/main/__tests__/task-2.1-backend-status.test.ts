/**
 * Task 2.1: Backend Status Readiness Fix — emitter-truth census (rewritten
 * for issue #43).
 *
 * Instead of restating the status handler locally (the old file's copy is
 * deleted), this suite cross-checks two REAL sources of truth against each
 * other, both read from index.ts text at runtime:
 *   - derivedEventStatuses: the literal `status:` values at every
 *     sendBackendStatus call site (collectEmittedChannels-style parsing);
 *   - the response interface's own status union.
 * Plus the cached seed and the worker-passthrough route, pinned by their
 * own tokens.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

/** Literal statuses handed to sendBackendStatus (dynamic values excluded). */
function collectEmittedStatuses(source: string): string[] {
	const statuses: string[] = [];
	for (const match of source.matchAll(/sendBackendStatus\(\s*\{[^}]*?status:\s*"([^"]+)"/g)) {
		statuses.push(match[1]);
	}
	return statuses;
}

/** The status union members extracted from the response interface's own text. */
function extractResponseStatusUnion(source: string): string[] {
	const interfaceBody = source.match(/interface BackendStatusResponse\s*\{[^}]*\}/);
	const statusLine = interfaceBody?.[0].match(/status:\s*([^;]+);/);
	return (statusLine?.[1] ?? "")
		.split("|")
		.map((part) => part.trim().replace(/^["']|["']$/g, ""))
		.filter(Boolean);
}

describe("Task 2.1: Backend Status Readiness Fix", () => {
	describe("Status Semantics", () => {
		it('response vocabulary is exactly "ready" | "loading" | "stopped" (exact-set equality)', () => {
			const union = extractResponseStatusUnion(INDEX_SOURCE);
			expect([...union].sort()).toEqual(["loading", "ready", "stopped"]);
		});

		it("emitter census: main emits exactly error/loading/ready as literal event statuses", () => {
			const derivedEventStatuses = collectEmittedStatuses(INDEX_SOURCE);
			expect(derivedEventStatuses.length).toBeGreaterThan(0);
			expect([...new Set(derivedEventStatuses)].sort()).toEqual(["error", "loading", "ready"]);
		});

		it("every emitted status the union can report is one of the derivation branches", () => {
			const union = extractResponseStatusUnion(INDEX_SOURCE);
			const derivedEventStatuses = collectEmittedStatuses(INDEX_SOURCE);
			// loading (session running, not ready) and ready (readiness signal)
			// are the emitted members the polling response can also report.
			const overlap = derivedEventStatuses.filter((s) => union.includes(s));
			expect([...new Set(overlap)].sort()).toEqual(["loading", "ready"]);
			// "error" is event-only: the polling response never reports it.
			expect(union.includes("error")).toBe(false);
		});

		it('"stopped" is derivation-only: never emitted as a backend-status event', () => {
			expect(collectEmittedStatuses(INDEX_SOURCE)).not.toContain("stopped");
		});

		it('the only "initializing" status is the cached seed, never an emission', () => {
			// Exactly one quoted literal in the whole module: the seed object.
			const initializingLiterals = [...INDEX_SOURCE.matchAll(/"initializing"/g)];
			expect(initializingLiterals.length).toBe(1);
			expect(INDEX_SOURCE).toContain('status: "initializing"');
			expect(collectEmittedStatuses(INDEX_SOURCE)).not.toContain("initializing");
		});

		it("worker-supplied statuses pass through untouched at the backend-status event route", () => {
			// The passthrough forwards whatever string the worker sent; the
			// derivation branch keeps polling responses inside the union above.
			expect(INDEX_SOURCE).toContain("sendBackendStatus({ status, message });");
		});
	});
});
