import { afterEach, expect, test } from 'vitest';
import type { Locator, Page } from 'playwright';
import { launchSession, type Session } from './closeout-electron-helper';

let session: Session | undefined;

afterEach(async () => {
  if (session) await session.close();
  session = undefined;
}, 15000);

/** Check text has painted, unclipped geometry through every overflow ancestor. */
async function visibleTextGeometry(locator: Locator) {
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0);
    const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    let clip = viewport;
    for (let ancestor: HTMLElement | null = element as HTMLElement; ancestor; ancestor = ancestor.parentElement) {
      const computed = getComputedStyle(ancestor);
      if (computed.display === 'none' || computed.visibility !== 'visible' || Number(computed.opacity) === 0) {
        return { visible: false, rects: rects.length, reason: 'hidden ancestor' };
      }
      if (/(hidden|clip|scroll|auto)/.test(computed.overflowX + ' ' + computed.overflowY)) {
        const bounds = ancestor.getBoundingClientRect();
        if (/(hidden|clip|scroll|auto)/.test(computed.overflowX)) {
          clip = { ...clip, left: Math.max(clip.left, bounds.left), right: Math.min(clip.right, bounds.right) };
        }
        if (/(hidden|clip|scroll|auto)/.test(computed.overflowY)) {
          clip = { ...clip, top: Math.max(clip.top, bounds.top), bottom: Math.min(clip.bottom, bounds.bottom) };
        }
      }
    }
    return {
      visible: style.fontSize !== '0px' && rects.length > 0 && rects.every(rect =>
        rect.left >= clip.left - 1 && rect.right <= clip.right + 1 &&
        rect.top >= clip.top - 1 && rect.bottom <= clip.bottom + 1),
      rects: rects.length,
      reason: 'painted text must fit its viewport and clipping ancestors',
    };
  });
}

/** Exercise a real hit point, failing if another element overlays the button. */
async function hitAndClick(page: Page, button: Locator) {
  const box = await button.boundingBox();
  expect(box).not.toBeNull();
  const point = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
  expect(await button.evaluate((element, p) => element.contains(document.elementFromPoint(p.x, p.y)), point)).toBe(true);
  await page.mouse.click(point.x, point.y);
}

