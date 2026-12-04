/**
 * Acceptance check AC5 (issue #64) — class NEW-SURFACE.
 *
 * Contract: stacking follows the Lumen z-contract — contained 200 < drawer 300 <
 * dialog 1000 < boot 1100 < toast 1200 (vendored ui.css / toast.css; tooltip 1090
 * and the combobox list 1050 sit between dialog and toast). The app's own layers
 * are named Tailwind tiers: the in-page tiers content < chrome < control sit below
 * `contained`, and the LoadingScreen gate sits AT `contained` (above the record
 * button, below the Settings dialog that holds the restart-engine recovery control,
 * below the toasts). No literal z-[60] / z-[70] / z-10..z-50 utility remains in
 * the components or App.tsx.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(here, '../src');
const read = (p: string): string => readFileSync(p, 'utf8');
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const zIndex: Record<string, string> = createRequire(import.meta.url)('../../../tailwind.config.js').theme.extend.zIndex;

/** z-index declared by the first rule whose selector is exactly `selector`. */
function zOf(css: string, selector: string): number {
  for (const m of stripComments(css).matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const sels = m[1].split(',').map((s) => s.trim());
    if (!sels.includes(selector)) continue;
    const z = /(?:^|;)\s*z-index\s*:\s*(\d+)/.exec(m[2]);
    if (z) return Number(z[1]);
  }
  throw new Error(`no z-index rule for ${selector}`);
}

const uiCss = read(join(SRC, 'ui/ui.css'));
const toastCss = read(join(SRC, 'ui/toast.css'));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]
  );
}
const appSources = [...walk(join(SRC, 'components')), join(SRC, 'App.tsx')].filter((f) => /\.tsx?$/.test(f));

describe('AC5 (issue #64): the Lumen z-contract', () => {
  beforeEach(() => {
    (window as any).electronAPI = {
      ...(window as any).electronAPI,
      getBackendInfo: vi.fn(async () => ({ runtime: 'R', device: 'CPU', model: 'M', ready: false })),
      restartBackend: vi.fn(async () => undefined),
      on: vi.fn(() => () => undefined),
    };
    (navigator as any).mediaDevices = {
      getUserMedia: vi.fn(async () => ({ getTracks: () => [], getAudioTracks: () => [] })),
      enumerateDevices: vi.fn(async () => [{ deviceId: 'real-1', label: 'Mic', kind: 'audioinput' }]),
      addEventListener: () => () => undefined,
      removeEventListener: () => undefined,
    };
  });

  it('the vendored layers hold the contract values', () => {
    expect(zOf(uiCss, '.ui-dialog__backdrop--contained')).toBe(200);
    expect(zOf(uiCss, '.ui-dialog__backdrop')).toBe(1000);
    expect(zOf(uiCss, '.ui-dialog__backdrop--boot')).toBe(1100);
    expect(zOf(toastCss, '.ui-toast-viewport')).toBe(1200);
    // Above the dialog (1000) so a tooltip or list inside a dialog shows over it, below the
    // boot layer (1100) and the toasts (1200); the documented values, pinned exactly.
    expect(zOf(uiCss, '.ui-tooltip')).toBe(1090);
    expect(zOf(uiCss, '.ui-combobox__list')).toBe(1050);
    for (const sel of ['.ui-tooltip', '.ui-combobox__list']) {
      expect(zOf(uiCss, sel)).toBeGreaterThan(1000);
      expect(zOf(uiCss, sel)).toBeLessThan(1100);
    }
  });

  it('the Tailwind z-scale bridges onto it: content < chrome < control < contained = the vendored 200', () => {
    const z = (k: string): number => Number(zIndex[k]);
    expect(Object.keys(zIndex).sort()).toEqual(['chrome', 'contained', 'content', 'control']);
    expect(z('content')).toBeGreaterThan(0);
    expect(z('content')).toBeLessThan(z('chrome'));
    expect(z('chrome')).toBeLessThan(z('control'));
    expect(z('control')).toBeLessThan(z('contained'));
    expect(z('contained')).toBe(zOf(uiCss, '.ui-dialog__backdrop--contained'));
  });

  it('no literal or arbitrary z utility remains in the components or App.tsx', () => {
    expect(appSources.length).toBeGreaterThan(8);
    const offenders = appSources.flatMap((f) =>
      [...read(f).matchAll(/(?<![\w-])-?z-(\[[^\]]*\]|\d+)(?![\w-])/g)].map((m) => `${f.slice(SRC.length + 1)}: ${m[0]}`)
    );
    expect(offenders).toEqual([]);
  });

  it('each app layer uses its tier: header content, footer and visualizer chrome, record control, gate contained', () => {
    const app = read(join(SRC, 'App.tsx'));
    expect(app).toMatch(/className="p-4 z-content"/);
    expect(app.match(/\bz-chrome\b/g)?.length).toBe(2);
    expect(app).toMatch(/\bz-control\b/);
    expect(read(join(SRC, 'components/TrainingMode.tsx'))).toMatch(/\bz-content\b/);
    expect(read(join(SRC, 'components/LoadingScreen.tsx'))).toMatch(/\bz-contained\b/);
  });

  it('rendered: with the engine loading and Settings open, the gate is contained and Settings is a dialog-layer portal', async () => {
    useAppStore.setState({
      backendReady: false,
      backendStatus: { state: 'loading', message: 'Loading model' },
      settingsOpen: true,
    });
    render(<App />);
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    const gate = document.querySelector('.omsat-loading-scrim') as HTMLElement;
    expect(gate).not.toBeNull();
    expect(gate).toHaveClass('z-contained');

    const backdrop = dialog.closest('.ui-dialog__backdrop') as HTMLElement;
    expect(backdrop, 'Settings renders inside a Lumen dialog backdrop').not.toBeNull();
    expect(backdrop).not.toHaveClass('ui-dialog__backdrop--contained');
    expect(backdrop).not.toHaveClass('ui-dialog__backdrop--boot');
    // Portaled to <body>: no ancestor stacking context can bury the dialog or the toasts.
    expect(backdrop.parentElement).toBe(document.body);
    expect((document.querySelector('.ui-toast-viewport') as HTMLElement).parentElement).toBe(document.body);
  });
});
