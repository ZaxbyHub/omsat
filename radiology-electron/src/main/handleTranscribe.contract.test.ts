import { describe, it, expect, vi } from 'vitest';
import { isValidTranscriptionResponse } from '../shared/types';

describe('isValidTranscriptionResponse', () => {
  it('test_valid_response', () => {
    /** Test that a valid response {text: "...", latency_ms: 100} is accepted */
    const validResponse = {
      text: "This is a test transcription",
      latency_ms: 100
    };
    expect(isValidTranscriptionResponse(validResponse)).toBe(true);
  });

  it('test_response_with_error', () => {
    /** Test that a response with error field {error: "...", code: "AUDIO_LOAD_FAILED"} is accepted */
    const responseWithError = {
      error: "Audio file not found",
      code: "AUDIO_LOAD_FAILED"
    };
    expect(isValidTranscriptionResponse(responseWithError)).toBe(true);
  });

  it('test_missing_text_and_error', () => {
    /** Test that a response without text or error fields is rejected */
    const invalidResponse = {
      confidence: 0.95,
      latency_ms: 100
    };
    expect(isValidTranscriptionResponse(invalidResponse)).toBe(false);
  });

  it('test_invalid_confidence', () => {
    /** Test that a response with confidence as string (not number) is rejected */
    const invalidResponse = {
      text: "test",
      confidence: "invalid",
      latency_ms: 100
    };
    expect(isValidTranscriptionResponse(invalidResponse)).toBe(false);
  });

  it('test_invalid_latency_ms', () => {
    /** Test that a response with latency_ms as string (not number) is rejected */
    const invalidResponse = {
      text: "test",
      confidence: 0.95,
      latency_ms: "invalid"
    };
    expect(isValidTranscriptionResponse(invalidResponse)).toBe(false);
  });
});