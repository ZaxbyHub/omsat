export interface TranscriptionRequest {
  audio_path: string
  decoding_config?: {
    num_beams?: number
  }
}

export interface TranscriptionResponse {
  text?: string
  confidence?: number
  latency_ms?: number
  error?: string
  code?: string
}

export interface BackendInfoResponse {
  runtime: string
  device: string
  model: string
  ready: boolean
}