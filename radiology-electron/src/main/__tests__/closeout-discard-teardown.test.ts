import { afterEach, expect, test } from 'vitest';
import { launchSession, type Session } from './closeout-electron-helper';

let session: Session | undefined;
let profile: string | undefined;
afterEach(async () => {
  if (session) await session.close();
  session = undefined;
  profile = undefined;
}, 15000);

test('confirmed exit ends the track and a new session can capture in the same isolated profile', async () => {
  session = await launchSession();
  profile = session.profile;
  const { app, page } = session;
  await page.getByRole('textbox', { name: 'Transcript' }).fill('Do not clear.');
  let stops = 0;
  await page.exposeFunction('reportOwnedTrackStop', () => { stops += 1; });
  await page.evaluate(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      const stream = await original(...args);
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => {
          void (window as any).reportOwnedTrackStop();
          stop();
        };
      }
      return stream;
    };
  });
  await page.getByRole('button', { name: 'Start Recording' }).click();
  await page.getByRole('button', { name: 'Stop Recording' }).waitFor({ timeout: 10000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ timeout: 5000 });
  const closed = page.waitForEvent('close', { timeout: 15000 });
  await Promise.all([closed, dialog.getByRole('button', { name: /discard/i }).click().catch((error: unknown) => {
    // Electron can close the window between delivering the actual click
    // and Playwright receiving its acknowledgement. The close event and
    // the independent track count below still have to succeed.
    if (!(error instanceof Error) || !/Target page, context or browser has been closed/.test(error.message)) throw error;
  })]);
  await expect.poll(() => stops, { timeout: 5000 }).toBe(1);
  await session.close();
  session = await launchSession(profile);
  const fresh = session.page;
  expect(await fresh.getByRole('textbox', { name: 'Transcript' }).inputValue()).toBe('');
  await fresh.getByRole('button', { name: 'Start Recording' }).click();
  await fresh.getByRole('button', { name: 'Stop Recording' }).waitFor({ timeout: 10000 });
  await fresh.getByRole('button', { name: 'Stop Recording' }).click();
  await fresh.getByRole('button', { name: 'Start Recording' }).waitFor({ timeout: 15000 });
}, 90000);

test('the clean idle window exits', async () => {
  session = await launchSession();
  profile = session.profile;
  const { app, page } = session;
  const closed = page.waitForEvent('close', { timeout: 15000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await closed;
  expect(page.isClosed()).toBe(true);
}, 70000);
