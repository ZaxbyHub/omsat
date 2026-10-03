import { TranscriptionResponseSchema } from "./transcription-schema";

export interface TranscriptionRequest {
  audio_path: string
}

export interface TranscriptionResponse {
  text?: string
  confidence?: number | null
  latency_ms?: number
  backend?: string
  error?: string
  code?: string
}

export interface BackendInfoResponse {
  runtime: string
  device: string
  model: string
  ready: boolean
}

/**
 * Fast-path type guard for transcription responses (issue #39, F-023): the
 * pre-fix guard checked different things than the strict zod schema (it
 * required text-or-error while the schema accepts an all-optional payload,
 * and it ignored unknown keys the schema's .strict() rejects), so the two
 * gates disagreed and the IPC boundary ANDed them.
 *
 * It now DELEGATES to the same schema implementation — one gate, one verdict,
 * "strict wins" by construction rather than by mirroring. Kept as a function
 * (not a bare re-export) so call sites keep a cheap `obj is` narrowing seam
 * and the agreement stays pinned by error-code-contract.test.ts.
 */
export function isValidTranscriptionResponse(obj: unknown): obj is TranscriptionResponse {
  return TranscriptionResponseSchema.safeParse(obj).success
}
