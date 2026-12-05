/**
 * The `data-visual-freeze` test seam (issue #65, AC7). Owned, test-only code in the shipped
 * components: nothing in the app sets the attribute; the visual sweep
 * (e2e/visual/sweep.visual.ts) sets it on <html> before any app script runs.
 *
 * Three surfaces animate from JavaScript, which Playwright's `animations: 'disabled'` (CSS
 * animations and transitions only) cannot stop: the AudioVisualizer wave (requestAnimationFrame),
 * the RecordButton elapsed counter (a 1 s interval) and the LoadingScreen dots (a 500 ms
 * interval). With the attribute present they render one canonical static frame instead and
 * start no timer: the wave at FROZEN_VISUALIZER's phase and level, the elapsed label at zero
 * ("00:00", the button's mm:ss format), the dots at FROZEN_LOADING_DOTS.
 * Pinned by __tests__/visual-freeze-seam.test.tsx; documented in e2e/visual/README.md.
 */
export const VISUAL_FREEZE_ATTRIBUTE = 'data-visual-freeze';

/** Canonical wave while recording: a mid-cycle phase and a level above the second-wave
 * threshold (20), so a frozen capture still shows both waves. */
export const FROZEN_VISUALIZER = { phase: 1.2, level: 160 } as const;

/** Canonical loading ellipsis. */
export const FROZEN_LOADING_DOTS = '...';

/** Whether the document root carries the freeze attribute (read at render time). */
export function isVisualFreeze(): boolean {
  return typeof document !== 'undefined' && !!document.documentElement?.hasAttribute(VISUAL_FREEZE_ATTRIBUTE);
}
