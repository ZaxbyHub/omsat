import { afterEach, expect, test } from 'vitest';
import type { Locator } from 'playwright';
import { launchSession, type Session } from './closeout-electron-helper';

let session: Session | undefined;
afterEach(async () => {
  if (session) await session.close();
  session = undefined;
}, 15000);

async function editorGeometry(note: Locator) {
  return note.evaluate((input: HTMLTextAreaElement) => {
    const css = getComputedStyle(input);
    const rect = input.getBoundingClientRect();
    let top = Math.max(0, rect.top);
    let bottom = Math.min(innerHeight, rect.bottom);
    for (let ancestor = input.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
        const box = ancestor.getBoundingClientRect();
        top = Math.max(top, box.top);
        bottom = Math.min(bottom, box.bottom);
      }
    }
    const padding = Number.parseFloat(css.paddingTop) + Number.parseFloat(css.paddingBottom);
    return {
      lines: (Math.max(0, bottom - top) - padding) / Number.parseFloat(css.lineHeight),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      focused: document.activeElement === input,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd,
      value: input.value,
    };
  });
}

test('a growing, unbroken live draft preserves the editor and controls through commit', async () => {
  session = await launchSession();
  const { app, page } = session;
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(750, 550));
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('omsat:transcribeAudio');
    const fixture = { text: 'short preview', calls: 0 };
    (globalThis as any).__reflowFixture = fixture;
    ipcMain.handle('omsat:transcribeAudio', () => {
      fixture.calls += 1;
      return { text: fixture.text };
    });
  });
  const note = page.getByRole('textbox', { name: 'Transcript' });
  const original = 'Synthetic editable note.';
  await note.fill(original);
  await page.getByRole('button', { name: 'Start Recording' }).click();

  const assertEditor = async () => {
    await note.scrollIntoViewIfNeeded();
    await note.focus();
    await note.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(9, 9));
    const actual = await editorGeometry(note);
    expect(actual.lines).toBeGreaterThanOrEqual(4);
    expect(actual.overflow).toBe(false);
    expect(actual.focused).toBe(true);
    expect([actual.selectionStart, actual.selectionEnd]).toEqual([9, 9]);
    expect(actual.value.startsWith(original)).toBe(true);
    for (const name of ['Stop and review', 'Copy finalized text', 'New Session']) {
      const button = page.getByRole('button', { name, exact: true });
      await button.scrollIntoViewIfNeeded();
      expect(await button.evaluate(element => {
        const b = element.getBoundingClientRect();
        const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
        return b.width > 0 && b.height > 0 && Boolean(hit && element.contains(hit));
      })).toBe(true);
    }
  };

  await assertEditor();
  await expect.poll(() => page.getByTestId('draft-text').textContent(), { timeout: 15000 }).toContain('short preview');
  await assertEditor();
  const longDraft = 'Synthetic'.repeat(28) + 'XXXX';
  expect(longDraft.length).toBe(256);
  await app.evaluate((_, text) => { (globalThis as any).__reflowFixture.text = text; }, longDraft);
  const draft = page.getByTestId('draft-text');
  await expect.poll(() => draft.textContent(), { timeout: 16000 }).toContain(longDraft);
  await assertEditor();
  expect(await draft.evaluate(element => {
    const preview = element.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(element);
    const lines = Array.from(text.getClientRects()).filter(rect => rect.width > 0);
    return lines.length > 0 && lines.every(rect =>
      rect.left >= preview.left - 1 && rect.right <= preview.right + 1);
  })).toBe(true);

  await page.getByRole('button', { name: 'Stop and review' }).click();
  await page.getByRole('button', { name: 'Start Recording' }).waitFor({ timeout: 15000 });
  await expect.poll(() => note.inputValue()).toContain(longDraft);
  await note.scrollIntoViewIfNeeded();
  const result = await editorGeometry(note);
  expect(result.lines).toBeGreaterThanOrEqual(4);
  expect(result.overflow).toBe(false);
}, 90000);
