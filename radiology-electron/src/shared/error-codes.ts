/**
 * Transcription error-code vocabulary shared across the wire (issue #39,
 * F-019): the union of the codes the Python worker emits and the codes the
 * Electron main process synthesizes itself.
 *
 * Single source of truth: this module. The Python worker mirrors it as the
 * TRANSCRIPTION_ERROR_CODES frozenset (python/inference_worker.py, next to
 * the protocol section — same pattern as _MAX_AUDIO_FRAME_BYTES in
 * src/shared/protocol-limits.ts). Known limitation (impl-review r1,
 * disclosed in the trace): the frozen mirror test scans the worker source
 * for the literals anywhere (the frozenset itself satisfies it), so the
 * frozenset — not that scan — is the load-bearing python-side mirror;
 * emit-site drift between the two is caught by review and CI's full-suite
 * contract tests, not by an automated set-equality pin.
 */

/** The 15 codes the Python worker emits on the wire. */
export const WORKER_EMITTED_ERROR_CODES = [
	"AUDIO_FRAME_SHORT_READ",
	"AUDIO_FRAME_TOO_LARGE",
	"AUDIO_LOAD_FAILED",
	"FATAL_ERROR",
	"FILE_NOT_FOUND",
	"INFERENCE_FAILED",
	"INVALID_ACTION",
	"INVALID_AUDIO_FRAME",
	"INVALID_AUDIO_PATH",
	"INVALID_ENVELOPE",
	"INVALID_REQUEST_FORMAT",
	"MODEL_LOAD_FAILED",
	"PATH_OUTSIDE_SANDBOX",
	"REQUEST_TOO_LARGE",
	"WORKER_CRASH",
] as const;

/** Codes the TS side synthesizes itself (never emitted by the worker). */
export const TS_SYNTHESIZED_ERROR_CODES = [
	"WORKER_EXITED", // protocol-reader failAll (worker death)
	"INTERNAL_ERROR", // index.ts error boundary
	"WORKER_STARTUP_TIMEOUT", // index.ts startup race
	"BUSY_TRY_LATER", // index.ts in-flight saturation
	"INVALID_AUDIO", // index.ts pre-spawn validation
] as const;

/** The full wire vocabulary — worker-emitted plus TS-synthesized codes. */
export const TRANSCRIPTION_ERROR_CODES: readonly string[] = [
	...WORKER_EMITTED_ERROR_CODES,
	...TS_SYNTHESIZED_ERROR_CODES,
];

export function isTranscriptionErrorCode(code: unknown): boolean {
	return (
		typeof code === "string" &&
		TRANSCRIPTION_ERROR_CODES.includes(code as string)
	);
}
