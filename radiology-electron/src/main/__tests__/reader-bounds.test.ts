/*
 * ProtocolReader line-bound tests (issue #37 F-016): the 1 MiB per-line cap
 * with drop-and-resync. The cap matches the Python worker's own
 * _MAX_ENVELOPE_BYTES, so legitimate traffic never trips it — these scenarios
 * drive a misbehaving producer and pin that (1) the breach is detected
 * chunking-INDEPENDENTLY (newline-less growth across chunks AND a complete
 * over-cap line whose newline sits in the same chunk), (2) each breach emits
 * exactly one drop event, (3) dispatch resynchronizes on the next newline,
 * and (4) under-cap traffic stays byte-identical to the base behavior.
 */

import { describe, expect, it } from "vitest";
import { MAX_LINE_BYTES, ProtocolReader } from "../protocol-reader";

const MIB = 1024 * 1024;

function makeReader() {
	const drops: Array<[string, string]> = [];
	const lines: string[] = [];
	const events: Array<Record<string, unknown>> = [];
	const reader = new ProtocolReader({
		onDropped: (reason, detail) => drops.push([reason, detail]),
		onRawLine: (line) => lines.push(line),
		onEvent: (payload) => events.push(payload),
	});
	return { reader, drops, lines, events };
}

function line(obj: unknown): string {
	return `${JSON.stringify(obj)}\n`;
}

// Event envelopes as the post-resync probe: they dispatch without touching
// the pending-request map, so their routing never adds "unknown-id" drops
// that would confound the exact drop counts asserted here.
const VALID = line({ id: "after-resync", type: "event", payload: { kind: "ready" }, v: 1 });

describe("ProtocolReader 1 MiB line cap (drop and resync)", () => {
	it("caps newline-less growth at 1 MiB across chunks: one drop, bounded retention, resyncs on the next newline", () => {
		const { reader, drops, lines, events } = makeReader();

		// Five 256 KiB newline-less chunks: the fifth crosses the cap — the
		// drop fires exactly once, at the crossing, never again on further
		// accumulation (bounded retention, not unbounded buffering).
		const chunk = Buffer.alloc(256 * 1024, 0x78); // 'x'
		for (let i = 0; i < 4; i++) {
			reader.feed(chunk);
			expect(drops.length).toBe(0);
		}
		reader.feed(chunk); // 1.25 MiB retained, still no newline
		expect(drops.length).toBe(1);
		expect(drops[0]?.[0]).toBe("line-too-long");

		// More newline-less bytes after the breach: still exactly one drop for
		// this region (skip mode is already active — no re-entry).
		reader.feed(chunk);
		reader.feed(chunk);
		expect(drops.length).toBe(1);

		// The resync newline ends the over-cap region; a complete valid line
		// AFTER it dispatches normally.
		reader.feed(`\n${VALID}`);
		expect(drops.length).toBe(1); // the resync itself is not a second drop
		expect(lines).toEqual([VALID.trim()]);
		expect(events).toEqual([{ kind: "ready" }]);
	});

	it("line-too-long with the newline INSIDE the breaching chunk: one drop, the oversized line never dispatches, the trailing valid line does", () => {
		const { reader, drops, lines } = makeReader();

		// One single feed: a 1.5 MiB line, its newline, then a valid line.
		const oversized = Buffer.alloc(Math.floor(1.5 * MIB), 0x79); // 'y'
		const feed = Buffer.concat([oversized, Buffer.from(`\n${VALID}`)]);
		reader.feed(feed);

		expect(drops.length).toBe(1);
		expect(drops[0]?.[0]).toBe("line-too-long");
		// The oversized line never reached handleLine (onRawLine is its first
		// step) — only the trailing valid line dispatched.
		expect(lines).toEqual([VALID.trim()]);
		for (const l of lines) {
			expect(l.length).toBeLessThanOrEqual(MAX_LINE_BYTES);
		}
	});

	it("multi-line recovery: several valid lines after one breach all dispatch in order", () => {
		const { reader, drops, lines } = makeReader();
		const second = line({ id: "second", type: "event", payload: { kind: "progress" }, v: 1 });
		const third = line({ id: "third", type: "event", payload: { kind: "ready" }, v: 1 });

		const oversized = Buffer.alloc(MAX_LINE_BYTES + 4096, 0x7a); // 'z'
		reader.feed(Buffer.concat([oversized, Buffer.from(`\n${second}${third}`)]));

		expect(drops.length).toBe(1);
		expect(lines).toEqual([second.trim(), third.trim()]);
	});

	it("lines under the cap behave byte-identically to base (multi-line and split-chunk streaming, zero drops)", () => {
		const { reader, drops, lines } = makeReader();
		const a = line({ id: "a", type: "event", payload: { kind: "ready" }, v: 1 });
		const b = line({ id: "b", type: "event", payload: { kind: "progress" }, v: 1 });
		const c = line({ id: "c", type: "event", payload: { kind: "metrics" }, v: 1 });

		// All three in one feed.
		reader.feed(`${a}${b}${c}`);
		// A fourth line split across two feeds at a mid-JSON boundary.
		const d = line({ id: "d", type: "event", payload: { kind: "backend-status" }, v: 1 });
		reader.feed(d.slice(0, Math.floor(d.length / 2)));
		reader.feed(d.slice(Math.floor(d.length / 2)));

		expect(drops).toEqual([]);
		expect(lines.map((l) => `${l}\n`)).toEqual([a, b, c, d]);
	});

	it("caps each breach independently: two over-cap regions in ONE feed produce two drops and resyncs the valid line after both", () => {
		const { reader, drops, lines } = makeReader();

		// The case that discriminates a chunking-dependent implementation:
		// both breaches are complete lines inside a single feed — the breach
		// test must be re-evaluated on every dispatch-loop iteration, or the
		// second oversized line would be dispatched as a normal line.
		const oversized = Buffer.alloc(Math.floor(1.5 * MIB), 0x78);
		const feed = Buffer.concat([
			oversized,
			Buffer.from("\n"),
			oversized,
			Buffer.from(`\n${VALID}`),
		]);
		reader.feed(feed);

		expect(drops.length).toBe(2);
		expect(drops[0]?.[0]).toBe("line-too-long");
		expect(drops[1]?.[0]).toBe("line-too-long");
		expect(lines).toEqual([VALID.trim()]);
	});
});
