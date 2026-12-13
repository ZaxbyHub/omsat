/*
 * Worker protocol v2 (issue #12): correlated, framed JSON envelopes over the
 * Python worker's stdio.
 *
 * Wire format, both directions: one JSON object per line,
 *   {"id": <string>, "type": <string>, "payload": {...}, "v": 1}
 * Binary audio uses a length-prefixed frame: the request is a single audio
 * header line (type "audio", id, bytes: N, v: 1 — no payload key) followed by
 * exactly N raw bytes on stdin.
 *
 * This module is deliberately Electron-free so it can be unit-tested under
 * vitest's node environment; index.ts owns the worker process and wires the
 * reader's callbacks to Electron surfaces.
 */

import { z } from "zod";

// Issue #39 (F-023): the strict transcription-response schema moved to
// src/shared/transcription-schema.ts (enum-enforced error codes + named skew
// hatch) so the shared type-guard delegates to the SAME implementation.
// Re-exported here to keep this module the reader-side contract surface.
export { TranscriptionResponseSchema } from "../shared/transcription-schema";

export const PROTOCOL_VERSION = 1;

/**
 * Hard cap on one stdout line's byte length (issue #37 F-016): mirrors the
 * Python worker's own `_MAX_ENVELOPE_BYTES` (inference_worker.py), so
 * legitimate traffic never trips it — the cap exists for a misbehaving or
 * hostile producer that streams a newline-less byte flood, which would
 * otherwise grow the read buffer without bound (unbounded main-process
 * memory). Breaching lines are dropped and the reader resynchronizes on the
 * next newline.
 */
export const MAX_LINE_BYTES = 1024 * 1024;

/** Request types main sends to the worker. */
export type RequestType =
	| "transcribe-chunk"
	| "transcribe"
	| "ping"
	| "reload_vocab"
	| "status"
	| "shutdown";

/** Response/event types the worker sends to main. */
export type ResponseType = "result" | "error" | "event";

export interface ProtocolEnvelope {
	id: string;
	type: string;
	payload?: Record<string, unknown>;
	/** Announced raw-byte count for binary audio frames. */
	bytes?: number;
	v: number;
}

// Response validation schemas (S2-02), made live by protocol v2. These moved
// here from index.ts where they were declared with a leading underscore and
// never referenced — and never matched the real response shapes. They now
// describe the shapes the handlers actually produce (getBackendInfo carries
// cached status/message; backend-status also reports "error" states) and are
// asserted at their construction sites in index.ts.

export const BackendStagesSchema = z.object({
  vad: z.enum(["active", "disabled", "missing", "failed", "unknown"]),
  abbreviations: z.enum(["active", "disabled", "missing", "failed", "unknown"]),
  spelling: z.enum(["active", "disabled", "missing", "failed", "unknown"]),
}).strict();

export const BackendInfoResponseSchema = z
	.object({
		runtime: z.string(),
		device: z.string(),
		model: z.string(),
		ready: z.boolean(),
		status: z.string(),
		message: z.string(),
		stages: BackendStagesSchema.optional(),
	})
	.strict();

export interface ReaderHandlers {
	/** A `result` envelope settled its pending request. Payload pre-validated. */
	onResult?: (id: string, payload: Record<string, unknown>) => void;
	/** An `error` envelope settled its pending request. */
	onError?: (id: string, payload: Record<string, unknown>) => void;
	/** An `event` envelope (ready / progress / backend-status / backend-changed / metrics). Never settles requests. */
	onEvent?: (payload: Record<string, unknown>) => void;
	/**
	 * Any line that could not be routed. Never touches pending requests.
	 * `detail` is metadata only — request id and sizes (issue #73) — never
	 * line or payload text: payloads carry transcription text, and the
	 * handler writes `detail` to main.log.
	 */
	onDropped?: (reason: string, detail: string) => void;
	/** Every complete stdout line, for diagnostics (startup banner logging). */
	onRawLine?: (line: string) => void;
}

interface PendingEntry {
	resolve: (payload: Record<string, unknown>) => void;
	timer: NodeJS.Timeout;
	validate?: (payload: Record<string, unknown>) => boolean;
}

export interface PendingRequest {
	id: string;
	/** Resolves exactly once with the validated payload (result or error envelope). */
	promise: Promise<Record<string, unknown>>;
	/** The per-request timeout id; the reader clears it on every settle path. */
	timer: NodeJS.Timeout;
}

