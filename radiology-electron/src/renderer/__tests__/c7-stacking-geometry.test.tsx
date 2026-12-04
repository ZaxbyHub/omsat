/**
 * Acceptance check C7 (AC7) — class DISCRIMINATING (RED at base 94d0576).
 *
 * (1) fs-scan App.tsx (and LoadingScreen.tsx): LoadingScreen on the Lumen
 *     `contained` layer (z-contained) and the record-button wrapper on the
 *     in-page `control` tier (z-control), with the resolved Tailwind z-scale
 *     putting contained strictly above control (issue #64 replaced the
 *     z-[60] / z-50 pair with the Lumen z-contract);
 *     record-button wrapper combines trainingModeEnabled with
 *     pointer-events-none + opacity-50; the visualizer strip uses bottom-24
 *     and the literal bottom-[88px] is gone.
 * (2) fs-scan AudioVisualizer.tsx: mentions ResizeObserver; does NOT contain
 *     preserveAspectRatio="none".
 * (3) Render the REAL LoadingScreen and assert its fixed overlay className
 *     carries z-contained.
 * Every expect() failure message starts with the unique prefix `C7:`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { LoadingScreen } from '../src/components/LoadingScreen';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const zIndex: Record<string, string> = createRequire(import.meta.url)('../../../tailwind.config.js').theme.extend.zIndex;

// jsdom overrides the global URL (base http://localhost:3000), so resolve
// through node:url/node:path instead of `new URL(rel, import.meta.url)`.
const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf-8');

const appSrc = read('../src/App.tsx');
const vizSrc = read('../src/components/AudioVisualizer.tsx');
const loadingSrc = read('../src/components/LoadingScreen.tsx');

describe('C7 (AC7): overlay stacking + visualizer geometry', () => {
  beforeEach(() => {
    (window as any).electronAPI.restartBackend = vi.fn(async () => undefined);
  });

  it('(1) App.tsx source: LoadingScreen above the record button, inert record wrapper, bottom-24 strip', () => {
    expect(
      /\bz-contained\b/.test(loadingSrc),
      'C7: LoadingScreen must render on the Lumen contained layer (z-contained) so it paints above the record button'
    ).toBe(true);
    expect(
      /\bz-control\b/.test(appSrc),
      'C7: the record-button wrapper in App.tsx must sit on the in-page control tier (z-control)'
    ).toBe(true);
    expect(
      Number(zIndex.contained) > Number(zIndex.control),
      `C7: the resolved z-scale must put the LoadingScreen (contained=${zIndex.contained}) strictly above the record button (control=${zIndex.control}); equal values let DOM order favor the button`
    ).toBe(true);
    expect(
      appSrc.includes('trainingModeEnabled') &&
        appSrc.includes('pointer-events-none') &&
        appSrc.includes('opacity-50'),
      'C7: App.tsx record-button wrapper must combine trainingModeEnabled with pointer-events-none and opacity-50 (click-inert while training mode is open or the backend is not ready)'
    ).toBe(true);
    expect(
      appSrc.includes('bottom-24'),
      'C7: the visualizer strip must use the derived bottom-24 offset (top edge of the 64px record button at bottom-8)'
    ).toBe(true);
    expect(
      !appSrc.includes('bottom-[88px]'),
      'C7: the magic literal bottom-[88px] must be gone from App.tsx'
    ).toBe(true);
  });

  it('(2) AudioVisualizer source: container-tracked width, no preserveAspectRatio none', () => {
    expect(
      vizSrc.includes('ResizeObserver'),
      'C7: AudioVisualizer must track its container width via ResizeObserver instead of a fixed 800-unit viewBox'
    ).toBe(true);
    expect(
      !vizSrc.includes('preserveAspectRatio="none"'),
      'C7: AudioVisualizer must not stretch non-uniformly via preserveAspectRatio none'
    ).toBe(true);
  });

  it('(3) rendered LoadingScreen overlay carries z-contained', () => {
    render(<LoadingScreen status="loading" message="x" />);
    const overlay = document.querySelector('.fixed.inset-0');
    expect(
      overlay !== null,
      'C7: LoadingScreen must render a fixed inset-0 overlay element'
    ).toBe(true);
    expect(
      (overlay as HTMLElement).classList.contains('z-contained'),
      'C7: the rendered LoadingScreen overlay className must contain z-contained'
    ).toBe(true);
  });
});
