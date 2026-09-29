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

export const PROTOCOL_VERSION = 1;

/** Request types main sends to the worker. */
export type RequestType =
	| "transcribe-chunk"
	| "transcribe"
	| "ping"
	| "reload_vocab"
	| "status"
	| "shutdown";

/** Response/event types the worker sends to main. */
export type ResponseType = "result" | "error" | "event" | "audio";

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
export const TranscriptionResponseSchema = z
	.object({
		text: z.string().optional(),
		confidence: z.number().nullable().optional(),
		latency_ms: z.number().optional(),
		backend: z.string().optional(),
		error: z.string().optional(),
		code: z.string().optional(),
		// create_error_response (inference_worker.py) always attaches error_type
		// to transcription failures — reject nothing real.
		error_type: z.string().optional(),
	})
	.strict();

export const BackendInfoResponseSchema = z
	.object({
		runtime: z.string(),
		device: z.string(),
		model: z.string(),
		ready: z.boolean(),
		status: z.string(),
		message: z.string(),
	})
	.strict();

export const BackendStatusResponseSchema = z
	.object({
		status: z.string(),
		ready: z.boolean(),
		running: z.boolean(),
	})
	.strict();

export interface ReaderHandlers {
	/** A `result` envelope settled its pending request. Payload pre-validated. */
	onResult?: (id: string, payload: Record<string, unknown>) => void;
	/** An `error` envelope settled its pending request. */
	onError?: (id: string, payload: Record<string, unknown>) => void;
	/** An `event` envelope (ready / progress / backend-status / backend-changed / metrics). Never settles requests. */
	onEvent?: (payload: Record<string, unknown>) => void;
	/** Any line that could not be routed. Never touches pending requests. */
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
export function encodeAudioHeader(id: string, byteCount: number): string {
	return `${JSON.stringify({ id, type: "audio", bytes: byteCount, v: PROTOCOL_VERSION })}\n`;
}

export class ProtocolReader {
	// Byte-buffered: multi-byte UTF-8 sequences split across stdout chunks are
	// decoded only once their terminating newline arrives (per-chunk toString
	// would corrupt them to U+FFFD).
	private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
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
		let lineEnd: number;
		while ((lineEnd = this.buffer.indexOf(0x0a)) !== -1) {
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
				this.handlers.onDropped?.("request-timeout", id);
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
			entry.resolve({ error: reason });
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
			this.handlers.onDropped?.("not-json", line.slice(0, 200));
			return;
		}
		if (!isEnvelope(parsed)) {
			this.handlers.onDropped?.("malformed-envelope", line.slice(0, 200));
			return;
		}
		const env = parsed;
		switch (env.type) {
			case "result":
			case "error": {
				const entry = this.pending.get(env.id);
				if (!entry) {
					this.handlers.onDropped?.("unknown-id", `${env.type} for ${env.id}`);
					return;
				}
				const payload = env.payload ?? {};
				if (env.type === "result" && entry.validate && !entry.validate(payload)) {
					// Invalid payload: log and DROP — never resolve a pending
					// request with a foreign/invalid envelope.
					this.handlers.onDropped?.(
						"schema-invalid-payload",
						JSON.stringify(payload).slice(0, 200),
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
				this.handlers.onDropped?.("unknown-type", env.type);
				return;
		}
	}

	private static newId(): string {
		return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	}
}
