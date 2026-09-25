/**
 * Acceptance check C17 (AC17) — trace 18-renderer-interaction-integrity.
 * Class: DISCRIMINATING (RED at base 1455042) — all three tests.
 *
 * SOURCE-SCAN + contract on src/renderer/src/hooks/useAudioRecorder.ts:
 * the AudioContext is constructed with { sampleRate: 16000 }, but the
 * browser may silently create a context at its hardware rate; the code
 * never reads `context.sampleRate` back (0 occurrences at base), so a
 * 44.1/48 kHz context would be encoded as a mis-headered "16 kHz" WAV.
 *
 * Post-fix contract (A-recorder-026):
 *   1. `context.sampleRate` is read after construction.
 *   2. That check fails closed — a `throw` or `setError` within 15 lines
 *      of the read (surfaced error, not a mis-headered WAV).
 *   3. The encode call uses the CONTEXT's rate or the now-checked
 *      constant rather than a disconnected literal.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../src/hooks/useAudioRecorder.ts'),
  'utf-8'
);

describe('C17 (AC17): post-construction sample-rate guard in useAudioRecorder.ts (source-scan)', () => {
  it('test_context_sample_rate_is_read_after_construction', () => {
    expect(
      /context\.sampleRate/.test(src),
      'C17: FAIL(1) sample-rate guard — the file must read context.sampleRate after construction (A-recorder-026); at base it appears 0 times, so a hardware-rate context is encoded as a mis-headered 16 kHz WAV'
    ).toBe(true);
  });

  it('test_sample_rate_guard_fails_closed_nearby', () => {
    const lines = src.split('\n');
    let failClosedWindowFound = false;
    lines.forEach((line, index) => {
      if (/context\.sampleRate/.test(line)) {
        const following = lines.slice(index, index + 16).join('\n');
        if (/throw\b|setError\(/.test(following)) {
          failClosedWindowFound = true;
        }
      }
    });
    expect(
      failClosedWindowFound,
      'C17: FAIL(2) fail-closed — a context.sampleRate mismatch must fail closed (throw or setError) within 15 lines of the check; no such branch exists at base'
    ).toBe(true);
  });

  it('test_encode_uses_the_context_rate_or_checked_constant', () => {
    const guardPresent = /context\.sampleRate/.test(src);
    const encodeUsesRateOrCheckedConstant = /encodeWAV\([^)]*(sampleRate|16000)/i.test(src);
    expect(
      guardPresent && encodeUsesRateOrCheckedConstant,
      'C17: FAIL(3) encode rate — encodeWAV must be called with the context sampleRate (or the constant once it is actually checked by the guard), not a disconnected literal; at base encodeWAV(fullBuffer, 16000) is called while the context rate is never verified'
    ).toBe(true);
  });
});
