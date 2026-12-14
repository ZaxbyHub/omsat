/**
 * Shared harness for the whole-app visual sweep (issue #65). Not a test file (the config collects
 * *.visual.ts only): the specs import the manifest, the page setup and the state drivers from
 * here, so the pixel, axe and geometry passes all reach a state the same way.
 *
 * Determinism, per page: the persisted theme preference is seeded before any app script (read by
 * the real theme-bootstrap.js) together with the emulated prefers-color-scheme; the
 * data-visual-freeze seam stops the three JavaScript animations; enumerateDevices returns the
 * canonical microphone list; the electronAPI stub answers deterministically; and before every
 * capture the focused element is blurred, the pointer parked at (0,0) and the page left to
 * settle for 300 ms (focus rings here fire on :focus, and dialogs move focus).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { isLocalUrl } from './origin';
import {
  CANONICAL_DEVICES,
  DEFAULT_SMOKE_CONFIG,
  installCanonicalDevices,
  installElectronApiStub,
  installSweepPage,
  type SmokeConfig,
} from './electron-api-stub';
import { THEME_STORAGE_KEY } from '../../src/renderer/src/lib/theme/preference';

export type Theme = 'dark' | 'light';

export interface ManifestState {
  id: string;
  title: string;
  recording?: boolean;
  viewports: string[];
  elements: string[];
}

export interface Manifest {
  platform: string;
  budgetBytes: number;
  themes: Theme[];
  viewports: Record<string, { width: number; height: number; note?: string }>;
  states: ManifestState[];
}

export const MANIFEST: Manifest = JSON.parse(readFileSync(join(__dirname, 'manifest.json'), 'utf8'));
export const DEFAULT_VIEWPORT = MANIFEST.viewports.default;

export const fullPageShot = (state: string, theme: Theme, viewport: string): string[] => [
  'sweep',
  `${state}--${theme}--${viewport}.png`,
];
export const elementShot = (state: string, element: string, theme: Theme): string[] => [
  'sweep',
  `${state}--${element}--${theme}.png`,
];

/** Zero tolerance by default: an unchanged UI is pixel-identical (named exceptions only). */
export const EXACT = { maxDiffPixels: 0, maxDiffPixelRatio: 0, threshold: 0 } as const;

export const REPORT_TEXT =
  'CHEST, TWO VIEWS. Findings: the lungs are clear without focal consolidation. No pleural effusion ' +
  'or pneumothorax. The cardiomediastinal silhouette is within normal limits. Impression: no acute ' +
  'cardiopulmonary process.';
export const TRAINING_TEXT = 'Findings: no new monia. Small plural fusion on the right.';

const offOrigin: string[] = [];

/**
 * Registers the off-origin assertion; call once per spec file. The list is cleared once per
 * TEST (not per open()): a test that opens a second page must not erase the first page's findings.
 */
export function guardOrigin(): void {
  test.beforeEach(() => {
    offOrigin.length = 0;
  });
  test.afterEach(() => {
    expect(offOrigin, 'the renderer must not request anything off the local server').toEqual([]);
  });
}

export interface OpenOptions {
  /** The seeded preference: a value, null (removed), or 'keep' (storage left untouched, so a
   * reload sees what the app persisted). */
  theme: Theme | 'system' | null | 'keep';
  /** Emulated OS colour scheme (defaults to the theme, dark otherwise). */
  colorScheme?: 'light' | 'dark';
  config?: Partial<SmokeConfig>;
  freeze?: boolean;
  /** Extra routes, registered after (so matched before) the off-origin guard. */
  routes?: (page: Page) => Promise<void>;
}

