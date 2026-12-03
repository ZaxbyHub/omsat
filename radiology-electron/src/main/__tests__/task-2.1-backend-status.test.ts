/**
 * Task 2.1: Backend Status Readiness Fix — emitter-truth census (rewritten
 * for issue #43; the getBackendStatus response-union pins were removed with
 * that dead handler in issue #74).
 *
 * Reads index.ts text at runtime and pins the literal `status:` values at
 * every sendBackendStatus call site, the cached seed, and the
 * worker-passthrough route.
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

describe("Task 2.1: Backend Status Readiness Fix", () => {
	describe("Status Semantics", () => {
		it("emitter census: main emits exactly error/loading/ready as literal event statuses", () => {
			const derivedEventStatuses = collectEmittedStatuses(INDEX_SOURCE);
			expect(derivedEventStatuses.length).toBeGreaterThan(0);
			expect([...new Set(derivedEventStatuses)].sort()).toEqual(["error", "loading", "ready"]);
		});

		it('"stopped" is never emitted as a backend-status event', () => {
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
			// The passthrough forwards whatever string the worker sent.
						expect(INDEX_SOURCE).toContain("sendBackendStatus({ status, message });");
		});
	});
});
