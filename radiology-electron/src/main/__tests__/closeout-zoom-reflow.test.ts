import { afterEach, expect, test } from 'vitest';
import type { Locator, Page } from 'playwright';
import { launchSession, type Session } from './closeout-electron-helper';

let session: Session | undefined;
afterEach(async () => {
  const current = session;
  session = undefined;
  if (!current) return;
  try {
    // A red result at high zoom must still leave the quit confirmation reachable.
    await current.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1);
    });
  } finally {
    await current.close();
  }
}, 15000);

async function usableLines(note: Locator) {
  return note.evaluate((input: HTMLTextAreaElement) => {
    const style = getComputedStyle(input);
    const rect = input.getBoundingClientRect();
    let top = Math.max(0, rect.top);
    let bottom = Math.min(innerHeight, rect.bottom);
    let left = Math.max(0, rect.left);
    let right = Math.min(innerWidth, rect.right);
    for (let ancestor = input.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const css = getComputedStyle(ancestor);
      const box = ancestor.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(css.overflowY)) {
        top = Math.max(top, box.top);
        bottom = Math.min(bottom, box.bottom);
      }
      if (/(auto|scroll|hidden|clip)/.test(css.overflowX)) {
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
    }
    const line = Number.parseFloat(style.lineHeight);
    const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
    return {
      lines: (Math.max(0, bottom - top) - padding) / line,
      width: right - left,
      viewportOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
}

async function reachable(_page: Page, target: Locator) {
  await target.scrollIntoViewIfNeeded();
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const hit = document.elementFromPoint(x, y);
    return box.width > 0 && box.height > 0 && x >= 0 && x < innerWidth && y >= 0 && y < innerHeight
      && Boolean(hit && element.contains(hit));
  });
}

const sizes = [{ width: 750, height: 550 }, { width: 900, height: 650 }];
const themes = ['light', 'dark', 'forced'] as const;
const matrix = sizes.flatMap(size => [false, true].flatMap(menuVisible =>
  themes.map(theme => ({ ...size, menuVisible, theme }))));

test.each(matrix)('editor survives native zoom at $width x $height, menu=$menuVisible, theme=$theme', async ({ width, height, menuVisible, theme }) => {
  session = await launchSession();
  const { app, page } = session;
  await app.evaluate(({ BrowserWindow }, value) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setSize(value.width, value.height);
    win.setMenuBarVisibility(value.menuVisible);
  }, { width, height, menuVisible });
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMenuBarVisible())).toBe(menuVisible);
  await page.getByRole('button', { name: 'Open settings' }).click();
  await page.getByRole('radio', { name: theme === 'light' ? 'Light' : 'Dark', exact: true }).check();
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  if (theme === 'forced') await page.emulateMedia({ forcedColors: 'active' });
  expect(await page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(theme === 'forced');
  expect(await page.locator('html').getAttribute('data-theme')).toBe(theme === 'light' ? 'light' : 'dark');

  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('omsat:transcribeAudio');
    ipcMain.handle('omsat:transcribeAudio', () => ({ text: 'Synthetic live draft for zoom checks.' }));
    ipcMain.removeHandler('omsat:setAlwaysOnTop');
    ipcMain.handle('omsat:setAlwaysOnTop', () => ({ error: 'Synthetic notice' }));
  });
  const note = page.getByRole('textbox', { name: 'Transcript' });
  await note.fill('Synthetic note with an editable caret.');
  await page.getByRole('button', { name: 'Start Recording' }).click();
  await page.getByTestId('draft-text').waitFor({ timeout: 15000 });
  const check = async () => {
    // A real in-app notice must be present during each geometry measurement.
    await page.getByRole('button', { name: /pin window/i }).click();
    await page.getByText(/Window pin failed: Synthetic notice/).first().waitFor();
    await note.scrollIntoViewIfNeeded();
    const geometry = await usableLines(note);
    expect(geometry.lines).toBeGreaterThanOrEqual(4);
    expect(geometry.width).toBeGreaterThan(0);
    expect(geometry.viewportOverflow).toBe(false);
    expect(await reachable(page, note)).toBe(true);
    for (const name of ['Stop and review', 'Copy finalized text', 'New Session']) {
      expect(await reachable(page, page.getByRole('button', { name, exact: true }))).toBe(true);
    }
    const stop = page.getByRole('button', { name: 'Stop Recording' });
    expect(await stop.isEnabled()).toBe(true);
    expect(await reachable(page, stop)).toBe(true);
    expect(await note.inputValue()).toBe('Synthetic note with an editable caret.');
  };

  for (let i = 0; i < 3; i++) {
    const invoked = await app.evaluate(({ Menu, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const item = Menu.getApplicationMenu()?.items.flatMap(entry => entry.submenu?.items ?? [])
        .find(entry => entry.role?.toLowerCase() === 'zoomin');
      if (!item || !win) return false;
      item.click({}, win, win.webContents);
      return true;
    });
    expect(invoked).toBe(true);
  }
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBeGreaterThan(1);
  await check();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(2));
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBeCloseTo(2);
  await check();
  const reset = await app.evaluate(({ Menu, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const item = Menu.getApplicationMenu()?.items.flatMap(entry => entry.submenu?.items ?? [])
      .find(entry => entry.role?.toLowerCase() === 'resetzoom');
    if (!item || !win) return false;
    item.click({}, win, win.webContents);
    return true;
  });
  expect(reset).toBe(true);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBeCloseTo(1);
  await check();
}, 90000);