/** Opens the built renderer with the sweep's page setup; asserts the bootstrap's theme. */
export async function open(page: Page, opts: OpenOptions): Promise<void> {
  const base = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (isLocalUrl(url, base)) return route.continue();
    offOrigin.push(url);
    return route.abort();
  });
  await opts.routes?.(page);
  const colorScheme = opts.colorScheme ?? (opts.theme === 'light' ? 'light' : 'dark');
  await page.emulateMedia({ colorScheme, reducedMotion: 'no-preference' });
  await page.addInitScript(installSweepPage, {
    themeKey: THEME_STORAGE_KEY,
    ...(opts.theme === 'keep' ? {} : { theme: opts.theme }),
    freeze: opts.freeze ?? true,
  });
  await page.addInitScript(installCanonicalDevices, CANONICAL_DEVICES);
  await page.addInitScript(installElectronApiStub, { ...DEFAULT_SMOKE_CONFIG, ...opts.config });
  await page.goto('/index.html');
  if (opts.freeze ?? true) {
    await expect(page.locator('html'), 'the data-visual-freeze seam is set').toHaveAttribute('data-visual-freeze', '');
  }
  if (opts.theme === 'light' || opts.theme === 'dark') {
    await expect(page.locator('html'), 'theme-bootstrap.js resolved the seeded preference').toHaveAttribute('data-theme', opts.theme);
  }
}

export async function settle(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(300);
}

/** Sets a manifest viewport and lets the layout (and the visualizer's ResizeObserver) settle. */
export async function useViewport(page: Page, name: string): Promise<void> {
  const vp = MANIFEST.viewports[name];
  if (!vp) throw new Error(`unknown viewport ${name}`);
  await page.setViewportSize({ width: vp.width, height: vp.height });
}

export const smoke = (page: Page) =>
  page.evaluate(() => (window as unknown as { __omsatSmoke: Record<string, unknown> }).__omsatSmoke);

export async function setMode(page: Page, mode: SmokeConfig['mode']): Promise<void> {
  await page.evaluate((m) => {
    (window as unknown as { __omsatSmoke: { mode: string } }).__omsatSmoke.mode = m;
  }, mode);
}

export async function emit(page: Page, channel: string, payload: unknown): Promise<void> {
  await page.evaluate(
    ([c, p]) => (window as unknown as { __omsatSmoke: { emit: (c: string, p: unknown) => void } }).__omsatSmoke.emit(c as string, p),
    [channel, payload] as const
  );
}

