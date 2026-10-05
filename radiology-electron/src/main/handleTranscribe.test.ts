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

	it("derives the audio size cap from the shared protocol limit", () => {
		expect(typeof MAX_AUDIO_FRAME_BYTES).toBe("number");
		expect(MAX_AUDIO_FRAME_BYTES).toBeGreaterThan(0);
		// The cap is the shared limit, not an independent literal.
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
