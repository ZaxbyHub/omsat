import { afterEach, expect, test } from 'vitest';
import { launchSession, type Session } from './closeout-electron-helper';

let session: Session | undefined;

afterEach(async () => {
  if (session) await session.close();
  session = undefined;
}, 15000);

const cases = [
  { name: 'forward selection', direction: 'forward' as const, collapsed: false },
  { name: 'backward selection', direction: 'backward' as const, collapsed: false },
  { name: 'collapsed mid-note caret', direction: 'none' as const, collapsed: true },
];

test.each(cases)('AC1: real speech commit preserves an earlier $name for the next edit', async ({ direction, collapsed }) => {
  session = await launchSession();
  const { page } = session;
  const note = page.getByRole('textbox', { name: 'Transcript' });
  const start = page.getByRole('button', { name: 'Start Recording' });
  const stop = page.getByRole('button', { name: 'Stop Recording' });

  const lines = Array.from({ length: 70 }, (_, index) =>
    index === 20 ? 'Opening 1.3 cm lesion with a smooth margin.' : `Line ${index} remains in this report.`);
  const before = lines.join('\n');
  const target = before.indexOf('Opening');
  const rangeStart = collapsed ? target + 3 : target;
  const rangeEnd = collapsed ? rangeStart : target + 'Opening'.length;

  await start.click();
  await stop.waitFor({ state: 'visible', timeout: 10000 });
  await note.fill(before);
  const initial = await note.evaluate((element: HTMLTextAreaElement, range) => {
    element.focus();
    element.scrollTop = 19 * Number.parseFloat(getComputedStyle(element).lineHeight);
    element.setSelectionRange(range.start, range.end, range.direction);
    return {
      active: document.activeElement === element,
      start: element.selectionStart,
      end: element.selectionEnd,
      direction: element.selectionDirection,
      scrollTop: element.scrollTop,
    };
  }, { start: rangeStart, end: rangeEnd, direction: collapsed ? 'none' : direction });
  expect(initial.active).toBe(true);
  expect(initial.start).toBe(rangeStart);
  expect(initial.end).toBe(rangeEnd);
  if (!collapsed) expect(initial.direction).toBe(direction);
  expect(initial.scrollTop).toBeGreaterThan(0);

  // Let the file-backed microphone contribute speech, then stop through the
  // app's keyboard-event entry point so the textarea retains focus.
  await page.waitForTimeout(2500);
  await page.evaluate(() => window.dispatchEvent(new Event('toggle-recording')));
  await start.waitFor({ state: 'visible', timeout: 30000 });
  await expect.poll(() => note.inputValue(), { timeout: 30000 }).not.toBe(before);
  const committed = await note.inputValue();
  expect(committed.startsWith(before)).toBe(true);
  expect(committed.length).toBeGreaterThan(before.length);

  const afterCommit = await note.evaluate((element: HTMLTextAreaElement) => ({
    active: document.activeElement === element,
    start: element.selectionStart,
    end: element.selectionEnd,
    direction: element.selectionDirection,
    scrollTop: element.scrollTop,
  }));
  expect(afterCommit.active).toBe(true);
  expect(afterCommit.start).toBe(rangeStart);
  expect(afterCommit.end).toBe(rangeEnd);
  expect(afterCommit.direction).toBe(initial.direction);
  expect(Math.abs(afterCommit.scrollTop - initial.scrollTop)).toBeLessThanOrEqual(1);

  await page.keyboard.type('Edited');
  const expectedPrefix = collapsed
    ? before.slice(0, rangeStart) + 'Edited' + before.slice(rangeStart)
    : before.slice(0, rangeStart) + 'Edited' + before.slice(rangeEnd);
  expect(await note.inputValue()).toBe(expectedPrefix + committed.slice(before.length));
}, 120000);

test('AC2 supplement: a real speech commit leaves an active Chromium composition intact once', async () => {
  session = await launchSession();
  const { page } = session;
  const note = page.getByRole('textbox', { name: 'Transcript' });
  const start = page.getByRole('button', { name: 'Start Recording' });
  const stop = page.getByRole('button', { name: 'Stop Recording' });
  const before = 'Opening 1.3 cm lesion with a smooth margin.';
  const startOffset = before.indexOf('Opening');
  const endOffset = startOffset + 'Opening'.length;

  await start.click();
  await stop.waitFor({ state: 'visible', timeout: 10000 });
  await note.fill(before);
  await note.evaluate((element: HTMLTextAreaElement, range) => {
    element.focus();
    element.setSelectionRange(range.start, range.end);
  }, { start: startOffset, end: endOffset });

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', {
    text: 'Composed finding',
    selectionStart: 'Composed finding'.length,
    selectionEnd: 'Composed finding'.length,
    replacementStart: startOffset,
    replacementEnd: endOffset,
  });
  await expect.poll(() => note.inputValue()).toContain('Composed finding');

  await page.waitForTimeout(2500);
  await page.evaluate(() => window.dispatchEvent(new Event('toggle-recording')));
  await start.waitFor({ state: 'visible', timeout: 30000 });
  const expected = 'Composed finding' + before.slice(endOffset);
  expect(await note.inputValue()).toBe(expected);
  await cdp.send('Input.insertText', { text: 'Composed finding' });
  await expect.poll(async () => (await note.inputValue()).length, { timeout: 5000 })
    .toBeGreaterThan(expected.length);
  const afterCommit = await note.inputValue();
  expect(afterCommit.startsWith(expected)).toBe(true);
  expect(afterCommit.indexOf('Composed finding')).toBe(afterCommit.lastIndexOf('Composed finding'));
  await cdp.detach();
}, 120000);