export async function expectReady(page: Page): Promise<void> {
  await expect(page.getByRole('status').filter({ hasText: 'Ready' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start Recording' })).toBeEnabled();
}

/**
 * The recording gate (AC8): a recording capture proceeds only once the DOM projection of the
 * recorder says it is recording (RecordButton aria-label "Stop Recording"). A recorder stuck in
 * `starting` (an AudioContext that never resumes) fails here, loudly, with what was observed.
 */
export async function expectRecording(page: Page): Promise<void> {
  try {
    await expect(page.locator('button[aria-label="Stop Recording"]')).toBeVisible({ timeout: 15_000 });
  } catch {
    const observed = await page.evaluate(() => {
      const btn = document.querySelector<HTMLButtonElement>('button[aria-label$="Recording"]');
      return {
        recordButton: btn ? { ariaLabel: btn.getAttribute('aria-label'), title: btn.title, disabled: btn.disabled } : null,
        dataTheme: document.documentElement.getAttribute('data-theme'),
      };
    });
    throw new Error(
      `recording gate: the RecordButton never reported "Stop Recording" (the recorder is not recording; ` +
        `an AudioContext that never resumes leaves it in "starting"). Observed: ${JSON.stringify(observed)}`
    );
  }
}

export async function startRecording(page: Page): Promise<void> {
  await expectReady(page);
  await page.getByRole('button', { name: 'Start Recording' }).click();
  await expectRecording(page);
}

export async function fillTranscript(page: Page, text: string): Promise<void> {
  await page.getByLabel('Transcript').fill(text);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

export const toastAlert = (page: Page): Locator => page.locator('.ui-toast-viewport [role="alert"]');
export const toastStatus = (page: Page): Locator => page.locator('.ui-toast-viewport [role="status"]');
export const settingsDialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Settings' });

export const CAPTURE_WINDOW_LOST = 'Audio from take 1, window 1 was lost';
export const PIN_FAILED = 'Window pin failed: Window manager refused (smoke stub)';

export interface StateDriver {
  config?: Partial<SmokeConfig>;
  /** Drives an opened page into the state (viewport: default). */
  drive: (page: Page) => Promise<void>;
  /** Undoes anything that would otherwise outlive the capture (a hanging transcription). */
  cleanup?: (page: Page) => Promise<void>;
}

const openSettings = async (page: Page): Promise<Locator> => {
  await page.keyboard.press('Control+Comma');
  const dialog = settingsDialog(page);
  await expect(dialog).toBeVisible();
  // The canonical device list (enumerateDevices stub) populated and auto-selected the dropdown.
  await expect(dialog.getByLabel('Audio device')).toHaveValue('default');
  await expect(dialog.getByRole('option', { name: CANONICAL_DEVICES[1].label })).toBeAttached();
  return dialog;
};

const enterTraining = async (page: Page): Promise<void> => {
  await expectReady(page);
  await fillTranscript(page, TRAINING_TEXT);
  await page.keyboard.press('F2');
  await expect(page.getByRole('heading', { name: 'Training Mode' })).toBeVisible();
};

/** One driver per manifest state; sweep.visual.ts asserts the two id sets are identical. */
async function limitVisualCapture(page: Page, limit: number): Promise<void> {
  await page.evaluate((blocks) => {
    const target = window as Window & { __omsatVisualCapture?: { forwarded: number } };
    const capture = { forwarded: 0 };
    target.__omsatVisualCapture = capture;
    const create = AudioContext.prototype.createScriptProcessor;
    const process = Object.getOwnPropertyDescriptor(ScriptProcessorNode.prototype, 'onaudioprocess');
    const setProcessor = process?.set;
    if (!setProcessor) throw new Error('Visual capture requires a native audio callback setter');

    AudioContext.prototype.createScriptProcessor = function (...args) {
      const processor = create.apply(this, args);
      Object.defineProperty(processor, 'onaudioprocess', {
        configurable: true,
        get: process?.get,
        set(callback: ScriptProcessorNode['onaudioprocess']) {
          setProcessor.call(processor, callback && function (event: AudioProcessingEvent) {
            if (capture.forwarded >= blocks) return;
            callback.call(processor, event);
            capture.forwarded += 1;
          });
        },
      });
      return processor;
    };
  }, limit);
}

export const STATES: Record<string, StateDriver> = {
  idle: { drive: expectReady },
  'transcript-populated': {
    drive: async (page) => {
      await expectReady(page);
      await fillTranscript(page, REPORT_TEXT);
    },
  },
  'transcript-armed': {
    drive: async (page) => {
      await expectReady(page);
      await fillTranscript(page, REPORT_TEXT);
      await page.getByRole('button', { name: 'New Session' }).click();
      await expect(page.getByRole('dialog', { name: 'Start a new session?' })).toBeVisible();
    },
  },
  recording: {
    config: { draftText: '' },
    drive: startRecording,
  },
  'recording-draft': {
    drive: async (page) => {
      await startRecording(page);
      // The first draft is requested after about 6 s of audio.
      await expect(page.getByTestId('draft-text')).toContainText(DEFAULT_SMOKE_CONFIG.draftText, { timeout: 30_000 });
    },
  },
  processing: {
    config: { draftText: '' },
    drive: async (page) => {
      await startRecording(page);
      await page.waitForTimeout(1_500);
      await setMode(page, 'hang');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('button', { name: 'Stop Recording' })).toBeDisabled();
      await expect(page.getByText('Processing...')).toBeVisible();
    },
    cleanup: async (page) => {
      await page.evaluate(() => (window as unknown as { __omsatSmoke: { release: () => void } }).__omsatSmoke.release());
    },
  },
  'dialog-over-recording': {
    config: { draftText: '' },
    drive: async (page) => {
      await startRecording(page);
      await page.getByRole('button', { name: 'Open settings' }).click();
      await expect(settingsDialog(page)).toBeHidden();
      await expect(page.getByRole('button', { name: 'Stop Recording' })).toBeEnabled();
    },
  },
  'toast-error': {
    config: { draftText: '' },
    drive: async (page) => {
      // Six real 4096-sample blocks at 16 kHz round to 1.5 seconds.
      const blocks = 6;
      await limitVisualCapture(page, blocks);
      await startRecording(page);
      await expect.poll(() => page.evaluate(() =>
        (window as Window & { __omsatVisualCapture?: { forwarded: number } }).__omsatVisualCapture?.forwarded,
      )).toBe(blocks);
      await setMode(page, 'error');
      await page.keyboard.press('Escape');
      await expect(toastAlert(page)).toContainText(CAPTURE_WINDOW_LOST);
      await expect(toastAlert(page)).toContainText('seconds 0.0–1.5');
      await expect(page.getByRole('list', { name: 'Missing audio' })).toContainText('seconds 0.0–1.5');
      await expect(page.getByRole('button', { name: 'Start Recording' })).toBeEnabled();
    },
  },
  'toast-info': {
    config: { pinFails: true },
    drive: async (page) => {
      await expectReady(page);
      await page.getByRole('button', { name: 'Pin window on top' }).click();
      await expect(toastStatus(page)).toContainText(PIN_FAILED);
    },
  },
  'training-on': { drive: async (page) => {
    await enterTraining(page);
    await expect(page.getByText('2 correction(s)')).toBeVisible();
  } },
  'training-active': {
    drive: async (page) => {
      await enterTraining(page);
      await expect(page.getByText('2 correction(s)')).toBeVisible();
      await page.getByText('monia.', { exact: true }).click();
      await expect(page.getByPlaceholder('Enter correct spelling...')).toBeVisible();
    },
  },
  'training-vocab-error': {
    config: { vocabularyFails: true },
    drive: async (page) => {
      await enterTraining(page);
      await expect(page.getByText('Failed to load vocabulary: Vocabulary store unreadable (smoke stub)')).toBeVisible();
    },
  },
  'settings-top': {
    drive: async (page) => {
      await expectReady(page);
      await openSettings(page);
    },
  },
  'settings-bottom': {
    drive: async (page) => {
      await expectReady(page);
      const dialog = await openSettings(page);
      await expect(dialog.getByText('MedASR CTC (smoke stub)')).toBeAttached();
      await dialog.locator('.ui-dialog__body').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(dialog.getByRole('heading', { name: 'Backend Information' })).toBeInViewport();
    },
  },
  'keyboard-help': {
    drive: async (page) => {
      await expectReady(page);
      await page.keyboard.press('Shift+Slash');
      await expect(page.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeVisible();
    },
  },
  'loading-initializing': {
    config: { backend: 'loading' },
    drive: async (page) => {
      await expect(page.getByRole('heading', { name: 'Starting OMSAT-C...' })).toBeVisible();
      await expect(page.getByText('Initializing...').first()).toBeAttached();
    },
  },
  'loading-progress': {
    config: { backend: 'loading' },
    drive: async (page) => {
      await expect(page.getByRole('heading', { name: 'Starting OMSAT-C...' })).toBeVisible();
      await emit(page, 'backend-status', { status: 'loading', message: 'Loading the MedASR model' });
      await emit(page, 'backend-progress', { percent: 42, message: 'Loading the MedASR model' });
      await expect(page.getByRole('progressbar', { name: 'Backend load progress' })).toHaveAttribute('aria-valuenow', '42');
      await expect(page.getByText('42%')).toBeVisible();
    },
  },
  'loading-error': {
    config: { backend: 'error' },
    drive: async (page) => {
      await expect(page.getByRole('heading', { name: 'Failed to start' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Retry starting backend service' })).toBeEnabled();
    },
  },
};

/** Element-scoped shots, by the manifest's element ids. */
export const ELEMENTS: Record<string, (page: Page) => Locator> = {
  'record-button': (page) => page.locator('button[aria-label$="Recording"]').locator('xpath=..'),
  'status-bar': (page) => page.locator('footer').filter({ has: page.locator('[aria-label="Microphone status"]') }),
  'control-bar': (page) =>
    page.getByRole('heading', { name: 'OMSAT-C', level: 1 }).locator('xpath=ancestor::div[contains(@class,"rounded-card")][1]'),
  'transcript-panel': (page) => page.getByLabel('Transcript').locator('xpath=ancestor::div[contains(@class,"rounded-card")][1]'),
  'vocab-panel': (page) =>
    page.getByRole('heading', { name: 'Vocabulary Corrections' }).locator('xpath=ancestor::div[contains(@class,"w-80")][1]'),
  'correction-form': (page) => page.locator('form').filter({ has: page.getByPlaceholder('Enter correct spelling...') }).locator('xpath=..'),
  'settings-audio-device': (page) => settingsDialog(page).getByRole('heading', { name: 'Audio Device' }).locator('xpath=..'),
  'settings-appearance': (page) => settingsDialog(page).getByRole('heading', { name: 'Appearance' }).locator('xpath=..'),
};
