/**
 * Acceptance check C16 (AC16) — trace 18-renderer-interaction-integrity.
 * Class: DISCRIMINATING (RED at base 1455042) — all four source-scan tests.
 *
 * SOURCE-SCAN of src/renderer/src/hooks/useAudioRecorder.ts asserting the
 * POST-FIX state of the four audio-pipeline decisions:
 *   1. The dead AudioWorklet feature-flag branch is decided and executed —
 *      the `USE_AUDIO_WORKLET = false` constant (a branch that can never
 *      run and is not covered by any test) must be gone.
 *   2. Microphone audio is no longer routed to context.destination — the
 *      raw `connect(context.destination)` wiring (audible mic feedback
 *      path) must be gone (zero-gain sink via another form or worklet-only).
 *   3. WAV encoding is bulk — the per-sample `setInt16` loop pattern must
 *      be gone (bulk conversion via Int16Array).
 *   4. The high-pass cutoff is a setting, not a bare hardcoded literal —
 *      `filter.frequency.value = 100;` must be gone (value from
 *      store/setting; any expression other than the literal 100).
 *
 * Every assertion names the violation it forbids so a failure prints a
 * FAIL line identifying which pipeline decision is still missing.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../src/hooks/useAudioRecorder.ts'),
  'utf-8'
);

describe('C16 (AC16): audio pipeline decisions in useAudioRecorder.ts (source-scan)', () => {
  it('test_worklet_dead_branch_decided_and_executed', () => {
    expect(
      src.match(/USE_AUDIO_WORKLET\s*=\s*false/),
      'C16: FAIL(1) audio-worklet decision — the dead `USE_AUDIO_WORKLET = false` feature flag must be gone (enable-or-delete decided and executed); it is still present at base'
    ).toBeNull();
  });

  it('test_mic_not_routed_to_context_destination', () => {
    expect(
      src.includes('connect(context.destination)'),
      'C16: FAIL(2) mic routing — useAudioRecorder must not contain `connect(context.destination)` (mic audio must not be routed to the output; zero-gain sink or worklet-only path required); the raw wiring is still present at base'
    ).toBe(false);
  });

  it('test_wav_encode_is_bulk_not_per_sample', () => {
    expect(
      src.includes('for (let i = 0; i < input.length; i++, offset += 2)'),
      'C16: FAIL(3) bulk encode — the per-sample `setInt16` loop pattern `for (let i = 0; i < input.length; i++, offset += 2)` must be gone (bulk conversion via Int16Array); it is still present at base'
    ).toBe(false);
  });

  it('test_highpass_cutoff_is_a_setting_not_a_literal', () => {
    expect(
      src.match(/filter\.frequency\.value\s*=\s*100\s*;/),
      'C16: FAIL(4) high-pass setting — `filter.frequency.value = 100;` must be gone (the cutoff must come from a persisted store/setting, defaulting to 100 Hz — any expression other than the bare literal); the hardcoded literal is still present at base'
    ).toBeNull();
  });
});
