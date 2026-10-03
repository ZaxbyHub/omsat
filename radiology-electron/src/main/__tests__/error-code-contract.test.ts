/**
 * Error-code contract (issue #39, trace wsk-pr2): a single TranscriptionErrorCode
 * source of truth shared by TS and Python, enforced by the zod schema with a
 * named skew hatch, and one unified response gate.
 *
 * Authored acceptance checks. F-IDs pinned per test (AC4 groundwork):
 * F-019, F-023, F-167, F-170 (gate/schema disagreement + double validation),
 * F-088's protocol half (code plumbing across the boundary).
 *
 * Contract being authored (NEW-SURFACE, absent at base):
 * - src/shared/error-codes.ts exports:
 *     TRANSCRIPTION_ERROR_CODES: readonly string[] — the union of the 15
 *       codes the Python worker emits and the 5 codes the TS side synthesizes
 *     isTranscriptionErrorCode(code: unknown): boolean
 * - TranscriptionResponseSchema's `code` field is built on z.enum over those
 *   codes (possibly unioned with an explicit skew passthrough so an unknown
 *   code from a newer worker still parses — skew must never kill traffic,
 *   only warn).
 * - The loose guard isValidTranscriptionResponse (src/shared/types.ts) and
 *   the strict schema AGREE on every payload: strict wins.
 * - index.ts keeps the validateTranscriptionEnvelope gate name wired at both
 *   call sites, but its body is a single unified gate (no AND-of-two-gates).
 *
 * This file imports only Electron-free modules (src/shared/*,
 * src/main/protocol-reader.ts) plus static-source reads of index.ts and the
 * python worker.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { z } from "zod";
import { TranscriptionResponseSchema } from "../protocol-reader";
import { isValidTranscriptionResponse } from "../../shared/types";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/

function readSource(rel: string): string {
	return readFileSync(join(APP_ROOT, rel), "utf8");
}

/** The 15 codes the Python worker actually emits (verified at base). */
const WORKER_CODES = [
	"AUDIO_FRAME_SHORT_READ",
	"AUDIO_FRAME_TOO_LARGE",
	"AUDIO_LOAD_FAILED",
	"FATAL_ERROR",
	"FILE_NOT_FOUND",
	"INVALID_ACTION",
	"INVALID_AUDIO_FRAME",
	"INVALID_AUDIO_PATH",
	"INVALID_ENVELOPE",
	"INVALID_REQUEST_FORMAT",
	"INFERENCE_FAILED",
	"MODEL_LOAD_FAILED",
	"PATH_OUTSIDE_SANDBOX",
	"REQUEST_TOO_LARGE",
	"WORKER_CRASH",
] as const;

/** Codes the TS side synthesizes itself (never emitted by the worker). */
const TS_SYNTHESIZED_CODES = [
	"WORKER_EXITED", // protocol-reader failAll (worker death)
	"INTERNAL_ERROR", // index.ts error boundary
	"WORKER_STARTUP_TIMEOUT", // index.ts startup race
	"BUSY_TRY_LATER", // index.ts in-flight saturation
	"INVALID_AUDIO", // index.ts pre-spawn validation
] as const;

describe("shared error-code source of truth (F-019/F-023/F-167/F-170)", () => {
	it("src/shared/error-codes.ts exists and carries the full 20-code union", async () => {
		// NEW-SURFACE: the module does not exist on the unfixed tree.
		const mod = await import("../../shared/error-codes");
		const list = mod.TRANSCRIPTION_ERROR_CODES as readonly unknown[];
		expect(Array.isArray(list)).toBe(true);
		const codes = new Set(list.map((c) => String(c)));
		for (const c of WORKER_CODES) {
			expect(
				codes.has(c),
				`worker code ${c} missing from TRANSCRIPTION_ERROR_CODES`,
			).toBe(true);
		}
		for (const c of TS_SYNTHESIZED_CODES) {
			expect(
				codes.has(c),
				`TS-synthesized code ${c} missing from TRANSCRIPTION_ERROR_CODES`,
			).toBe(true);
		}
		expect(typeof mod.isTranscriptionErrorCode).toBe("function");
		expect(mod.isTranscriptionErrorCode("INFERENCE_FAILED")).toBe(true);
		expect(mod.isTranscriptionErrorCode(undefined)).toBe(false);
	});

	it("the python worker still emits every one of the 15 worker codes", () => {
		// PRESERVING mirror: python/inference_worker.py must reference each
		// code as a literal — the shared enum must never drift from reality.
		const py = readSource("python/inference_worker.py");
		for (const c of WORKER_CODES) {
			expect(py.includes(`"${c}"`), `worker no longer emits ${c}`).toBe(true);
		}
	});
});

