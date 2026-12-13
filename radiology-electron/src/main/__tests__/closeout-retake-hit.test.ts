import { afterEach, expect, test } from 'vitest';
import type { Locator } from 'playwright';
import { launchSession, type Session } from './closeout-electron-helper';
import { watchStopRecording } from './closeout-capture-helper';

let session: Session | undefined;

afterEach(async () => {
  if (session) await session.close();
  session = undefined;
}, 15000);

const matrix = [
  { width: 750, height: 550, noticeCount: 1 },
  { width: 750, height: 550, noticeCount: 3 },
  { width: 900, height: 650, noticeCount: 1 },
  { width: 900, height: 650, noticeCount: 3 },
] as const;

test.each(matrix)('AC2: $width×$height, $noticeCount notices, both themes and five real hit points', async ({ width, height, noticeCount }) => {
  session = await launchSession();
  const { app, page } = session;
  const stopInvocations = await watchStopRecording(app);
  await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(size.width, size.height), { width, height });
  await page.evaluate(() => {
    const probe = { streams: [] as MediaStream[], stops: 0, starts: 0 };
    (window as any).__captureProbe = probe;
    const devices = navigator.mediaDevices;
    const original = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (...args: Parameters<typeof original>) => {
      probe.starts += 1;
      const stream = await original(...args);
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => { probe.stops += 1; stop(); };
      }
      probe.streams.push(stream);
      return stream;
    };
  });

  const start = page.getByRole('button', { name: 'Start Recording' });
  const stop = page.getByRole('button', { name: 'Stop Recording' });
  const alerts = page.getByRole('alert');
  const startsBefore = await page.evaluate(() => (window as any).__captureProbe.starts);
  await start.click();
  await stop.waitFor({ state: 'visible', timeout: 10000 });

  // Use the browser's real fake microphone, backed by the bounded WAV selected by
  // launchSession. Dispatch the same ended-track event the device delivers on unplug.
  await page.evaluate(() => {
    const probe = (window as any).__captureProbe;
    const stream = probe.streams.at(-1) as MediaStream | undefined;
    if (!stream) throw new Error('AC2 requires the file-backed microphone stream');
    stream.getAudioTracks()[0].dispatchEvent(new Event('mute'));
  });
  await start.waitFor({ state: 'visible', timeout: 10000 });
  await alerts.getByText(/microphone disconnected/i).waitFor({ state: 'visible' });
  await expect.poll(() => page.evaluate(() => (window as any).__captureProbe.stops), { timeout: 5000 }).toBe(1);

  const notices = alerts.locator('[data-toast-id]');
  if (noticeCount === 3) {
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers;
      const channel = 'omsat:transcribeAudio';
      const original = handlers.get(channel);
      if (typeof original !== 'function') throw new Error('Missing registered transcription handler');
      let failedWindows = 0;
      handlers.set(channel, function (this: unknown, ...args: unknown[]) {
        if (failedWindows >= 2) return original.apply(this, args);
        failedWindows += 1;
        return { error: `Synthetic unavailable window ${failedWindows}`, code: 'FIXTURE_LOST_WINDOW' };
      });
    });
    for (const expectedCount of [2, 3]) {
      await start.click();
      await stop.waitFor({ state: 'visible' });
      // A bounded file-backed take supplies at least one voiced final window.
      await page.waitForTimeout(2500);
      await stop.click();
      await expect.poll(() => notices.count()).toBe(expectedCount);
    }
  } else {
    await expect.poll(() => notices.count()).toBe(1);
  }

  const points = [
    { name: 'center', x: 0.5, y: 0.5 },
    { name: 'upper-left inset', x: 0.2, y: 0.2 },
    { name: 'upper-right inset', x: 0.8, y: 0.2 },
    { name: 'lower-left inset', x: 0.2, y: 0.8 },
    { name: 'lower-right inset', x: 0.8, y: 0.8 },
  ];

  const clickAt = async (button: Locator, name: string, point: (typeof points)[number]) => {
    const box = await button.boundingBox();
    expect(box, `AC2: ${name} must be laid out at ${point.name}`).not.toBeNull();
    const x = box!.x + box!.width * point.x;
    const y = box!.y + box!.height * point.y;
    const hit = await page.evaluate(({ x: px, y: py }) => {
      const element = document.elementFromPoint(px, py);
      return element?.closest('button')?.getAttribute('aria-label') ?? null;
    }, { x, y });
    expect(hit, `AC2: ${point.name} must hit ${name} through the active notices`).toBe(name);
    await page.mouse.click(x, y);
  };

  for (const theme of ['light', 'dark'] as const) {
    await page.getByRole('button', { name: 'Open settings' }).click();
    await page.getByTestId(`theme-${theme}`).check();
    await page.getByRole('button', { name: 'Close' }).click();
    expect(await page.locator('html').getAttribute('data-theme')).toBe(theme);

    for (const point of points) {
      const startsAtRetry = await page.evaluate(() => (window as any).__captureProbe.starts);
      await clickAt(start, 'Start Recording', point);
      await stop.waitFor({ state: 'visible', timeout: 10000 });
      expect(await page.evaluate(() => (window as any).__captureProbe.starts)).toBe(startsAtRetry + 1);
      expect(await notices.count()).toBe(noticeCount);

      const stopsBefore = await page.evaluate(() => (window as any).__captureProbe.stops);
      const finalizationsBefore = await stopInvocations();
      await clickAt(stop, 'Stop Recording', point);
      await start.waitFor({ state: 'visible', timeout: 10000 });
      await expect.poll(() => page.evaluate(() => (window as any).__captureProbe.stops), { timeout: 5000 }).toBe(stopsBefore + 1);
      await expect.poll(stopInvocations, { timeout: 5000 }).toBe(finalizationsBefore + 1);
      await expect.poll(() => notices.count()).toBe(noticeCount);
    }
  }

  expect(await page.evaluate(() => (window as any).__captureProbe.starts)).toBe(startsBefore + 11 + (noticeCount === 3 ? 2 : 0));
  for (let remaining = noticeCount; remaining > 0; remaining -= 1) {
    await alerts.getByRole('button', { name: 'Dismiss notification' }).last().click();
    await expect.poll(() => notices.count()).toBe(remaining - 1);
  }
}, 180000);
