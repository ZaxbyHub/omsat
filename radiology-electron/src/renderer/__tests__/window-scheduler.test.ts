import { describe, it, expect } from 'vitest';
import {
  WindowScheduler,
  hasSpeech,
  type WindowRequest,
  SAMPLE_RATE,
  WINDOW_SECONDS,
  STRIDE_SECONDS,
  DRAFT_INTERVAL_SECONDS,
} from '../src/lib/windowScheduler';

const SR = SAMPLE_RATE;

/** A ramp whose value at sample i is i (so a slice shows its absolute start). */
function ramp(start: number, n: number): Float32Array {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = start + i;
  return a;
}

/** Push `seconds` of ramp audio in 4096-sample callbacks; collect requests. */
function feed(s: WindowScheduler, from: number, seconds: number) {
  const out: WindowRequest[] = [];
  const end = from + Math.round(seconds * SR);
  for (let i = from; i < end; i += 4096) out.push(...s.push(ramp(i, Math.min(4096, end - i))));
  return { out, next: end };
}

describe('WindowScheduler', () => {
  it('uses 20 s windows every 18 s', () => {
    expect(WINDOW_SECONDS).toBe(20);
    expect(STRIDE_SECONDS).toBe(18);
  });

  it('emits nothing before a full window', () => {
    const s = new WindowScheduler();
    expect(feed(s, 0, 19.9).out).toEqual([]);
  });

  it('emits overlapping windows whose owned spans tile the audio', () => {
    const s = new WindowScheduler();
    const { out } = feed(s, 0, 60);
    expect(out.map((r) => r.index)).toEqual([0, 1, 2]);
    // Window k starts at 18k s and holds 20 s.
    out.forEach((r, k) => {
      expect(r.samples.length).toBe(20 * SR);
      expect(r.samples[0]).toBe(18 * k * SR);
    });
    // Owned spans in absolute seconds: [0,19) [19,37) [37,55)
    const spans = out.map((r, k) => [18 * k + r.keep.keepFromS, 18 * k + (r.keep.keepToS ?? Infinity)]);
    expect(spans).toEqual([[0, 19], [19, 37], [37, 55]]);
  });

  it('handles one push larger than several windows', () => {
    const s = new WindowScheduler();
    const out = s.push(ramp(0, 40 * SR));
    expect(out.map((r) => r.samples[0])).toEqual([0, 18 * SR]);
    expect(s.pendingSeconds).toBeCloseTo(40 - 36);
  });

  it('finish() owns the rest of the audio from where the last window stopped', () => {
    const s = new WindowScheduler();
    const { out, next } = feed(s, 0, 25);
    const last = s.finish()!;
    expect(out).toHaveLength(1);
    expect(last.index).toBe(1);
    expect(last.samples[0]).toBe(18 * SR);
    expect(last.samples.length).toBe(next - 18 * SR);
    expect(last.keep).toEqual({ keepFromS: 1, keepToS: null });
    // and nothing after
    expect(s.push(ramp(0, 4096))).toEqual([]);
    expect(s.finish()).toBeNull();
  });

  it('a recording shorter than a window is one window owning everything', () => {
    const s = new WindowScheduler();
    feed(s, 0, 5);
    const last = s.finish()!;
    expect(last.index).toBe(0);
    expect(last.keep).toEqual({ keepFromS: 0, keepToS: null });
    expect(last.samples.length).toBe(5 * SR);
  });

  it('finish() returns null only when there is no audio', () => {
    expect(new WindowScheduler().finish()).toBeNull();
  });

  it('a recording ending exactly on a window still sends the unowned last second', () => {
    const t = new WindowScheduler();
    t.push(ramp(0, 20 * SR)); // window 0 owns [0,19); [19,20) is still unowned
    const last = t.finish()!;
    expect(last.samples[0]).toBe(18 * SR);
    expect(last.keep).toEqual({ keepFromS: 1, keepToS: null });
  });

  it('drafts are due every 6 s of audio and cover the pending window', () => {
    const s = new WindowScheduler();
    feed(s, 0, DRAFT_INTERVAL_SECONDS - 0.5);
    expect(s.draftDue()).toBe(false);
    feed(s, Math.round((DRAFT_INTERVAL_SECONDS - 0.5) * SR), 1);
    expect(s.draftDue()).toBe(true);
    const d = s.draft()!;
    expect(d.kind).toBe('draft');
    expect(d.index).toBe(0);
    expect(d.keep).toEqual({ keepFromS: 0, keepToS: null });
    expect(d.samples[0]).toBe(0);
    expect(s.draftDue()).toBe(false); // interval restarted
  });

  it('after a commit a draft waits for enough new owned audio, then is due at once', () => {
    const s = new WindowScheduler();
    const { next } = feed(s, 0, 20);
    expect(s.commitCount).toBe(1);
    // Pending window holds the 2 s overlap; owned from 1 s: 1 s owned < 1.5 s.
    expect(s.draftDue()).toBe(false);
    expect(s.draft()).toBeNull();
    feed(s, next, 0.6);
    expect(s.draftDue()).toBe(true);
    const d = s.draft()!;
    expect(d.index).toBe(1);
    expect(d.keep.keepFromS).toBe(1);
    expect(d.samples[0]).toBe(18 * SR);
  });

  it('a request holds a copy, not a view of the live buffer', () => {
    const s = new WindowScheduler();
    const first = s.push(ramp(0, 20 * SR))[0];
    s.push(ramp(20 * SR, 4096));
    expect(first.samples[0]).toBe(0);
    expect(first.samples[2 * SR]).toBe(2 * SR);
  });
});

