// Test driver for the windowed recorder: the schedule is counted in samples,
// so a committed window is reached by delivering 20 s of audio through the
// ScriptProcessor callback, not by moving the clock.
import { SAMPLE_RATE, WINDOW_SECONDS } from '../src/lib/windowScheduler';

const CALLBACK = 4096;

/** Callbacks needed to complete the first window. */
export const FIRST_WINDOW_CALLBACKS = Math.ceil((WINDOW_SECONDS * SAMPLE_RATE) / CALLBACK);

interface FakeProcessor {
  onaudioprocess: null | ((e: unknown) => void);
}

/** Deliver `callbacks` 4096-sample buffers filled with `value`. */
export function feedAudio(processor: FakeProcessor, callbacks: number, value = 0.5): void {
  for (let i = 0; i < callbacks; i++) {
    const data = new Float32Array(CALLBACK).fill(value);
    processor.onaudioprocess!({ inputBuffer: { getChannelData: () => data } });
  }
}

/** Deliver exactly enough audio to commit the first window. */
export function feedFirstWindow(processor: FakeProcessor, value = 0.5): void {
  feedAudio(processor, FIRST_WINDOW_CALLBACKS, value);
}

/** WAV bytes of one full window: 44-byte header + 16-bit samples. */
const FULL_WINDOW_WAV_BYTES = 44 + 2 * WINDOW_SECONDS * SAMPLE_RATE;

/** transcribeAudio calls that were committed full 20 s windows: a numeric
 * keepToS and exactly one window of audio. Drafts and the stop-time final
 * window are shorter and (until 19 s of audio) own to the end. */
export function fullWindowCalls(mock: { mock: { calls: unknown[][] } }): unknown[][] {
  return mock.mock.calls.filter((c) => {
    const wav = c[0] as { length?: number } | undefined;
    const keep = c[1] as { keepToS?: unknown } | undefined;
    return typeof keep?.keepToS === 'number' && wav?.length === FULL_WINDOW_WAV_BYTES;
  });
}

/** transcribeAudio calls that were drafts or final windows (own to the end). */
export function openEndedCalls(mock: { mock: { calls: unknown[][] } }): unknown[][] {
  return mock.mock.calls.filter((c) => {
    const keep = c[1] as { keepToS?: number | null } | undefined;
    return keep !== undefined && keep.keepToS === null;
  });
}
