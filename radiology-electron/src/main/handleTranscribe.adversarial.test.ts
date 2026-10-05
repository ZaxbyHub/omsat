/**
 * handleTranscribe input admission — adversarial (rewritten for issue #43,
 * Design item 5 fold).
 *
 * The old local filename-regex/isAbsolute fixtures tested a contract with
 * NO production counterpart (zero omsat_ filename literals exist in
 * production src/main; the handler documents that no temp WAV file is
 * written by the main process) — those assertions are deleted as phantom.
 * The REAL surfaces are:
 *   - the audio-input admission gate, consumed as a METHOD of the
 *     createWorkerState return (worker-state.ts) — driven here with a real
 *     state instance through a type-admission matrix;
 *   - the size cap and WAV-magic check, module-local in index.ts's
 *     handler — pinned as single-line source probes (empty input is
 *     deliberately NOT rejected; no empty-rejection assertion exists).
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createWorkerState } from "./worker-state";

const APP_ROOT = fileURLToPath(new URL("../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

function makeState() {
	return createWorkerState({
		spawnRoutine: () => Promise.resolve(),
		isProcessAlive: () => false,
		removePidRecord: () => {},
	});
}

describe("handleTranscribe audio-input admission (adversarial)", () => {
	describe("type-admission matrix (real worker-state gate)", () => {
		it("admits Uint8Array — the only view type Buffer.from consumes safely", () => {
			const state = makeState();
			expect(state.validateAudioInput(new Uint8Array(8))).toBe(true);
			expect(state.validateAudioInput(new Uint8Array())).toBe(true);
		});

		it("rejects the F-004 leak shapes: DataView, Int8Array, BigInt64Array, plain array", () => {
			const state = makeState();
			expect(state.validateAudioInput(new DataView(new ArrayBuffer(8)))).toBe(false);
			expect(state.validateAudioInput(new Int8Array(8))).toBe(false);
			expect(state.validateAudioInput(new BigInt64Array(4))).toBe(false);
			expect(state.validateAudioInput([1, 2, 3])).toBe(false);
		});

		it("the IPC registration site gates transcribeAudio on the same admission check", () => {
			expect(INDEX_SOURCE).toContain("if (!workerState.validateAudioInput(audioBuffer)) {");
			expect(INDEX_SOURCE).toContain('return { error: "INVALID_AUDIO" };');
		});
	});

	describe("size cap (module-local in the handler; source-anchored)", () => {
		it("the cap is the shared protocol constant, not a local number", () => {
			expect(INDEX_SOURCE).toContain("const MAX_AUDIO_BUFFER_SIZE = MAX_AUDIO_FRAME_BYTES;");
		});

		it("an oversized buffer is rejected before any spawn side effect", () => {
			expect(INDEX_SOURCE).toContain('return { error: "Audio buffer too large" };');
		});
	});

	describe("WAV magic check (source-anchored)", () => {
		it("the first four bytes must spell RIFF", () => {
			expect(INDEX_SOURCE).toContain("const header = audioBuffer.slice(0, 4);");
			expect(INDEX_SOURCE).toContain('String.fromCharCode(...header) === "RIFF"');
		});

		it("empty input is deliberately NOT rejected (magic absent, zero length)", () => {
			// The length guard keeps a zero-byte buffer on the pipeline; this
			// suite intentionally asserts NO empty-rejection contract.
			expect(INDEX_SOURCE).toContain("if (!isWav && audioBuffer.length > 0) {");
		});

		it("non-WAV non-empty input is rejected with the expected-format error", () => {
			expect(INDEX_SOURCE).toContain('return { error: "Invalid audio format - expected WAV" };');
		});
	});

	describe("no temp WAV file (documented contract)", () => {
		it("the handler documents that no temp WAV is written by the main process", () => {
			expect(INDEX_SOURCE).toContain("No temp WAV is written by the");
			expect(INDEX_SOURCE).toContain("userData/temp_audio is owned (created/swept) by the");
		});
	});
});
