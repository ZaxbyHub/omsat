/**
 * Keep range for overlapping-window transcription: the IPC boundary admits
 * only the exact {keepFromS, keepToS} shape, and the audio header carries it
 * to the worker as {keep_from_s, keep_to_s} (read by parse_keep_range in
 * python/inference_worker.py). A plain chunk's header is unchanged.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { isKeepRange, keepRangePayload } from "../../shared/keep-range";
import { encodeAudioHeader, PROTOCOL_VERSION } from "../protocol-reader";

const INDEX = readFileSync(
	join(fileURLToPath(new URL("../..", import.meta.url)), "main/index.ts"),
	"utf8",
);

describe("isKeepRange", () => {
	it.each([
		[{ keepFromS: 0, keepToS: 19 }],
		[{ keepFromS: 1, keepToS: null }],
		[{ keepFromS: 1.5, keepToS: 19.25 }],
		[{ keepFromS: 1, keepToS: 19, prevTail: { text: "head", startS: 0.96 } }],
	])("accepts %j", (v) => {
		expect(isKeepRange(v)).toBe(true);
	});

	it.each([
		[undefined],
		[null],
		[[0, 19]],
		[{ keepFromS: 0 }],
		[{ keepFromS: -1, keepToS: 19 }],
		[{ keepFromS: 2, keepToS: 2 }],
		[{ keepFromS: 0, keepToS: Number.POSITIVE_INFINITY }],
		[{ keepFromS: Number.NaN, keepToS: 19 }],
		[{ keepFromS: "0", keepToS: 19 }],
		[{ keepFromS: 0, keepToS: 19, extra: "x" }],
		[{ keepFromS: 1, keepToS: 19, prevTail: { text: "head" } }],
		[{ keepFromS: 1, keepToS: 19, prevTail: { text: 3, startS: 1 } }],
		[{ keepFromS: 1, keepToS: 19, prevTail: { text: "x".repeat(201), startS: 1 } }],
		[{ keepFromS: 1, keepToS: 19, prevTail: { text: "a", startS: 1, extra: 1 } }],
		[{ keepFromS: 1, keepToS: 19, prevTail: null }],
	])("rejects %j", (v) => {
		expect(isKeepRange(v)).toBe(false);
	});
});

describe("audio header", () => {
	it("is unchanged for a plain chunk", () => {
		expect(JSON.parse(encodeAudioHeader("r1", 10))).toEqual({
			id: "r1",
			type: "audio",
			bytes: 10,
			v: PROTOCOL_VERSION,
		});
	});

	it("carries the keep range in the payload the worker reads", () => {
		const header = JSON.parse(
			encodeAudioHeader("r2", 10, keepRangePayload({ keepFromS: 1, keepToS: null })),
		);
		expect(header.payload).toEqual({ keep_from_s: 1, keep_to_s: null });
		expect(header.bytes).toBe(10);
	});

	it("carries the previous window's tail for the seam dedupe", () => {
		const header = JSON.parse(
			encodeAudioHeader(
				"r3",
				10,
				keepRangePayload({ keepFromS: 1, keepToS: 19, prevTail: { text: "head", startS: 0.96 } }),
			),
		);
		expect(header.payload).toEqual({
			keep_from_s: 1,
			keep_to_s: 19,
			prev_tail_text: "head",
			prev_tail_start_s: 0.96,
		});
	});
});

describe("transcribeAudio IPC handler", () => {
	it("validates the optional keep range before transcribing", () => {
		const handler = INDEX.slice(INDEX.indexOf('registerIpcHandler("omsat:transcribeAudio"'));
		const body = handler.slice(0, handler.indexOf("});"));
		// The guard must return before transcribing, not just log.
		expect(body).toMatch(
			/if \(keepRange !== undefined && !isKeepRange\(keepRange\)\) \{[^}]*return \{ error: "INVALID_AUDIO" \};\s*\}/
		);
		expect(body.indexOf("isKeepRange")).toBeLessThan(body.indexOf("handleTranscribeWithErrorBoundary"));
	});
});
