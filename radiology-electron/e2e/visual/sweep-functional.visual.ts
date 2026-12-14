/**
 * Functional smoke of the sweep (issue #65, AC10, tag @sweep-smoke-functional): the keyboard
 * contract, dialog focus, the toast lifecycle and the theme preference, driven in the built
 * renderer. No pixels here; these assert behaviour the screenshots cannot show. The freeze seam
 * is off (freeze: false): this is the app as shipped, timers and all.
 *
 * Runbook: e2e/visual/README.md. Page setup: sweep-lib.ts.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { DEFAULT_SMOKE_CONFIG } from './electron-api-stub';
import {
  PIN_FAILED,
  REPORT_TEXT,
  STATES,
  CAPTURE_WINDOW_LOST,
  expectReady,
  fillTranscript,
  guardOrigin,
  open,
  setMode,
  settingsDialog,
  startRecording,
  toastAlert,
  toastStatus,
} from './sweep-lib';
import { THEME_STORAGE_KEY } from '../../src/renderer/src/lib/theme/preference';

test.describe.configure({ timeout: 180_000 });
guardOrigin();

const TAG = '@sweep-smoke-functional';
const TRAINING_POINTER_TAG = '@training-pointer-regression';
const transcript = (page: Page) => page.getByLabel('Transcript');
const dataTheme = (page: Page) => page.locator('html').getAttribute('data-theme');
const stored = (page: Page) => page.evaluate((key) => window.localStorage.getItem(key), THEME_STORAGE_KEY);
const escapeRe = (s: string): RegExp => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

test.describe(`keyboard contract ${TAG}`, () => {
  test('Space starts and stops a recording; the committed text is appended', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false, config: { draftText: '' } });
    await expectReady(page);
    await page.keyboard.press('Space');
    await expect(page.getByRole('button', { name: 'Stop Recording' })).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(1_500);
    await setMode(page, 'commit');
    await page.keyboard.press('Space');
    await expect(page.getByRole('button', { name: 'Start Recording' })).toBeEnabled({ timeout: 15_000 });
    await expect(transcript(page)).toHaveValue(escapeRe(DEFAULT_SMOKE_CONFIG.commitText));
  });

  test('Escape stops a recording', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false, config: { draftText: '' } });
    await startRecording(page);
    await page.waitForTimeout(1_000);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Start Recording' })).toBeEnabled({ timeout: 15_000 });
  });

  test('F2 toggles Training Mode', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false });
    await expectReady(page);
    await fillTranscript(page, REPORT_TEXT);
    const heading = page.getByRole('heading', { name: 'Training Mode' });
    await page.keyboard.press('F2');
    await expect(heading).toBeVisible();
    await page.keyboard.press('F2');
    await expect(heading).toBeHidden();
    await expect(transcript(page)).toHaveValue(REPORT_TEXT);
  });

  test('idle Escape preserves the note; New Session requires Keep or Discard', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false });
    await expectReady(page);
    await fillTranscript(page, REPORT_TEXT);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(transcript(page)).toHaveValue(REPORT_TEXT);
    await page.getByRole('button', { name: 'New Session' }).click();
    const dialog = page.getByRole('dialog', { name: 'Start a new session?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Keep' }).click();
    await expect(dialog).toBeHidden();
    await expect(transcript(page)).toHaveValue(REPORT_TEXT);
    await page.getByRole('button', { name: 'New Session' }).click();
    await page.getByRole('dialog', { name: 'Start a new session?' }).getByRole('button', { name: 'Discard' }).click();
    await expect(transcript(page)).toHaveValue('');
  });

  test('editing the note invalidates an open discard confirmation', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false });
    await expectReady(page);
    await fillTranscript(page, REPORT_TEXT);
    await page.getByRole('button', { name: 'New Session' }).click();
    const dialog = page.getByRole('dialog', { name: 'Start a new session?' });
    await expect(dialog).toBeVisible();
    await transcript(page).fill(REPORT_TEXT + ' updated');
    await expect(dialog).toBeHidden();
    await expect(transcript(page)).toHaveValue(REPORT_TEXT + ' updated');
  });
});

test.describe(`Training controls with a compact notice ${TRAINING_POINTER_TAG}`, () => {
  for (const { width, height } of [{ width: 450, height: 325 }, { width: 520, height: 420 }]) {
    const prepareCompactTraining = async (page: Page): Promise<void> => {
      await page.setViewportSize({ width: 900, height: 650 });
      await open(page, { theme: 'dark', config: { pinFails: true } });
      await STATES['training-on'].drive(page);
      await page.setViewportSize({ width, height });
      // Training covers the header's Pin control. Dispatch its normal handler to retain the
      // actual portaled notice and its compact-layout gutter in this interaction test.
      await page.getByRole('button', { name: 'Pin window on top' }).dispatchEvent('click');
      await expect(toastStatus(page)).toContainText(PIN_FAILED);
    };

    async function clickAfterVerticalScroll(page: Page, target: Locator): Promise<void> {
      // Locator.click can scroll a clipped ancestor horizontally, even when
      // the workspace offers a user only vertical scrolling.
      const point = await target.evaluate(element => {
        const workspace = element.closest('main')!;
        const before = element.getBoundingClientRect();
        const area = workspace.getBoundingClientRect();
        workspace.scrollTop += before.top + before.height / 2 - (area.top + area.height / 2);
        const after = element.getBoundingClientRect();
        const x = after.left + after.width / 2;
        const y = after.top + after.height / 2;
        return { x, y, reachesTarget: element.contains(document.elementFromPoint(x, y)) };
      });
      expect(point.reachesTarget, 'pointer can reach the target after vertical scrolling').toBe(true);
      await page.mouse.click(point.x, point.y);
    }

    async function expectNoticeAndVerticalLayout(page: Page): Promise<void> {
      await expect(toastStatus(page)).toContainText(PIN_FAILED, { timeout: 1_000 });
      expect(await page.getByRole('main').evaluate(element => element.scrollLeft)).toBe(0);
    }

    test(`${width}x${height}: Manual Edit receives pointer input`, async ({ page }) => {
      await prepareCompactTraining(page);
      const manualEdit = page.getByLabel('Manual Edit (Full Transcript)');
      await clickAfterVerticalScroll(page, manualEdit);
      await expect(manualEdit).toBeFocused();
      await expectNoticeAndVerticalLayout(page);
    });

    test(`${width}x${height}: Exit Training receives pointer input`, async ({ page }) => {
      await prepareCompactTraining(page);
      await clickAfterVerticalScroll(page, page.getByRole('button', { name: 'Exit Training Mode' }));
      await expect(page.getByRole('heading', { name: 'Training Mode' })).toBeHidden();
      await expectNoticeAndVerticalLayout(page);
    });

    test(`${width}x${height}: Delete correction receives pointer input`, async ({ page }) => {
      await prepareCompactTraining(page);
      const deleteCorrection = page.getByRole('button', { name: 'Delete correction for new monia' });
      await clickAfterVerticalScroll(page, deleteCorrection);
      await expect(deleteCorrection).toHaveCount(0);
      await expectNoticeAndVerticalLayout(page);
    });
  }
});

test.describe(`dialogs ${TAG}`, () => {
  test('Ctrl+, opens Settings with focus trapped inside; Escape closes it', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false });
    await expectReady(page);
    await page.keyboard.press('Control+Comma');
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    const focusInside = () =>
      dialog.evaluate((el) => !!document.activeElement && el.contains(document.activeElement));
    await expect.poll(focusInside, { message: 'focus moves into the dialog' }).toBe(true);
    for (const key of ['Tab', 'Shift+Tab']) {
      for (let i = 0; i < 25; i += 1) {
        await page.keyboard.press(key);
        expect(await focusInside(), `${key} #${i + 1} left the dialog`).toBe(true);
      }
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('? opens Keyboard Shortcuts; Close returns focus to the opener', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false });
    await expectReady(page);
    const help = page.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    await page.keyboard.press('Shift+Slash');
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();

    const opener = page.getByRole('button', { name: 'Show keyboard shortcuts' });
    await opener.click();
    await expect(help).toBeVisible();
    const close = help.getByRole('button', { name: 'Close keyboard shortcuts' });
    await expect(close).toBeFocused();
    await close.click();
    await expect(help).toBeHidden();
    await expect(opener).toBeFocused();
  });
});

test.describe(`toast lifecycle ${TAG}`, () => {
  test('an info toast dismisses itself after 5 s', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false, config: { pinFails: true } });
    await expectReady(page);
    await page.getByRole('button', { name: 'Pin window on top' }).click();
    await expect(toastStatus(page)).toContainText(PIN_FAILED);
    const t0 = Date.now();
    await expect(toastStatus(page)).not.toContainText(PIN_FAILED, { timeout: 10_000 });
    expect(Date.now() - t0, 'not before its 5 s duration').toBeGreaterThanOrEqual(4_000);
  });

  test('an error toast persists past 6 s until dismissed', async ({ page }) => {
    await open(page, { theme: 'dark', freeze: false, config: { draftText: '' } });
    await startRecording(page);
    await page.waitForTimeout(1_500);
    await setMode(page, 'error');
    await page.keyboard.press('Escape');
    await expect(toastAlert(page)).toContainText(CAPTURE_WINDOW_LOST);
    await page.waitForTimeout(6_500);
    await expect(toastAlert(page)).toContainText(CAPTURE_WINDOW_LOST);
    await toastAlert(page).getByRole('button', { name: 'Dismiss notification' }).click();
    await expect(toastAlert(page)).not.toContainText(CAPTURE_WINDOW_LOST);
  });
});

test.describe(`theme preference ${TAG}`, () => {
  test('Settings > Light applies at once and persists across a reload', async ({ page }) => {
    // 'keep': the init script (which runs again on reload) never touches storage, so the
    // reload below reads only what the app itself wrote. A fresh context starts empty.
    await open(page, { theme: 'keep', freeze: false, colorScheme: 'dark' });
    await expectReady(page);
    expect(await stored(page)).toBeNull();
    expect(await dataTheme(page), 'nothing stored: dark').toBe('dark');
    await page.keyboard.press('Control+Comma');
    const dialog = settingsDialog(page);
    await expect(dialog.getByRole('radio', { name: 'Dark' })).toBeChecked();
    await dialog.getByRole('radio', { name: 'Light' }).check();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    expect(await stored(page)).toBe('light');
    await page.keyboard.press('Escape');

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expectReady(page);
    await page.keyboard.press('Control+Comma');
    await expect(settingsDialog(page).getByRole('radio', { name: 'Light' })).toBeChecked();
  });

  test('the persisted preference survives a fresh page in the same profile', async ({ page, context }) => {
    await open(page, { theme: 'light', freeze: false });
    await expectReady(page);
    const second = await context.newPage();
    await open(second, { theme: 'keep', freeze: false, colorScheme: 'dark' });
    await expect(second.locator('html')).toHaveAttribute('data-theme', 'light');
    await second.close();
  });

  for (const c of [
    { seed: 'light', scheme: 'dark', expected: 'light' },
    { seed: 'dark', scheme: 'light', expected: 'dark' },
    { seed: 'system', scheme: 'light', expected: 'light' },
    { seed: 'system', scheme: 'dark', expected: 'dark' },
    { seed: null, scheme: 'light', expected: 'dark' },
    { seed: 'sepia', scheme: 'light', expected: 'dark' },
  ] as const) {
    test(`theme-bootstrap.js alone resolves ${String(c.seed)} under a ${c.scheme} OS to ${c.expected}`, async ({ page }) => {
      const blocked: string[] = [];
      await open(page, {
        theme: c.seed as never,
        colorScheme: c.scheme,
        freeze: false,
        // The app bundle is replaced by an empty script: React never mounts, so whatever
        // data-theme <html> carries was set by the bootstrap (or is the static default).
        routes: async (p) => {
          await p.route(/\/assets\/[^/]+\.js$/, (route) => {
            blocked.push(route.request().url());
            return route.fulfill({ status: 200, contentType: 'text/javascript', body: '' });
          });
        },
      });
      await expect(page.locator('html')).toHaveAttribute('data-theme', c.expected);
      expect(blocked, 'the app bundle was requested and blocked').toHaveLength(1);
      await expect(page.locator('#root')).toBeEmpty();
    });
  }

  test('System follows the OS live; an explicit choice ignores it', async ({ page }) => {
    await open(page, { theme: 'system', colorScheme: 'light', freeze: false });
    await expectReady(page);
    const html = page.locator('html');
    await expect(html).toHaveAttribute('data-theme', 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(html).toHaveAttribute('data-theme', 'light');

    await page.keyboard.press('Control+Comma');
    await settingsDialog(page).getByRole('radio', { name: 'Dark' }).check();
    await expect(html).toHaveAttribute('data-theme', 'dark');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForTimeout(300);
    expect(await dataTheme(page), 'an explicit Dark ignores the OS').toBe('dark');
    expect(await stored(page)).toBe('dark');
  });
});