describe("schema enforces the enum with a skew hatch (F-019/F-088)", () => {
	/** Recursively collect ZodEnum option sets under a validator. */
	function collectEnumOptions(
		v: unknown,
		out: string[][],
		depth = 0,
	): void {
		if (!v || typeof v !== "object" || depth > 8) return;
		if (v instanceof z.ZodEnum) {
			const anyEnum = v as unknown as {
				options?: readonly unknown[];
				def?: { values?: readonly unknown[] };
			};
			const opts = anyEnum.options ?? anyEnum.def?.values ?? [];
			out.push(opts.map((o) => String(o)));
			return;
		}
		const anyV = v as {
			unwrap?: () => unknown;
			options?: readonly unknown[];
			_def?: { innerType?: unknown };
		};
		if (typeof anyV.unwrap === "function") {
			try {
				collectEnumOptions(anyV.unwrap(), out, depth + 1);
			} catch {
				/* validator without a single inner type */
			}
		}
		if (Array.isArray(anyV.options)) {
			for (const o of anyV.options) collectEnumOptions(o, out, depth + 1);
		}
		if (anyV._def?.innerType) {
			collectEnumOptions(anyV._def.innerType, out, depth + 1);
		}
	}

	it("TranscriptionResponseSchema.code is a zod enum over the shared codes", () => {
		// DISCRIMINATING: at base code is z.string().optional() — no ZodEnum
		// is reachable from the code field, so this fails for the right
		// reason (the enum is not enforced at all). Deliberately does NOT
		// import the shared module: the comparison uses the worker/side lists
		// hardcoded above, which the shared enum must reproduce.
		const enumSets: string[][] = [];
		collectEnumOptions(TranscriptionResponseSchema.shape.code, enumSets);
		expect(
			enumSets.length,
			"TranscriptionResponseSchema.code is not built on a zod enum " +
				"(no ZodEnum reachable from the code field)",
		).toBeGreaterThan(0);
		const allowed = new Set<string>([
			...WORKER_CODES,
			...TS_SYNTHESIZED_CODES,
		]);
		const merged = new Set(enumSets.flat());
		for (const c of WORKER_CODES) {
			expect(
				merged.has(c),
				`worker code ${c} not accepted by the schema's code enum`,
			).toBe(true);
		}
		for (const c of merged) {
			expect(
				allowed.has(c),
				`schema enum contains ${c}, which neither the worker emits nor TS synthesizes`,
			).toBe(true);
		}
	});

	it("unknown codes parse through the named skew hatch (version skew must not kill traffic)", async () => {
		// Skew hatch: a code from a NEWER worker must still safeParse — the
		// enum flags drift (isTranscriptionErrorCode === false), it must not
		// reject a settled transcription.
		const mod = await import("../../shared/error-codes");
		const result = TranscriptionResponseSchema.safeParse({
			text: "transcribed",
			code: "SOME_FUTURE_WORKER_CODE_V9",
		});
		expect(result.success).toBe(true);
		expect(mod.isTranscriptionErrorCode("SOME_FUTURE_WORKER_CODE_V9")).toBe(
			false,
		);
	});
});

describe("loose/strict gate unification — strict wins (F-019/F-023/F-167)", () => {
	const disagreementInputs: Array<[string, unknown]> = [
		["empty object (no text/error)", {}],
		["unknown extra keys", { text: "ok", surpriseKey: 1 }],
		["code without text/error", { code: "INFERENCE_FAILED" }],
	];

	it("isValidTranscriptionResponse and the zod schema agree on every known disagreement class", () => {
		// DISCRIMINATING: at base the two gates disagree on all three inputs
		// (loose rejects {} and code-without-error that strict accepts; loose
		// accepts extra keys that strict rejects).
		for (const [label, input] of disagreementInputs) {
			const loose = isValidTranscriptionResponse(input);
			const strict = TranscriptionResponseSchema.safeParse(input).success;
			expect(
				loose,
				`gate disagreement on ${label}: loose=${loose} strict=${strict}`,
			).toBe(strict);
		}
	});

	it("a known-good payload passes both gates (sanity, PRESERVING)", () => {
		const good = { text: "hello", confidence: 0.9, backend: "sherpa" };
		expect(isValidTranscriptionResponse(good)).toBe(true);
		expect(TranscriptionResponseSchema.safeParse(good).success).toBe(true);
	});

	it("the unified gate stays strict: unknown extra keys are rejected", () => {
		const withExtra = { text: "ok", rogue_field: true };
		expect(TranscriptionResponseSchema.safeParse(withExtra).success).toBe(
			false,
		);
	});
});

describe("index.ts wires the unified gate (F-170)", () => {
	const index = readSource("src/main/index.ts");

	it("validateTranscriptionEnvelope remains the gate at both call sites (PRESERVING wiring)", () => {
		const uses = index.split("validateTranscriptionEnvelope").length - 1;
		expect(uses).toBeGreaterThanOrEqual(3); // definition + dispatch validate + post-promise re-check
		expect(index.includes("validate: validateTranscriptionEnvelope")).toBe(
			true,
		);
	});

	it("the gate body is ONE unified gate, not the AND of loose+strict", () => {
		// DISCRIMINATING: at base the body runs the loose guard and then the
		// strict schema and ANDs the two verdicts — the exact double-gate the
		// audit flags. Post-fix the body must consult a single gate.
		const m = /function validateTranscriptionEnvelope\b[\s\S]*?\n\}/.exec(index);
		expect(m, "validateTranscriptionEnvelope not found in index.ts").not.toBeNull();
		const body = m![0];
		const gateRefs = [
			"isValidTranscriptionResponse",
			"TranscriptionResponseSchema",
		].filter((ref) => body.includes(ref));
		expect(
			gateRefs.length,
			`gate body references both gates (${gateRefs.join(" AND ")}) — must be a single unified gate`,
		).toBeLessThan(2);
	});
});
