/**
 * Acceptance check C6 — live decoding cadence (originally trace
 * 18-renderer-interaction-integrity, issue #18, F-058; rewritten for
 * overlapping-window decoding).
 *
 * The original contract pinned the 8-second chunk cadence (buffer capacity
 * derived from CHUNK_DURATION_MS, capacity flush stamping the timer). The
 * recorder now decodes overlapping windows (src/renderer/src/lib/
 * windowScheduler.ts): 20 s of audio every 18 s, counted in samples. The
 * same three concerns are pinned in their new form:
 *  (1) the documented cadence is the real cadence: 20 s windows, 18 s stride,
 *      and the owned spans of consecutive windows tile the audio exactly;
 *  (2) the buffer cannot grow without bound: it never holds more than one
 *      window, however much audio arrives in one callback;
 *  (3) the hook drives its submissions from the scheduler, with no leftover
 *      wall-clock chunk timer (CHUNK_DURATION_MS / lastChunkTimeRef) that
 *      could cut audio on a different schedule.
 */
import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WindowScheduler,
  SAMPLE_RATE,
  WINDOW_SECONDS,
  STRIDE_SECONDS,
} from '../src/lib/windowScheduler';

const HOOK = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../src/hooks/useAudioRecorder.ts'),
  'utf-8'
);

test('cadence: 20 s windows every 18 s whose owned spans tile the audio', () => {
  expect(WINDOW_SECONDS).toBe(20);
  expect(STRIDE_SECONDS).toBe(18);
  const s = new WindowScheduler();
  const requests = s.push(new Float32Array(100 * SAMPLE_RATE));
  const last = s.finish();
  const all = last ? [...requests, last] : requests;
  let covered = 0;
  all.forEach((r, k) => {
    const start = k * STRIDE_SECONDS;
    const from = start + r.keep.keepFromS;
    const to = r.keep.keepToS === null ? start + r.samples.length / SAMPLE_RATE : start + r.keep.keepToS;
    expect(from, `window ${k} must start owning where window ${k - 1} stopped`).toBeCloseTo(covered);
    covered = to;
  });
  expect(covered).toBeCloseTo(100);
});

test('the buffer never holds more than one window', () => {
  const s = new WindowScheduler();
  for (const size of [4096, 16000 * 7, 16000 * 45, 1]) {
    s.push(new Float32Array(size));
    expect(s.pendingSeconds).toBeLessThan(WINDOW_SECONDS);
  }
});

test('the hook schedules from WindowScheduler, with no wall-clock chunk timer left', () => {
  expect(HOOK).toMatch(/schedulerRef\.current\.push\(/);
  expect(HOOK).toMatch(/new WindowScheduler\(\)/);
  expect(HOOK).not.toMatch(/CHUNK_DURATION_MS|lastChunkTimeRef|MAX_AUDIO_BUFFER/);
});
