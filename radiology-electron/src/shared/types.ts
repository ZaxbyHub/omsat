export interface TranscriptionRequest {
  audio_path: string
  decoding_config?: {
    num_beams?: number
  }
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

export function isValidTranscriptionResponse(obj: unknown): obj is TranscriptionResponse {
  if (typeof obj !== 'object' || obj === null) return false
  const response = obj as Record<string, unknown>
  // Check that response has either error or text (or both)
  const hasText = typeof response.text === 'string'
  const hasError = typeof response.error === 'string'
  const hasCode = response.code === undefined || typeof response.code === 'string'
  const hasConfidence = response.confidence === undefined || response.confidence === null || typeof response.confidence === 'number'
  const hasLatency = response.latency_ms === undefined || typeof response.latency_ms === 'number'
  const hasBackend = response.backend === undefined || typeof response.backend === 'string'
  return (hasError || hasText) && hasCode && hasConfidence && hasLatency && hasBackend
}