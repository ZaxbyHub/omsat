/**
 * Windows visual smoke for the Lumen re-skin (issue #64, AC6): the dark theme in its main
 * states, against committed win32 baselines (e2e/visual/__screenshots__/win32/).
 *
 * Every page gets the electronAPI stub before any app script runs (addInitScript), and a
 * route guard that fails the test if the page asks for anything off the loopback server.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { isLocalUrl } from './origin';
import { expectVisualCapture, limitVisualCapture } from './capture-audio';
import { DEFAULT_SMOKE_CONFIG, installElectronApiStub, type SmokeConfig } from './electron-api-stub';

const offOrigin: string[] = [];

async function open(page: Page, overrides: Partial<SmokeConfig> = {}): Promise<void> {
  offOrigin.length = 0;
  const base = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (isLocalUrl(url, base)) return route.continue();
    offOrigin.push(url);
    return route.abort();
  });
  await page.addInitScript(installElectronApiStub, { ...DEFAULT_SMOKE_CONFIG, ...overrides });
  await page.goto('/index.html');
}

/** Parts that change every frame or every second while recording: masked then. (Idle, the
 * visualizer is a still flat line and the timer is not rendered.) */
function liveParts(page: Page): Locator[] {
  return [
    page.locator('div.bottom-24'), // audio visualizer strip
    page.locator('span.tabular-nums'), // elapsed recording time
  ];
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
}

async function snap(page: Page, name: string, { recording = false } = {}): Promise<void> {
  await settle(page);
  await expect(page).toHaveScreenshot(name, recording ? { mask: liveParts(page) } : {});
}

const alertRegion = (page: Page): Locator => page.locator('.ui-toast-viewport [role="alert"]');

test.afterEach(() => {
  expect(offOrigin, 'the renderer must not request anything off the local server').toEqual([]);
});

test('idle: ready engine, empty transcript', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('status').filter({ hasText: 'Ready' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start Recording' })).toBeEnabled();
  await snap(page, 'idle.png');
});

test('recording with the live draft preview', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Start Recording' }).click();
  await expect(page.getByRole('button', { name: 'Stop Recording' })).toBeVisible();
  // The first draft is requested after about 6 s of audio.
  await expect(page.getByTestId('draft-text')).toContainText(DEFAULT_SMOKE_CONFIG.draftText, { timeout: 30_000 });
  await snap(page, 'recording-draft.png', { recording: true });
});

test('settings dialog', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('status').filter({ hasText: 'Ready' })).toBeVisible();
  await page.keyboard.press('Control+Comma');
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('MedASR CTC (smoke stub)')).toBeVisible();
  await snap(page, 'settings-dialog.png');
  // The keyboard contract: Escape closes the dialog.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('keyboard help', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('status').filter({ hasText: 'Ready' })).toBeVisible();
  await page.keyboard.press('Shift+Slash');
  await expect(page.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeVisible();
  await snap(page, 'keyboard-help.png');
});

test('training mode with a word selected', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('status').filter({ hasText: 'Ready' })).toBeVisible();
  await page.getByLabel('Transcript').fill('Findings: no new monia. Small plural fusion on the right.');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('F2');
  await expect(page.getByRole('heading', { name: 'Training Mode' })).toBeVisible();
  await expect(page.getByText('2 correction(s)')).toBeVisible();
  await page.getByText('monia.', { exact: true }).click();
  await expect(page.getByPlaceholder('Enter correct spelling...')).toBeVisible();
  await snap(page, 'training-mode.png');
});

test('error toast: a failed transcription stays until dismissed', async ({ page }) => {
  // Eight 4096-sample blocks at 16 kHz round to 2.0 seconds.
  const blocks = 8;
  await open(page);
  await limitVisualCapture(page, blocks);
  await page.getByRole('button', { name: 'Start Recording' }).click();
  await expect(page.getByRole('button', { name: 'Stop Recording' })).toBeVisible();
  await expectVisualCapture(page, blocks);
  await page.evaluate(() => {
    (window as unknown as { __omsatSmoke: { mode: string } }).__omsatSmoke.mode = 'error';
  });
  // Stop with Escape (the keyboard contract; the pulsing button never settles for a click).
  await page.keyboard.press('Escape');
  const message = 'Audio from take 1, window 1 was lost';
  const duration = 'seconds 0.0–2.0';
  await expect(alertRegion(page)).toContainText(message);
  await expect(alertRegion(page)).toContainText(duration);
  await expect(page.getByRole('list', { name: 'Missing audio' })).toContainText(duration);
  await expect(page.getByRole('button', { name: 'Start Recording' })).toBeEnabled();
  // Past the 5 s auto-dismiss of an info toast: an error is still there.
  await page.waitForTimeout(6_000);
  await expect(alertRegion(page)).toContainText(message);
  await snap(page, 'error-toast.png');
  await alertRegion(page).getByRole('button', { name: 'Dismiss notification' }).click();
  await expect(alertRegion(page)).not.toContainText(message);
});

test('engine failed to start: the loading gate with Retry', async ({ page }) => {
  await open(page, { backend: 'error' });
  await expect(page.getByRole('heading', { name: 'Failed to start' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry starting backend service' })).toBeEnabled();
  await snap(page, 'engine-error.png');
});