test('native handoff shows its scope, waits for finalization, reports failures, and restores focus', async () => {
  session = await launchSession();
  const { app, page } = session;
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 650));

  // Both clipboard routes are replaced before any UI interaction. Neither one
  // forwards to the host clipboard. The probe and IPC fixture are per-window
  // and are destroyed with this owned Electron session.
  await page.evaluate(() => {
    const probe = { writes: [] as string[], fallbackCalls: 0, allowWrite: false };
    (window as any).__handoffClipboard = probe;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => {
        probe.writes.push(text);
        if (!probe.allowWrite) throw new Error('Synthetic clipboard denial');
      } },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: (_command: string) => { probe.fallbackCalls += 1; return false; },
    });
  });
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('omsat:transcribeAudio');
    const probe = {
      mode: 'draft' as 'draft' | 'hold' | 'reject',
      calls: 0,
      pending: undefined as undefined | ((result: { text: string }) => void),
    };
    (globalThis as any).__handoffFixture = probe;
    ipcMain.handle('omsat:transcribeAudio', () => {
      probe.calls += 1;
      if (probe.mode === 'draft') return { text: 'Synthetic draft extension.' };
      if (probe.mode === 'reject') return { error: 'Synthetic interval unavailable', code: 'FIXTURE_LOSS' };
      return new Promise<{ text: string }>((resolve) => { probe.pending = resolve; });
    });
  });

  const note = page.getByRole('textbox', { name: 'Transcript' });
  const original = 'Findings: 5 mm';
  await note.fill(original);
  await hitAndClick(page, page.getByRole('button', { name: 'Start Recording' }));
  await page.getByRole('button', { name: 'Stop Recording' }).waitFor({ timeout: 10000 });

  // The launcher supplies a voiced synthetic WAV long enough for the first
  // six-second draft. This test never reads or sends clinical data.
  const label = page.getByText(/draft.*excluded from copy/i);
  await label.waitFor({ timeout: 14000 });
  const count = page.getByText('Committed characters: 14', { exact: true });
  expect((await visibleTextGeometry(label)).visible).toBe(true);
  expect((await visibleTextGeometry(count)).visible).toBe(true);
  const partial = page.getByRole('button', { name: 'Copy finalized text' });
  expect(await partial.isEnabled()).toBe(true);

  await app.evaluate(() => { (globalThis as any).__handoffFixture.mode = 'hold'; });
  const review = page.getByRole('button', { name: 'Stop and review' });
  await review.focus();
  expect(await review.evaluate(element => element === document.activeElement)).toBe(true);
  await hitAndClick(page, review);
  await expect.poll(() => app.evaluate(() => Boolean((globalThis as any).__handoffFixture.pending)), { timeout: 8000 }).toBe(true);
  const waiting = page.getByText(/waiting for final transcription/i);
  await waiting.waitFor();
  expect((await visibleTextGeometry(waiting)).visible).toBe(true);
  expect(await note.evaluate(element => element === document.activeElement)).toBe(true);
  expect(await page.evaluate(() => (window as any).__handoffClipboard.writes)).toEqual([]);
  expect(await note.inputValue()).toBe(original);

  await app.evaluate(() => {
    const fixture = (globalThis as any).__handoffFixture;
    if (!fixture.pending) throw new Error('Final callback is not held');
    fixture.pending({ text: 'Final synthetic sentence.' });
    fixture.pending = undefined;
  });
  const ready = page.getByText(/ready to review/i);
  await ready.waitFor({ timeout: 10000 });
  expect((await visibleTextGeometry(ready)).visible).toBe(true);
  const finalized = await note.inputValue();
  expect(finalized).toContain(original);
  expect(finalized).toContain('Final synthetic sentence.');
  expect(await page.evaluate(() => (window as any).__handoffClipboard.writes)).toEqual([]);

  const copy = page.getByRole('button', { name: 'Copy', exact: true });
  await hitAndClick(page, copy);
  const failed = page.getByText('Could not copy to clipboard.', { exact: true });
  await failed.waitFor();
  expect((await visibleTextGeometry(failed)).visible).toBe(true);
  expect(await page.evaluate(() => (window as any).__handoffClipboard.writes)).toEqual([finalized]);
  expect(await page.evaluate(() => (window as any).__handoffClipboard.fallbackCalls)).toBe(1);
  expect(await note.inputValue()).toBe(finalized);
  expect(await copy.evaluate(element => element === document.activeElement)).toBe(true);
  expect(await page.locator('textarea').count()).toBe(1);

  const selectAll = page.getByRole('button', { name: 'Select All' });
  await selectAll.focus();
  expect(await selectAll.evaluate(element => element === document.activeElement)).toBe(true);
  await page.keyboard.press('Enter');
  expect(await note.evaluate(element => element === document.activeElement)).toBe(true);
  expect(await note.evaluate((element: HTMLTextAreaElement) => [element.selectionStart, element.selectionEnd])).toEqual([0, finalized.length]);

  await page.evaluate(() => { (window as any).__handoffClipboard.allowWrite = true; });
  const retry = page.getByRole('button', { name: 'Retry' });
  await hitAndClick(page, retry);
  await page.getByText('Copied to clipboard.', { exact: true }).waitFor();
  expect(await page.evaluate(() => (window as any).__handoffClipboard.writes)).toEqual([finalized, finalized]);
  expect(await copy.evaluate(element => element === document.activeElement)).toBe(true);

  // A second file-backed take is rejected through the same real IPC endpoint.
  await app.evaluate(() => { (globalThis as any).__handoffFixture.mode = 'reject'; });
  await hitAndClick(page, page.getByRole('button', { name: 'Start Recording' }));
  await page.getByRole('button', { name: 'Stop Recording' }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(2400);
  await hitAndClick(page, page.getByRole('button', { name: 'Stop and review' }));
  const incomplete = page.getByText(/review incomplete/i);
  await incomplete.waitFor({ timeout: 10000 });
  expect((await visibleTextGeometry(incomplete)).visible).toBe(true);
  expect(await page.getByRole('list', { name: 'Missing audio' }).innerText()).toMatch(/window|seconds/i);
  expect(await page.getByRole('button', { name: 'Copy available text' }).isEnabled()).toBe(true);
  expect(await note.inputValue()).toBe(finalized);

  // End the synthetic note through the public session control before closing
  // the owned window. The teardown does not depend on a second discard prompt.
  await page.getByRole('button', { name: 'New Session' }).click();
  await page.getByRole('dialog', { name: 'Start a new session?' })
    .getByRole('button', { name: 'Discard' }).click();
  await expect.poll(() => note.inputValue()).toBe('');
}, 120000);
