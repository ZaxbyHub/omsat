/*
 * Protocol reader unit tests (issue #12): correlation map, per-request
 * timeout clearing, schema-reject drops, failAll on worker death, and the
 * wire shapes of the request/audio-header encoders.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ProtocolReader,
	TranscriptionResponseSchema,
	encodeAudioHeader,
	encodeRequest,
} from "../protocol-reader";

function validResultPayload(text = "hello"): Record<string, unknown> {
	return { text, confidence: 0.9, backend: "sherpa" };
}

function line(obj: unknown): string {
	return `${JSON.stringify(obj)}\n`;
}

describe("ProtocolReader correlation", () => {
	it("resolves each pending request with its own result envelope", () => {
		const reader = new ProtocolReader();
		const a = reader.createRequest({ timeoutMs: 1000 });
		const b = reader.createRequest({ timeoutMs: 1000 });

		reader.feed(line({ id: a.id, type: "result", payload: validResultPayload("A"), v: 1 }));
		reader.feed(line({ id: b.id, type: "result", payload: validResultPayload("B"), v: 1 }));

		return Promise.all([a.promise, b.promise]).then(([ra, rb]) => {
			expect(ra.text).toBe("A");
			expect(rb.text).toBe("B");
			expect(reader.pendingCount).toBe(0);
		});
	});

	it("a ping/event envelope never resolves a pending transcription", async () => {
		const reader = new ProtocolReader();
		const events: unknown[] = [];
		const readerWithEvents = new ProtocolReader({
			onEvent: (payload) => events.push(payload),
		});
		const pending = reader.createRequest({ timeoutMs: 1000 });
		const pending2 = readerWithEvents.createRequest({ timeoutMs: 1000 });

		// The exact stream interleave that killed v1: pong/ready first.
		reader.feed(line({ id: "ping-1", type: "result", payload: { status: "pong" }, v: 1 }));
		reader.feed(line({ id: "startup", type: "event", payload: { kind: "ready" }, v: 1 }));
		reader.feed(line({ id: pending.id, type: "result", payload: validResultPayload(), v: 1 }));

		const payload = await pending.promise;
		expect(payload.text).toBe("hello");
		expect(reader.pendingCount).toBe(0);

		// The event envelope must not have settled the request either.
		readerWithEvents.feed(line({ id: "startup", type: "event", payload: { kind: "ready" }, v: 1 }));
		expect(events).toEqual([{ kind: "ready" }]);
		expect(readerWithEvents.pendingCount).toBe(1);
		const errPayload = { error: "boom", code: "MODEL_LOAD_FAILED" };
		readerWithEvents.feed(line({ id: pending2.id, type: "error", payload: errPayload, v: 1 }));
		await expect(pending2.promise).resolves.toEqual(errPayload);
	});

	it("resolves a request split across two feed chunks exactly once", async () => {
		const reader = new ProtocolReader();
		const pending = reader.createRequest({ timeoutMs: 1000 });
		const full = line({ id: pending.id, type: "result", payload: validResultPayload(), v: 1 });
		const splitAt = Math.floor(full.length / 2);

		reader.feed(full.slice(0, splitAt)); // partial JSON — no resolution yet
		expect(reader.pendingCount).toBe(1);
		reader.feed(full.slice(splitAt)); // remainder completes the line

		const payload = await pending.promise;
		expect(payload.text).toBe("hello");
		expect(reader.pendingCount).toBe(0);
	});

	it("drops results for unknown ids without side effects", () => {
		const dropped: Array<[string, string]> = [];
		const reader = new ProtocolReader({ onDropped: (reason, detail) => dropped.push([reason, detail]) });
		const pending = reader.createRequest({ timeoutMs: 1000 });

		reader.feed(line({ id: "no-such", type: "result", payload: validResultPayload(), v: 1 }));

		expect(reader.pendingCount).toBe(1); // untouched
		expect(dropped.some(([reason]) => reason === "unknown-id")).toBe(true);
		clearTimeout(pending.timer);
	});
});

describe("ProtocolReader schema gating", () => {
	it("drops schema-invalid result payloads and keeps the request pending", async () => {
		const dropped: Array<[string, string]> = [];
		const reader = new ProtocolReader({ onDropped: (reason, detail) => dropped.push([reason, detail]) });
		const validate = (payload: Record<string, unknown>) =>
			TranscriptionResponseSchema.safeParse(payload).success;
		const pending = reader.createRequest({ timeoutMs: 5000, validate });

		// Foreign shape that would have resolved v1's listener as a "result".
		reader.feed(line({ id: pending.id, type: "result", payload: { status: "pong" }, v: 1 }));
		expect(reader.pendingCount).toBe(1);
		expect(dropped.some(([reason]) => reason === "schema-invalid-payload")).toBe(true);

		reader.feed(line({ id: pending.id, type: "result", payload: validResultPayload(), v: 1 }));
		const payload = await pending.promise;
		expect(payload.text).toBe("hello");
		clearTimeout(pending.timer);
	});
});

describe("ProtocolReader timeouts", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("settles once on timeout with an error payload", async () => {
		const reader = new ProtocolReader();
		const pending = reader.createRequest({ timeoutMs: 1000 });
		const promise = pending.promise;

		vi.advanceTimersByTime(1000);
		await expect(promise).resolves.toEqual({ error: "Timeout waiting for transcription" });
		// A late result after the timeout must not crash or double-settle.
		reader.feed(line({ id: pending.id, type: "result", payload: validResultPayload(), v: 1 }));
		await expect(promise).resolves.toEqual({ error: "Timeout waiting for transcription" });
	});

	it("clears the timeout when the result arrives before it fires", async () => {
		const reader = new ProtocolReader();
		const pending = reader.createRequest({ timeoutMs: 1000 });
		const onTimeout = vi.fn();
		const observed = reader.createRequest({ timeoutMs: 1000, onTimeout });

		reader.feed(line({ id: observed.id, type: "result", payload: validResultPayload(), v: 1 }));
		await observed.promise;
		expect(onTimeout).not.toHaveBeenCalled();

		vi.advanceTimersByTime(60_000);
		expect(onTimeout).not.toHaveBeenCalled();
		const payload = await pending.promise;
		expect(typeof pending.id).toBe("string");
		expect(payload).toBeDefined();
		clearTimeout(pending.timer);
	});
});

describe("ProtocolReader.failAll (worker death)", () => {
	it("settles every pending exactly once with an error payload carrying the WORKER_EXITED code", async () => {
		const reader = new ProtocolReader();
		const a = reader.createRequest({ timeoutMs: 60_000 });
		const b = reader.createRequest({ timeoutMs: 60_000 });

		reader.failAll("Worker exited before response");

		// Exact enriched shape (issue #37 F-021): the machine-readable `code`
		// key lets callers branch on worker death without string-matching the
		// human reason. toEqual (not toMatchObject) — the full shape is pinned.
		await expect(a.promise).resolves.toEqual({ error: "Worker exited before response", code: "WORKER_EXITED" });
		await expect(b.promise).resolves.toEqual({ error: "Worker exited before response", code: "WORKER_EXITED" });
		expect(reader.pendingCount).toBe(0);
		// failAll again is a no-op (no double settle possible anyway).
		reader.feed(line({ id: a.id, type: "result", payload: validResultPayload(), v: 1 }));
		await expect(a.promise).resolves.toEqual({ error: "Worker exited before response", code: "WORKER_EXITED" });
	});
});

describe("ProtocolReader envelope hygiene", () => {
	it("drops malformed lines without touching pending requests", () => {
		const dropped: Array<[string, string]> = [];
		const reader = new ProtocolReader({ onDropped: (reason) => dropped.push([reason, ""]) });
		const pending = reader.createRequest({ timeoutMs: 5000 });

		reader.feed("this is not json\n");
		reader.feed(line({ nope: true })); // missing id/type/v
		reader.feed(line({ id: "x", type: "result", v: 2, payload: {} })); // wrong version

		expect(reader.pendingCount).toBe(1);
		expect(dropped.length).toBe(3);
		clearTimeout(pending.timer);
	});
});

describe("wire encoders", () => {
	it("encodeRequest emits a v1 envelope line with trailing newline", () => {
		const wire = encodeRequest("id-1", "ping", { hello: 1 });
		expect(wire.endsWith("\n")).toBe(true);
		const parsed = JSON.parse(wire);
		expect(parsed).toEqual({ id: "id-1", type: "ping", payload: { hello: 1 }, v: 1 });
	});

	it("encodeAudioHeader announces the exact byte count", () => {
		const wire = encodeAudioHeader("id-2", 256);
		const parsed = JSON.parse(wire);
		expect(parsed).toEqual({ id: "id-2", type: "audio", bytes: 256, v: 1 });
		expect(wire.endsWith("\n")).toBe(true);
	});
});

describe("PR #28 review regressions", () => {
	it("F1: the audio header is the COMPLETE transcribe request — no payload key, bytes at top level (worker dispatches type audio directly)", () => {
		const header = JSON.parse(encodeAudioHeader("wire-1", 1024));
		expect(header).toEqual({ id: "wire-1", type: "audio", bytes: 1024, v: 1 });
		expect("payload" in header).toBe(false);
	});

	it("F6: multi-byte UTF-8 split across feed chunks decodes correctly", async () => {
		const reader = new ProtocolReader();
		const pending = reader.createRequest({ timeoutMs: 5000 });
		const full = Buffer.from(
			line({ id: pending.id, type: "result", payload: { text: "héllo wörld —Patientähnlich" }, v: 1 }),
			"utf8",
		);
		// Split mid multi-byte sequence (byte 10 lands inside 'é').
		reader.feed(full.subarray(0, 10));
		reader.feed(full.subarray(10));
		const payload = await pending.promise;
		expect(payload.text).toBe("héllo wörld —Patientähnlich");
	});
});

describe("worker-crash envelope tolerance (issue #37 F-024/F-027)", () => {
	it("a worker-crash error envelope with a live pending request drops through unknown-id without touching it and never throws", () => {
		// The worker dying mid-flight can emit an `error` envelope carrying
		// the pseudo-id "worker-crash" (not any pending request's id). Event
		// routing deliberately ignores envelope ids; the request-side miss
		// path must drop it silently — the real settlement comes from the
		// close handler's failAll, which runs separately.
		const dropped: Array<[string, string]> = [];
		const reader = new ProtocolReader({
			onDropped: (reason, detail) => dropped.push([reason, detail]),
		});
		const pending = reader.createRequest({ timeoutMs: 5000 });

		expect(() =>
			reader.feed(
				line({ id: "worker-crash", type: "error", payload: { error: "worker died mid-flight" }, v: 1 }),
			),
		).not.toThrow();

		// The live pending request is untouched (no steal, no settle)...
		expect(reader.pendingCount).toBe(1);
		// ...and the crash envelope was dropped through the miss path.
		expect(dropped.some(([reason]) => reason === "unknown-id")).toBe(true);
		expect(dropped.some(([reason]) => reason === "line-too-long")).toBe(false);
		clearTimeout(pending.timer);
	});
});
