import { describe, it, expect } from 'vitest';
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
    /** Issue #39 (F-023): unified gate semantics — the strict schema treats
     * every field as optional, so a payload with neither text nor error (but
     * valid optional fields) is ACCEPTED; the pre-fix loose guard's
     * text-or-error requirement disagreed with the schema it was ANDed with. */
    const response = {
      confidence: 0.95,
      latency_ms: 100
    };
    expect(isValidTranscriptionResponse(response)).toBe(true);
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