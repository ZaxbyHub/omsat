/**
 * Worker Startup Readiness — adversarial (rewritten for issue #43).
 *
 * The stdout line-handling envelope/lifecycle replicas are deleted; these
 * scenarios now drive the REAL protocol reader (../protocol-reader) and
 * the REAL startup capture ring (createStartupLineBuffer from
 * ../worker-lifecycle), plus single-line source probes of index.ts's
 * ready-envelope dispatch block.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { MAX_LINE_BYTES, ProtocolReader, type ReaderHandlers } from "../protocol-reader";
import { createStartupLineBuffer } from "../worker-lifecycle";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

function makeReader(handlers: Partial<ReaderHandlers> = {}): ProtocolReader {
	return new ProtocolReader(handlers);
}

describe("Worker Startup Readiness - Adversarial Tests", () => {
	describe("Partial stdout lines: real protocol reader", () => {
		it("should handle JSON split across multiple data chunks", () => {
			const events: Array<Record<string, unknown>> = [];
			const reader = makeReader({ onEvent: (payload) => events.push(payload) });
			reader.feed('{"id":"a","ty');
			expect(events).toHaveLength(0);
			reader.feed('pe":"event","payload":{"kind":"ready"},"v":1}\n');
			expect(events).toEqual([{ kind: "ready" }]);
		});

		it("should handle zero-byte data chunks", () => {
			const events: Array<Record<string, unknown>> = [];
			const drops: string[] = [];
			const reader = makeReader({
				onEvent: (payload) => events.push(payload),
				onDropped: (reason) => drops.push(reason),
			});
			reader.feed(Buffer.alloc(0));
			reader.feed("");
			expect(events).toHaveLength(0);
			expect(drops).toHaveLength(0);
		});

		it("should ignore invalid JSON without crashing", () => {
			const drops: string[] = [];
			const reader = makeReader({ onDropped: (reason) => drops.push(reason) });
			reader.feed("not json at all\n");
			expect(drops).toEqual(["not-json"]);
		});

		it("should drop envelope-shaped lines with the wrong protocol version", () => {
			const drops: string[] = [];
			const reader = makeReader({ onDropped: (reason) => drops.push(reason) });
			reader.feed('{"id":"a","type":"event","payload":{},"v":2}\n');
			expect(drops).toEqual(["malformed-envelope"]);
		});

		it("should handle multiple newline-terminated lines arriving in one chunk", () => {
			const events: Array<Record<string, unknown>> = [];
			const reader = makeReader({ onEvent: (payload) => events.push(payload) });
			reader.feed(
				'{"id":"a","type":"event","payload":{"kind":"ready"},"v":1}\n' +
					'{"id":"b","type":"event","payload":{"kind":"progress"},"v":1}\n',
			);
			expect(events).toEqual([{ kind: "ready" }, { kind: "progress" }]);
		});

		it("should handle very long lines without buffer overflow (oversize bound, real cap)", () => {
			const drops: string[] = [];
			const events: Array<Record<string, unknown>> = [];
			const reader = makeReader({
				onEvent: (payload) => events.push(payload),
				onDropped: (reason) => drops.push(reason),
			});
			// A newline-less flood across feeds: reported once, then the reader
			// enters skip mode and discards everything up to and INCLUDING the
			// next newline — the valid line after that resync point dispatches.
			const flood = "a".repeat(MAX_LINE_BYTES + 10);
			reader.feed(flood);
			expect(drops).toEqual(["line-too-long"]);
			reader.feed("\n");
			reader.feed('{"id":"a","type":"event","payload":{"kind":"ready"},"v":1}\n');
			expect(events).toEqual([{ kind: "ready" }]);
		});
	});

	describe("Startup capture ring: real createStartupLineBuffer", () => {
		it("the ring keeps the LAST 20 non-envelope lines (cap 20, not 50)", () => {
			const ring = createStartupLineBuffer(20);
			for (let i = 0; i < 25; i++) {
				ring.add(`line-${i}`);
			}
			const lines = ring.lines();
			expect(lines).toHaveLength(20);
			expect(lines[0]).toBe("line-5");
			expect(lines[19]).toBe("line-24");
		});

		it("envelope lines never enter the ring (PHI exclusion)", () => {
			const ring = createStartupLineBuffer(20);
			ring.add('{"kind":"ready"}');
			ring.add('{"id":"a","type":"result","payload":{"text":"phi"},"v":1}');
			expect(ring.lines()).toEqual([]);
			expect(ring.text()).toBe("");
		});
	});

	describe("Ready-envelope dispatch (source-anchored, index.ts)", () => {
		it("the dispatch keys on the ready envelope kind", () => {
			expect(INDEX_SOURCE).toContain('payload.kind === "ready"');
		});

		it("ready marks the backend ready; the restart ladder resets only on proof", () => {
			// Count census, not bare containment (PR-59 review PRR-020): a
			// bare toContain("restartAttempts = 0;") is satisfied by the
			// module-level declaration alone. The exact site set is the
			// declaration (`let restartAttempts = 0;`) + the proof reset in
			// markWorkerProven (issue #73: a completed transcription or the
			// stable period; the ready envelope no longer resets, because
			// ready precedes warm-up — pinned behaviourally in
			// engine-supervision.test.ts) + the manual-restart reset —
			// deleting any ONE of the three drops the count and fails here.
			const resets = INDEX_SOURCE.match(/^[ \t]*(?:let[ \t]+)?restartAttempts[ ]?=[ ]?0;$/gm) ?? [];
			expect(
				resets.length,
				`expected exactly 3 restartAttempts=0 sites (declaration, proof reset, ` +
					`manual-restart reset); found ${resets.length}`,
			).toBe(3);
			// The ready envelope's own ready-mark stays unique to the ready
			// block (deleting the ready-block reset goes red above; deleting
			// the ready-mark itself goes red here).
			const readyMarks = INDEX_SOURCE.match(/^[ \t]*backendReady[ ]?=[ ]?true;$/gm) ?? [];
			expect(readyMarks).toHaveLength(1);
		});

		it("ready clears the owning session's startup timer and settles its gate", () => {
			expect(INDEX_SOURCE).toContain("session?.clearStartupTimer();");
			expect(INDEX_SOURCE).toContain("session?.settleReady();");
		});

		it("the spawn site creates the capture ring with cap 20", () => {
			expect(INDEX_SOURCE).toContain("createStartupLineBuffer(20);");
		});

		it("should cap stdout logging to prevent flooding (50-line throttle)", () => {
			expect(INDEX_SOURCE).toContain("const MAX_STARTUP_STDOUT_LINES = 50;");
			// The throttle GATE itself (PR-59 review PRR-005): the cap
			// constant alone does not pin enforcement — log-admission's own
			// check skips when this gate is absent, so deleting the gate
			// line left the suite green. Pin the gate.
			expect(INDEX_SOURCE).toContain("if (stdoutLineCount <= MAX_STARTUP_STDOUT_LINES) {");
		});

		it("a dead/half-spawned session is refused, never dereferenced (null-stdin guard)", () => {
			// PR-59 review PRR-016: the transcribe handler's session-nulling
			// guard (session missing, worker stdin gone, or reader gone)
			// had no pin after the old envelope scenarios were deleted —
			// deleting the branch silently changed refusal into a crash.
			expect(INDEX_SOURCE).toContain(
				"if (!session || !session.worker?.stdin || !session.reader) {",
			);
		});
	});
});