describe('hasSpeech', () => {
  const quiet = (n: number) => new Float32Array(n);
  it('finds a short loud burst in a long quiet owned span', () => {
    const a = quiet(20 * SR);
    a.fill(0.5, 10 * SR, 10 * SR + 4000);
    expect(hasSpeech(a, { keepFromS: 1, keepToS: 19 }, 0.01)).toBe(true);
  });
  it('ignores sound outside the owned span', () => {
    const a = quiet(20 * SR);
    a.fill(0.5, 0, SR / 2); // in the first second, not owned
    a.fill(0.5, 19.5 * SR, 20 * SR); // after keepTo
    expect(hasSpeech(a, { keepFromS: 1, keepToS: 19 }, 0.01)).toBe(false);
  });
  it('silence is not speech', () => {
    expect(hasSpeech(quiet(5 * SR), { keepFromS: 0, keepToS: null }, 0.01)).toBe(false);
  });
});

describe('WindowScheduler.markClear (New Session mid-recording)', () => {
  it('the pending window stops owning audio captured before the clear', () => {
    const s = new WindowScheduler();
    feed(s, 0, 10); // 10 s before the clear
    s.markClear();
    const { out } = feed(s, Math.round(10 * SR), 10.5);
    expect(out).toHaveLength(1);
    expect(out[0].keep.keepFromS).toBeCloseTo(10, 1);
    expect(out[0].keep.keepToS).toBe(19);
  });

  it('a clear inside the next window carries over the shift', () => {
    const s = new WindowScheduler();
    const { next } = feed(s, 0, 19.5);
    s.markClear(); // at 19.5 s: window 0 owns nothing after it; window 1 from 1.5 s
    const { out } = feed(s, next, 20);
    // window 0 owned [19.5, 19) -> empty, never sent; window 1 owns from 1.5 s
    expect(out.map((r) => r.index)).toEqual([1]);
    expect(out[0].keep.keepFromS).toBeCloseTo(1.5, 1);
    expect(s.commitCount).toBe(2);
  });

  it('a clear in the overlap-free part of the next window does not affect later windows', () => {
    const s = new WindowScheduler();
    feed(s, 0, 5);
    s.markClear();
    const { out } = feed(s, Math.round(5 * SR), 40);
    expect(out[0].keep.keepFromS).toBeCloseTo(5, 1);
    expect(out[1].keep.keepFromS).toBe(1);
  });

  it('drafts and the final window honour the clear', () => {
    const s = new WindowScheduler();
    feed(s, 0, 8);
    s.markClear();
    expect(s.draft()).toBeNull(); // nothing owned yet
    feed(s, Math.round(8 * SR), 2);
    const d = s.draft()!;
    expect(d.keep.keepFromS).toBeCloseTo(8, 1);
    expect(s.finish()!.keep.keepFromS).toBeCloseTo(8, 1);
  });

  it('a clear with nothing spoken after it sends no final window', () => {
    const s = new WindowScheduler();
    feed(s, 0, 8);
    s.markClear();
    expect(s.finish()).toBeNull();
  });
});

describe('draft ownership boundary', () => {
  it('a draft never owns words past 19 s, which belong to the next window', () => {
    const s = new WindowScheduler();
    feed(s, 0, 19.5); // pending window holds 19.5 s, not yet a full window
    const d = s.draft()!;
    expect(d.keep).toEqual({ keepFromS: 0, keepToS: 19 });
  });

  it('a draft with no audio past 19 s stays open-ended', () => {
    const s = new WindowScheduler();
    feed(s, 0, 7);
    expect(s.draft()!.keep).toEqual({ keepFromS: 0, keepToS: null });
  });
});

// python/test_real_model_smoke.py replays a recording to the real worker in
// the windows this scheduler produces, from a hand-written mirror of it
// (schedule_windows). Both sides pin the same tuples for the same recording
// lengths, so a change to the windowing here fails this test until the
// smoke's mirror is updated with it.
describe('WindowScheduler matches the real-model smoke mirror', () => {
  /** (startSample, endSample, keepFromS, keepToS) for each commit window. */
  function schedule(totalSamples: number): Array<[number, number, number, number | null]> {
    const s = new WindowScheduler();
    const requests: WindowRequest[] = [...s.push(ramp(0, totalSamples))];
    const last = s.finish();
    if (last) requests.push(last);
    return requests.map((r) => {
      const start = r.samples[0];
      return [start, start + r.samples.length, r.keep.keepFromS, r.keep.keepToS];
    });
  }

  it('the 43.8 s smoke recording is three windows', () => {
    expect(schedule(700800)).toEqual([
      [0, 320000, 0, 19],
      [288000, 608000, 1, 19],
      [576000, 700800, 1, null],
    ]);
  });

  it('a recording shorter than one window is one final window', () => {
    expect(schedule(80000)).toEqual([[0, 80000, 0, null]]);
  });
});
