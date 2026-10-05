import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { MAX_AUDIO_FRAME_BYTES } from "../shared/protocol-limits";
import { isTranscriptionErrorCode } from "../shared/error-codes";

/**
 * Source-anchored contract for the handleTranscribe request path.
 *
 * Every assertion reads the real production source (no local re-declaration
 * of any production value) and drives the real shared modules. The request
 * path sends BINARY audio frames over the worker stdin (protocol v2); there
 * is no JSON audio_path envelope and no main-process temp WAV file anymore,
 * and no such assertions appear here.
 */

const APP_ROOT = fileURLToPath(new URL("../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src", "main", "index.ts"), "utf-8");

describe("handleTranscribe source-anchored contract", () => {
	it("surfaces the shared BUSY sentinel when the in-flight slot is saturated", () => {
		// The busy verdict comes from worker-state's withInFlightSlot sentinel;
		// main maps it to the synthesized wire code exactly once.
		const busyBranches = INDEX_SOURCE.split('return { error: "BUSY_TRY_LATER" };').length - 1;
		expect(busyBranches).toBe(1);
		expect(isTranscriptionErrorCode("BUSY_TRY_LATER")).toBe(true);
		// The overflow log names the live cap value.
		expect(INDEX_SOURCE).toContain(">= MAX_IN_FLIGHT (2)");
	});

	it("derives the audio size cap from the shared protocol limit (extract-and-compare, both processes)", () => {
		// PR-59 review PRR-015: typeof/>0 assertions bound nothing about the
		// cap's magnitude. The literal is EXTRACTED from each side's real
		// source and the two are compared — protocol-limits.ts documents
		// that the Python worker agrees on the cap or a frame accepted here
		// is rejected there (spurious transcription failure).
		const limitsSource = readFileSync(
			join(APP_ROOT, "src", "shared", "protocol-limits.ts"),
			"utf8",
		);
		const workerSource = readFileSync(join(APP_ROOT, "python", "inference_worker.py"), "utf8");
		const mainLiteral = limitsSource
			.match(/export const MAX_AUDIO_FRAME_BYTES = ([^;]+);/)?.[1]
			?.replace(/\s+/g, "");
		const pythonLiteral = workerSource
			.match(/^_MAX_AUDIO_FRAME_BYTES = ([^#\n]+)/m)?.[1]
			?.replace(/\s+/g, "");
		expect(mainLiteral, "MAX_AUDIO_FRAME_BYTES literal not found in protocol-limits.ts").toBeDefined();
		expect(pythonLiteral, "_MAX_AUDIO_FRAME_BYTES literal not found in inference_worker.py").toBeDefined();
		const productOf = (literal: string): number =>
			literal.split("*").reduce((acc, factor) => acc * Number.parseInt(factor, 10), 1);
		const mainBytes = productOf(mainLiteral as string);
		const pythonBytes = productOf(pythonLiteral as string);
		// The magnitude is pinned: 100 MiB.
		expect(mainBytes).toBe(100 * 1024 * 1024);
		// Cross-process agreement: the two extracted literals agree.
		expect(pythonBytes).toBe(mainBytes);
		// And the runtime export IS the extracted source literal (the cap
		// this suite sees is the cap production ships).
		expect(MAX_AUDIO_FRAME_BYTES).toBe(mainBytes);
		// The handler derives its local cap from the shared limit, not an
		// independent literal, and rejects oversize input.
		expect(INDEX_SOURCE).toContain("const MAX_AUDIO_BUFFER_SIZE = MAX_AUDIO_FRAME_BYTES;");
		expect(INDEX_SOURCE).toContain('return { error: "Audio buffer too large" };');
	});

	it("admits only RIFF magic and says so in the wire vocabulary", () => {
		expect(INDEX_SOURCE).toContain('=== "RIFF"');
		expect(INDEX_SOURCE).toContain('return { error: "Invalid audio format - expected WAV" };');
		// Empty non-WAV input is deliberately not rejected (length>0 guard).
		expect(INDEX_SOURCE).toContain("audioBuffer.length > 0");
		expect(isTranscriptionErrorCode("INVALID_AUDIO")).toBe(true);
	});

	it("scales the per-request deadline with the live in-flight count", () => {
		expect(INDEX_SOURCE).toContain("const TRANSCRIBE_TIMEOUT_MS = 10000;");
		expect(INDEX_SOURCE).toContain(
			"timeoutMs: TRANSCRIBE_TIMEOUT_MS * Math.max(1, workerState.getInFlight())",
		);
	});
});
