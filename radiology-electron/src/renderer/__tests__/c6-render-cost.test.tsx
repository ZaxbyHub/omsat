/**
 * Acceptance check C6 (AC6) — class NEW-SURFACE.
 *
 * Imports { quantizeLevel, levelAmplitude } from ../src/lib/audioLevel —
 * that module does NOT exist at base, so this file fails at import
 * resolution (the expected NEW-SURFACE base error).
 *
 * Post-fix contract:
 *   - quantizeLevel maps the raw 0-255 analyser level into 8 bands
 *     (32-wide, floor semantics): raw values inside one band quantize to one
 *     value; the mapping is monotone non-decreasing and stays within [0,255].
 *   - levelAmplitude is the /255-bounded normalized amplitude: 0..1
 *     (the old /100 behavior would exceed 1 at level 255).
 *   - the REAL AudioVisualizer keeps a byte-identical polyline points string
 *     across renders whose levels quantize to the same band (memoization
 *     holds under in-band noise).
 * Every expect() failure message starts with the unique prefix `C6:`.
 */
import React, { Profiler } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { quantizeLevel, levelAmplitude } from '../src/lib/audioLevel';
import { AudioVisualizer } from '../src/components/AudioVisualizer';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe('C6 (AC6): quantized audio level + bounded amplitude + memoized wave path', () => {
  beforeEach(() => {
    // jsdom ships no ResizeObserver; the fixed AudioVisualizer needs one.
    (window as any).ResizeObserver = (window as any).ResizeObserver || ResizeObserverStub;
  });

  it('quantizeLevel maps raw levels within one 8-band bucket to one value', () => {
    const pairs: Array<[number, number]> = [
      [200, 215],
      [33, 40],
      [240, 255],
    ];
    for (const [a, b] of pairs) {
      expect(
        quantizeLevel(a) === quantizeLevel(b),
        `C6: quantizeLevel(${a}) and quantizeLevel(${b}) sit inside one 8-band bucket (32-wide, floor semantics) and must quantize identically`
      ).toBe(true);
    }
  });

  it('quantizeLevel is monotone non-decreasing across 0-255 and stays in range', () => {
    const samples = [0, 31, 32, 63, 64, 95, 96, 127, 128, 159, 160, 191, 192, 223, 224, 255];
    let prev = quantizeLevel(samples[0]);
    expect(prev >= 0 && prev <= 255, 'C6: quantizeLevel output must stay within 0..255').toBe(true);
    for (const s of samples.slice(1)) {
      const q = quantizeLevel(s);
      expect(q >= 0 && q <= 255, `C6: quantizeLevel(${s}) output must stay within 0..255`).toBe(true);
      expect(
        q >= prev,
        `C6: quantizeLevel must be monotone non-decreasing across bands (quantizeLevel(${s}) dropped below the previous band)`
      ).toBe(true);
      prev = q;
    }
  });

  it('levelAmplitude is bounded by /255 scaling', () => {
    expect(
      levelAmplitude(255) <= 1,
      'C6: levelAmplitude(255) must be <= 1 (the old /100 scaling would overshoot past 1)'
    ).toBe(true);
    expect(levelAmplitude(0) >= 0, 'C6: levelAmplitude(0) must be >= 0').toBe(true);
    expect(
      levelAmplitude(128) < levelAmplitude(255),
      'C6: levelAmplitude must increase with the raw level (levelAmplitude(128) must be < levelAmplitude(255))'
    ).toBe(true);
    const height = 36;
    expect(
      levelAmplitude(255) * (height / 2 - 2) <= height / 2 - 2,
      'C6: levelAmplitude(255) scaled by the half-height bound must not exceed half-height minus 2 for height 36'
    ).toBe(true);
  });

  it('AudioVisualizer keeps identical polyline points for in-band level noise', () => {
    const onRender = vi.fn();
    const { rerender } = render(
      <Profiler id="c6-viz" onRender={onRender}>
        <AudioVisualizer level={200} isRecording height={36} width={400} />
      </Profiler>
    );
    const first = document.querySelector('polyline')?.getAttribute('points') ?? null;
    rerender(
      <Profiler id="c6-viz" onRender={onRender}>
        <AudioVisualizer level={215} isRecording height={36} width={400} />
      </Profiler>
    );
    const second = document.querySelector('polyline')?.getAttribute('points') ?? null;
    expect(
      first !== null && second !== null,
      'C6: AudioVisualizer must render a polyline carrying a points attribute'
    ).toBe(true);
    expect(
      first === second,
      'C6: polyline points must stay byte-identical across rerenders whose levels quantize to the same band (memoization holds)'
    ).toBe(true);
  });
});
