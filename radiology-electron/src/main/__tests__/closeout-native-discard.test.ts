import { afterEach, expect, test } from 'vitest';
import { launchSession, invokeRole, pauseOwnedWorker, type Session } from './closeout-electron-helper';

let session: Session | undefined;
afterEach(async () => {
  if (!session) return;
  await session.close();
  session = undefined;
}, 15000);

test.each(['reload', 'forcereload'])('%s cannot discard a dirty note without permission', async role => {
  session = await launchSession();
  const { app, page } = session;
  const note = page.getByRole('textbox', { name: 'Transcript' });
  await note.fill('The lesion measures 1.2 cm.');
  const oldUrl = page.url();
  const navigation = page.waitForEvent('domcontentloaded', { timeout: 5000 }).then(() => true, () => false);
  const invoked = await invokeRole(app, role);
  if (invoked) {
    expect(await navigation).toBe(false);
    const dialog = page.getByRole('dialog');
    await dialog.waitFor({ timeout: 5000 });
    await dialog.getByRole('button', { name: /keep/i }).click();
  }
  expect(await note.inputValue()).toBe('The lesion measures 1.2 cm.');
  expect(page.url()).toBe(oldUrl);
}, 70000);

test('a close request defaults to Keep and repeated requests preserve edited notes', async () => {
  session = await launchSession();
  const { app, page } = session;
  const note = page.getByRole('textbox', { name: 'Transcript' });
  await note.fill('Do not clear.');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ timeout: 5000 });
  const keep = dialog.getByRole('button', { name: /keep/i });
  expect(await keep.evaluate(e => document.activeElement === e)).toBe(true);
  await keep.click();
  expect(await note.inputValue()).toBe('Do not clear.');
  await note.fill('Edited after Keep.');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await dialog.waitFor({ timeout: 5000 });
  await dialog.getByRole('button', { name: /keep/i }).click();
  expect(await note.inputValue()).toBe('Edited after Keep.');
}, 70000);

test('Keep after app quit leaves the same note and capture running', async () => {
  session = await launchSession();
  const { app, page } = session;
  const note = page.getByRole('textbox', { name: 'Transcript' });
  await note.fill('The lesion measures 1.2 cm.');
  await page.getByRole('button', { name: 'Start Recording' }).click();
  await page.getByRole('button', { name: 'Stop Recording' }).waitFor({ timeout: 10000 });
  await app.evaluate(({ app }) => { setImmediate(() => app.quit()); });
  const keep = page.getByRole('button', { name: 'Keep' });
  await keep.click();
  expect(await note.inputValue()).toBe('The lesion measures 1.2 cm.');
  expect(await page.getByRole('button', { name: 'Stop Recording' }).isEnabled()).toBe(true);
  await page.getByRole('button', { name: 'Stop Recording' }).click();
  await page.getByRole('button', { name: 'Start Recording' }).waitFor({timeout:15000});
}, 70000);

test('the window can close after its renderer has terminated', async () => {
  session = await launchSession();
  const { app, page } = session;
  const child = app.process();
  const win = await app.browserWindow(page);
  await win.evaluate(window => new Promise<void>((resolve) => {
    window.webContents.once('render-process-gone', () => resolve());
    window.webContents.forcefullyCrashRenderer();
  }));
  await win.evaluate(window => { setImmediate(() => window.close()); });
  await expect.poll(() => child.exitCode, { timeout: 15000 }).toBe(0);
}, 70000);

test('Keep protects the note while an actual final window is pending', async () => {
  session = await launchSession();
  const { app, page } = session;
  const note = page.getByRole('textbox', { name: 'Transcript' });
  await note.fill('Original note.');
  await page.getByRole('button', { name: 'Start Recording' }).click();
  await page.getByRole('button', { name: 'Stop Recording' }).waitFor({ timeout: 10000 });
  // Capture a real final window from the short synthetic input.
  await page.waitForTimeout(2400);
  const resume = await pauseOwnedWorker(session);
  const dialog = page.getByRole('dialog', { name: 'Close OMSAT-C?' });
  try {
    await page.getByRole('button', { name: 'Stop Recording' }).click();
    const processing = page.getByText('Processing...', { exact: true });
    await processing.waitFor({ timeout: 3000 });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await dialog.getByRole('button', { name: 'Keep' }).click();
    expect(await note.inputValue()).toBe('Original note.');
    expect(await processing.isVisible()).toBe(true);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await dialog.waitFor({ timeout: 3000 });
  } finally {
    await resume();
  }
  await expect.poll(async () => {
    const value = await note.inputValue();
    return value.startsWith('Original note. ') && value.trim().length > 'Original note.'.length;
  }, { timeout: 10000 }).toBe(true);
  await dialog.waitFor({ state: 'hidden', timeout: 5000 });
  expect(page.isClosed()).toBe(false);
}, 85000);