/** Ids main generates (see newId) and the fixed ids the worker emits itself. */
const GENERATED_ID = /^req-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/;
const WORKER_FIXED_IDS = new Set(["worker", "unknown", "worker-crash"]);

/**
 * A request id safe to log: only main's generated format and the worker's
 * fixed pseudo-ids are verbatim; any other id (an echoed or invented string
 * may carry content) is reported by length only.
 */
function loggableId(id: unknown): string {
	if (typeof id !== "string") return "none";
	return GENERATED_ID.test(id) || WORKER_FIXED_IDS.has(id) ? id : `<${id.length}-char id>`;
}

/** Drop-log detail (issue #73): reason-specific metadata, never content. */
function dropDetail(fields: { id?: unknown; lineChars?: number; payloadChars?: number; typeChars?: number }): string {
	const parts: string[] = [];
	if ("id" in fields) parts.push(`id=${loggableId(fields.id)}`);
	if (fields.typeChars !== undefined) parts.push(`type=${fields.typeChars} chars`);
	if (fields.payloadChars !== undefined) parts.push(`payload=${fields.payloadChars} chars`);
	if (fields.lineChars !== undefined) parts.push(`line=${fields.lineChars} chars`);
	return parts.join(", ");
}

function isEnvelope(value: unknown): value is ProtocolEnvelope {
	if (typeof value !== "object" || value === null) return false;
	const env = value as Record<string, unknown>;
	return (
		typeof env.id === "string" &&
		env.id.length > 0 &&
		typeof env.type === "string" &&
		env.type.length > 0 &&
		env.v === PROTOCOL_VERSION &&
		(env.payload === undefined || typeof env.payload === "object")
	);
}

/** Encode a request envelope line (includes trailing newline). */
export function encodeRequest(
	id: string,
	type: RequestType,
	payload?: Record<string, unknown>,
): string {
	return `${JSON.stringify({ id, type, payload: payload ?? {}, v: PROTOCOL_VERSION })}\n`;
}

/** Encode a binary audio frame header line (raw frame bytes follow separately). */
export function encodeAudioHeader(
	id: string,
	byteCount: number,
	payload?: Record<string, unknown>,
): string {
	const envelope = payload
		? { id, type: "audio", bytes: byteCount, payload, v: PROTOCOL_VERSION }
		: { id, type: "audio", bytes: byteCount, v: PROTOCOL_VERSION };
	return `${JSON.stringify(envelope)}\n`;
}

export class ProtocolReader {
	// Byte-buffered: multi-byte UTF-8 sequences split across stdout chunks are
	// decoded only once their terminating newline arrives (per-chunk toString
	// would corrupt them to U+FFFD).
	private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
	/**
	 * True while the reader is skipping a newline-less over-cap region that
	 * spans feed() calls — guards re-entry so one breach emits exactly ONE
	 * drop event, no matter how many chunks the over-cap line arrives in.
	 */
	private dropping = false;
	private pending = new Map<string, PendingEntry>();
	private handlers: ReaderHandlers;

	constructor(handlers: ReaderHandlers = {}) {
		this.handlers = handlers;
	}

	/** Feed a stdout chunk; complete lines are dispatched in order. */
	feed(chunk: Buffer | string): void {
		const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
		this.buffer =
			this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
		for (;;) {
			const lineEnd = this.buffer.indexOf(0x0a);
			if (this.dropping) {
				// Skip mode (newline-less breach carried across feeds): discard
				// bytes until and including the NEXT newline, then resume. No
				// second drop event fires for the same over-cap region.
				if (lineEnd === -1) {
					// Bounded retention: the whole retained buffer is the tail of
					// one already-reported breach — discard it and keep skipping.
					this.buffer = Buffer.alloc(0);
					return;
				}
				this.buffer = Buffer.from(this.buffer.subarray(lineEnd + 1));
				this.dropping = false;
				continue;
			}
			if (lineEnd === -1) {
				// Breach (a): no newline in the buffer AND over cap — a
				// newline-less overflow growing across chunks. Report once,
				// then enter skip mode.
				if (this.buffer.length > MAX_LINE_BYTES) {
					this.dropping = true;
					this.handlers.onDropped?.(
						"line-too-long",
						`newline-less buffer exceeded ${MAX_LINE_BYTES} bytes (${this.buffer.length} retained)`,
					);
					this.buffer = Buffer.alloc(0);
				}
				return;
			}
			if (lineEnd > MAX_LINE_BYTES) {
				// Breach (b): a complete line longer than the cap, whether or
				// not its newline arrived in this chunk — the skip boundary IS
				// the newline just found (discard [0..lineEnd] inclusive).
				this.handlers.onDropped?.(
					"line-too-long",
					`line exceeded ${MAX_LINE_BYTES} bytes (${lineEnd})`,
				);
				this.buffer = Buffer.from(this.buffer.subarray(lineEnd + 1));
				continue;
			}
			const line = this.buffer.subarray(0, lineEnd).toString("utf8").trim();
			// Copy the remainder so a retained subarray does not pin the chunk.
			this.buffer = Buffer.from(this.buffer.subarray(lineEnd + 1));
			if (line.length > 0) this.handleLine(line);
		}
	}

