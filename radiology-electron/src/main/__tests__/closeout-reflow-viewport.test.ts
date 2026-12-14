import { afterEach, expect, test } from 'vitest';
import { launchSession, type Session } from './closeout-electron-helper';

let session: Session | undefined;
afterEach(async () => {
  const current = session;
  session = undefined;
  if (!current) return;
  try {
    await current.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1);
    });
  } finally {
    await current.close();
  }
}, 15_000);

test('the compact editor keeps visible text and its caret clear of controls while the draft scrolls separately', async () => {
  session = await launchSession();
  const { app, page } = session;
  const longDraft = 'Synthetic'.repeat(28) + 'XXXX';
  await app.evaluate(({ BrowserWindow, ipcMain }, draft) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setSize(750, 550);
    win.webContents.setZoomFactor(2);
    ipcMain.removeHandler('omsat:transcribeAudio');
    ipcMain.handle('omsat:transcribeAudio', () => ({ text: draft }));
    ipcMain.removeHandler('omsat:setAlwaysOnTop');
    let pinAttempts = 0;
    ipcMain.handle('omsat:setAlwaysOnTop', () => ({
      error: ++pinAttempts === 1 ? 'Synthetic reflow notice' : 'Second synthetic reflow notice at the narrow width',
    }));
  }, longDraft);
  const note = page.getByRole('textbox', { name: 'Transcript' });
  const text = 'First line\nCaret line\nThird line\nFourth line';
  const viewport = await note.evaluate(node => {
    const geometry: { name: string; y: number; height: number; overflow: string }[] = [];
    for (let item: Element | null = node; item && geometry.length < 8; item = item.parentElement) {
      const css = getComputedStyle(item);
      const box = item.getBoundingClientRect();
      geometry.push({ name: item.className, y: box.y, height: box.height, overflow: css.overflowY });
    }
    return { width: innerWidth, height: innerHeight, geometry };
  });
  expect(viewport.geometry[0].height, JSON.stringify(viewport)).toBeGreaterThanOrEqual(104);
  await note.fill(text);
  await page.getByRole('button', { name: 'Start Recording' }).click();
  await page.getByRole('button', { name: 'Stop Recording' }).waitFor();
  await note.focus();
  await note.press('Control+Home');
  await note.press('ArrowDown');
  await note.press('End');
  const caret = await note.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd]);
  expect(caret).toEqual([21, 21]);

  const draft = page.getByTestId('draft-text');
  await draft.waitFor({ timeout: 15_000 });
  expect(await draft.textContent()).toContain(longDraft);
  await page.getByRole('button', { name: 'Pin window on top' }).click();
  const notice = page.getByText('Window pin failed: Synthetic reflow notice', { exact: true });
  await notice.waitFor();
  await page.getByRole('button', { name: 'Pin window on top' }).click();
  const second = page.getByText('Window pin failed: Second synthetic reflow notice at the narrow width', { exact: true });
  await second.waitFor();
  await note.focus();
  await note.scrollIntoViewIfNeeded();
  const actual = await note.evaluate((node: HTMLTextAreaElement) => {
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    const lineHeight = parseFloat(style.lineHeight);
    const top = box.top + node.clientTop + parseFloat(style.paddingTop) - node.scrollTop;
    const x = box.left + node.clientLeft + parseFloat(style.paddingLeft) + 8;
    const hit = (line: number) => document.elementFromPoint(x, top + lineHeight * (line - 0.5)) === node;
    const horizontalScroll = [...document.querySelectorAll<HTMLElement>('header, main, main *, footer')].filter(element => {
      const overflowX = getComputedStyle(element).overflowX;
      return /^(auto|scroll)$/.test(overflowX) && element.scrollWidth > element.clientWidth + 1;
    }).map(element => element.tagName + (element.id ? '#' + element.id : ''));
    return { hits: [hit(1), hit(2), hit(4)], horizontalScroll, caret: [node.selectionStart, node.selectionEnd] };
  });
  expect(actual.hits, 'first, caret and fourth line must all accept pointer hits').toEqual([true, true, true]);
  expect(actual.horizontalScroll).toEqual([]);
  expect(actual.caret).toEqual(caret);

  const noticeDocked = await notice.evaluate(element => {
    const toast = element.closest('.ui-toast-viewport');
    const workspace = document.querySelector('main');
    if (!toast || !workspace) return false;
    const toastBounds = toast.getBoundingClientRect();
    return toastBounds.left >= workspace.getBoundingClientRect().right && toastBounds.height > 0;
  });
  expect(noticeDocked, 'the visible notice must have space outside the working area').toBe(true);

  // Only visible notices own pointer hits. The empty column must remain
  // transparent to dialogs, which span the compact workspace and notice lane.
  await page.getByRole('button', { name: 'New Session', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: 'Start a new session?' });
  await confirm.waitFor();
  expect(await notice.evaluate(element => {
    const viewport = element.closest('.ui-toast-viewport');
    return viewport ? getComputedStyle(viewport).pointerEvents : null;
  })).toBe('none');
  const dismiss = page.locator('.ui-toast').filter({ has: notice }).getByRole('button', { name: /dismiss/i });
  expect(await dismiss.evaluate(element => getComputedStyle(element).pointerEvents)).toBe('auto');
  const dock = page.locator('.ui-toast-viewport');
  const viewportContent = await dock.evaluate(element => ({
    visibleWidth: element.clientWidth,
    contentHeight: element.scrollHeight,
    visibleHeight: element.clientHeight,
    bodyWidths: [...element.querySelectorAll('.ui-banner__body')].map(body => body.getBoundingClientRect().width),
  }));
  expect(viewportContent.bodyWidths).toHaveLength(2);
  expect(viewportContent.bodyWidths.every(width => width > viewportContent.visibleWidth * 0.66)).toBe(true);
  expect(viewportContent.contentHeight).toBeGreaterThan(viewportContent.visibleHeight);
  const secondDismiss = page.locator('.ui-toast').filter({ has: second }).getByRole('button', { name: /dismiss/i });
  await secondDismiss.scrollIntoViewIfNeeded();
  expect(await secondDismiss.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
  })).toBe(true);
  const discard = confirm.getByRole('button', { name: 'Discard', exact: true });
  await discard.scrollIntoViewIfNeeded();
  expect(await discard.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
  })).toBe(true);
  await confirm.getByRole('button', { name: 'Keep' }).click();
  expect((await note.inputValue()).startsWith(text)).toBe(true);

  const preview = await draft.evaluate(element => {
    const region = element.closest('[role="status"]');
    const candidates: HTMLElement[] = [element as HTMLElement];
    if (region instanceof HTMLElement && region !== element) candidates.push(region);
    return {
      live: region?.getAttribute('aria-live'),
      atomic: region?.getAttribute('aria-atomic'),
      hasIndependentLane: candidates.some(item => {
        const css = getComputedStyle(item);
        return /^(auto|scroll)$/.test(css.overflowY) && item.scrollHeight > item.clientHeight;
      }),
    };
  });
  expect(preview).toEqual({ live: 'polite', atomic: 'true', hasIndependentLane: true });

  // End the disposable take through the same renderer controls before quit.
  await page.getByRole('button', { name: 'Stop Recording' }).click();
  await page.getByRole('button', { name: 'Start Recording' }).waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'New Session', exact: true }).click();
  await confirm.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect.poll(() => note.inputValue()).toBe('');
}, 75_000);
