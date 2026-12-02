/**
 * The strict transcription-response schema (issue #12 origin; issue #39 moved
 * it from protocol-reader.ts into shared/ so the loose type-guard in
 * shared/types.ts can delegate to the SAME implementation — one gate, one
 * verdict, "strict wins" by construction instead of by mirroring).
 *
 * The `code` field is a zod enum over TRANSCRIPTION_ERROR_CODES (F-019)
 * unioned with a NAMED SKEW HATCH: the bare z.string() arm lets a code from a
 * NEWER worker still parse (version skew must never kill traffic — skew is
 * flagged by isTranscriptionErrorCode(...) === false, never by rejection).
 */

import { z } from "zod";

import { TRANSCRIPTION_ERROR_CODES } from "./error-codes";

export const TranscriptionResponseSchema = z
	.object({
		text: z.string().optional(),
		confidence: z.number().nullable().optional(),
		latency_ms: z.number().optional(),
		backend: z.string().optional(),
		error: z.string().optional(),
		// F-019: enum-enforced vocabulary + named skew passthrough (the
		// z.string() arm above the enum is deliberate — see module doc).
		code: z.enum(TRANSCRIPTION_ERROR_CODES as [string, ...string[]])
			.or(z.string())
			.optional(),
		// create_error_response (inference_worker.py) always attaches error_type
		// to transcription failures — reject nothing real.
		error_type: z.string().optional(),
		// Overlapping-window requests: the last unit the window kept (a
		// normalized key and its start in the window's seconds), passed back
		// with the next window so a word both windows own at the seam is
		// emitted once.
		tail: z
			.object({ text: z.string().max(200), start_s: z.number() })
			.strict()
			.optional(),
	})
	.strict();
