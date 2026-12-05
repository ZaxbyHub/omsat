/**
 * AC7 (issue #65): with `data-visual-freeze` on the document root, the three JS-animated
 * surfaces render one canonical static frame and start no timer: the AudioVisualizer wave at a
 * fixed phase and level (no requestAnimationFrame loop), the RecordButton elapsed label at
 * zero ("00:00", the button's mm:ss format), the LoadingScreen dots at a fixed count.
 *
 * Each surface is also run WITHOUT the attribute under the same clock, which must animate:
 * that control is what makes the frozen assertions mean something (and what turns this file
 * red if the seam is removed).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { AudioVisualizer } from '../src/components/AudioVisualizer';
import { RecordButton } from '../src/components/RecordButton';
import { LoadingScreen } from '../src/components/LoadingScreen';
import { levelAmplitude, quantizeLevel } from '../src/lib/audioLevel';
import { FROZEN_LOADING_DOTS, FROZEN_VISUALIZER, VISUAL_FREEZE_ATTRIBUTE } from '../src/lib/visualFreeze';

const freeze = (on: boolean): void => {
  if (on) document.documentElement.setAttribute(VISUAL_FREEZE_ATTRIBUTE, '');
  else document.documentElement.removeAttribute(VISUAL_FREEZE_ATTRIBUTE);
};

/** A controllable requestAnimationFrame: frames run only when step() is called. */
function fakeRaf() {
  let queue: FrameRequestCallback[] = [];
  const raf = vi.fn((cb: FrameRequestCallback) => {
    queue.push(cb);
    return queue.length;
  });
  vi.stubGlobal('requestAnimationFrame', raf);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  return {
    raf,
    step(frames: number) {
      for (let i = 0; i < frames; i += 1) {
        const run = queue;
        queue = [];
        act(() => run.forEach((cb) => cb(performance.now())));
      }
    },
  };
}

/** The wave AudioVisualizer draws for the canonical frame, from the same constants and helpers
 * (width 200 and height 36 as rendered below; the phase band is 1.2 rad wide). */
function expectedFrozenWave(phaseOffset: number, width = 200, height = 36): string {
  const amplitude = levelAmplitude(quantizeLevel(FROZEN_VISUALIZER.level)) * (height / 2 - 2);
  const phase = Math.floor(FROZEN_VISUALIZER.phase / 1.2) * 1.2;
  const points: string[] = [];
  for (let x = 0; x <= width; x += 2) points.push(`${x},${height / 2 + Math.sin(x * 0.05 + phase + phaseOffset) * amplitude}`);
  return points.join(' ');
}

const polylines = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('polyline')].map((p) => p.getAttribute('points') ?? '');

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  freeze(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AC7: data-visual-freeze renders canonical static output', () => {
  describe('RecordButton elapsed label', () => {
    it('frozen: stays at 00:00 however long the recording runs', () => {
      freeze(true);
      render(<RecordButton recording onClick={() => undefined} />);
      act(() => vi.advanceTimersByTime(65_000));
      expect(screen.getByText('00:00')).toBeInTheDocument();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('control (not frozen): the same clock advances it', () => {
      render(<RecordButton recording onClick={() => undefined} />);
      act(() => vi.advanceTimersByTime(65_000));
      expect(screen.getByText('01:05')).toBeInTheDocument();
    });
  });

  describe('AudioVisualizer wave', () => {
    it('frozen: no animation loop, one fixed non-flat frame whatever the live level', () => {
      freeze(true);
      const raf = fakeRaf();
      const { container, rerender } = render(<AudioVisualizer level={5} isRecording height={36} />);
      raf.step(30);
      const first = polylines(container);
      expect(raf.raf).not.toHaveBeenCalled();
      // Both waves (the canonical level is above the second-wave threshold) and not a flat line.
      expect(first).toHaveLength(2);
      const ys = new Set(first[0].split(' ').map((pt) => pt.split(',')[1]));
      expect(ys.size).toBeGreaterThan(1);
      // ...and it is exactly the FROZEN_VISUALIZER phase/level wave, not merely a static one.
      expect(first).toEqual([expectedFrozenWave(0), expectedFrozenWave(Math.PI / 4)]);
      rerender(<AudioVisualizer level={95} isRecording height={36} />);
      raf.step(30);
      expect(polylines(container)).toEqual(first);
    });

    it('control (not frozen): the loop runs and the wave moves', () => {
      const raf = fakeRaf();
      const { container } = render(<AudioVisualizer level={60} isRecording height={36} />);
      const first = polylines(container);
      raf.step(30);
      expect(raf.raf).toHaveBeenCalled();
      expect(polylines(container)).not.toEqual(first);
    });

    it('frozen but idle: the flat idle line, as unfrozen', () => {
      freeze(true);
      const { container } = render(<AudioVisualizer level={0} isRecording={false} height={36} />);
      const frozen = polylines(container);
      freeze(false);
      const { container: live } = render(<AudioVisualizer level={0} isRecording={false} height={36} />);
      expect(frozen).toEqual(polylines(live));
    });
  });

  describe('LoadingScreen dots', () => {
    it('frozen: a fixed ellipsis and no interval', () => {
      freeze(true);
      render(<LoadingScreen status="loading" message="Loading model" />);
      const heading = screen.getByRole('heading');
      expect(heading).toHaveTextContent(`Starting OMSAT-C${FROZEN_LOADING_DOTS}`);
      for (let i = 0; i < 6; i += 1) {
        act(() => vi.advanceTimersByTime(500));
        expect(heading).toHaveTextContent(`Starting OMSAT-C${FROZEN_LOADING_DOTS}`);
      }
      expect(vi.getTimerCount()).toBe(0);
    });

    it('control (not frozen): the dots cycle', () => {
      render(<LoadingScreen status="loading" message="Loading model" />);
      const seen = new Set<string>();
      for (let i = 0; i < 4; i += 1) {
        seen.add(screen.getByRole('heading').textContent ?? '');
        act(() => vi.advanceTimersByTime(500));
      }
      expect(seen.size).toBe(4);
    });
  });
});