	/**
	 * Register a pending request. The returned promise settles at most once:
	 * on a matching `result`/`error` envelope, on timeout, or via failAll()
	 * when the worker exits. Schema-invalid result payloads are logged and
	 * dropped — the pending request stays pending until its timeout.
	 */
	createRequest(options: {
		timeoutMs: number;
		validate?: (payload: Record<string, unknown>) => boolean;
		onTimeout?: () => void;
	}): PendingRequest {
		const id = ProtocolReader.newId();
		let resolvePending!: (payload: Record<string, unknown>) => void;
		const promise = new Promise<Record<string, unknown>>((resolve) => {
			resolvePending = resolve;
		});
		const entry: PendingEntry = {
			resolve: resolvePending,
			timer: setTimeout(() => {
				// Settle-once guard: only fire if the request is still pending.
				if (this.pending.get(id) !== entry) return;
				this.pending.delete(id);
				this.handlers.onDropped?.("request-timeout", dropDetail({ id }));
				options.onTimeout?.();
				resolvePending({ error: "Timeout waiting for transcription" });
			}, options.timeoutMs),
			validate: options.validate,
		};
		this.pending.set(id, entry);
		return { id, promise, timer: entry.timer };
	}

	/**
	 * Settle every pending request (worker exited). Each entry resolves
	 * exactly once with an error payload, clearing its timer.
	 */
	failAll(reason: string): void {
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			this.pending.delete(id);
			// `code` is the machine-readable worker-death marker, matching the
			// worker's own {error, code} envelope convention so callers branch
			// on a stable key instead of string-matching the human `reason`.
			entry.resolve({ error: reason, code: "WORKER_EXITED" });
		}
	}

	/** Number of currently pending requests (diagnostics/tests). */
	get pendingCount(): number {
		return this.pending.size;
	}

	private handleLine(line: string): void {
		this.handlers.onRawLine?.(line);
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			this.handlers.onDropped?.("not-json", dropDetail({ lineChars: line.length }));
			return;
		}
		if (!isEnvelope(parsed)) {
			const id = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).id : undefined;
			this.handlers.onDropped?.("malformed-envelope", dropDetail({ id, lineChars: line.length }));
			return;
		}
		const env = parsed;
		switch (env.type) {
			case "result":
			case "error": {
				const entry = this.pending.get(env.id);
				if (!entry) {
					// env.type is "result" or "error" in this branch (a fixed token).
					this.handlers.onDropped?.("unknown-id", `${env.type} ${dropDetail({ id: env.id })}`);
					return;
				}
				const payload = env.payload ?? {};
				if (env.type === "result" && entry.validate && !entry.validate(payload)) {
					// Invalid payload: log and DROP — never resolve a pending
					// request with a foreign/invalid envelope. The payload may
					// carry transcription text: its size is logged, never it.
					this.handlers.onDropped?.(
						"schema-invalid-payload",
						dropDetail({ id: env.id, payloadChars: JSON.stringify(payload).length }),
					);
					return;
				}
				this.pending.delete(env.id);
				clearTimeout(entry.timer);
				if (env.type === "result") this.handlers.onResult?.(env.id, payload);
				else this.handlers.onError?.(env.id, payload);
				entry.resolve(payload);
				return;
			}
			case "event":
				this.handlers.onEvent?.(env.payload ?? {});
				return;
			default:
				this.handlers.onDropped?.("unknown-type", dropDetail({ id: env.id, typeChars: env.type.length }));
				return;
		}
	}

	private static newId(): string {
		return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	}
}
