import { afterEach, expect, test } from 'vitest';
import { launchSession, type Session } from './closeout-electron-helper';
import { watchStopRecording } from './closeout-capture-helper';

let session: Session | undefined;

afterEach(async () => {
  if (session) await session.close();
  session = undefined;
}, 15000);

test('AC1: Training, Settings, Help and loading keep Stop reachable for every focus origin', async () => {
  session = await launchSession();
  const { app, page } = session;
  const stopInvocations = await watchStopRecording(app);
  await page.evaluate(async () => {
    const probe = { streams: [] as MediaStream[], stops: 0, starts: 0, loadingEvents: 0 };
    (window as any).__captureProbe = probe;
    window.electronAPI.on('backend-status', (_event: unknown, status: { status: string }) => {
      if (status.status === 'loading') probe.loadingEvents += 1;
    });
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

  const stop = page.getByRole('button', { name: 'Stop Recording' });
  const start = page.getByRole('button', { name: 'Start Recording' });
  const makeActive = async () => {
    await start.click();
    await stop.waitFor({ state: 'visible', timeout: 10000 });
  };
  const stopAndCount = async (before: number, input: 'keyboard' | 'pointer') => {
    const finalizationsBefore = await stopInvocations();
    const box = await stop.boundingBox();
    expect(box).not.toBeNull();
    if (input === 'keyboard') {
      await stop.focus();
      expect(await stop.evaluate((button) => button === document.activeElement)).toBe(true);
      await page.keyboard.press('Space');
    } else {
      await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
    }
    await start.waitFor({ state: 'visible', timeout: 10000 });
    await expect.poll(() => page.evaluate(() => (window as any).__captureProbe.stops), { timeout: 5000 }).toBe(before + 1);
    await expect.poll(stopInvocations, { timeout: 5000 }).toBe(finalizationsBefore + 1);
  };
  const focus = async (origin: 'editor' | 'button' | 'body') => {
    if (origin === 'editor') await page.getByRole('textbox', { name: 'Transcript' }).focus();
    if (origin === 'button') await stop.focus();
    if (origin === 'body') await page.evaluate(() => {
      document.body.tabIndex = -1;
      document.body.focus();
    });
  };

  const failures: string[] = [];
  for (const focusOrigin of ['editor', 'button', 'body'] as const) {
    for (const action of ['Training', 'Settings', 'Help', 'loading'] as const) {
      await makeActive();
      const before = await page.evaluate(() => (window as any).__captureProbe.stops);
      const finalizationsBefore = await stopInvocations();
      await focus(focusOrigin);
      if (action === 'Training') {
        await page.keyboard.press('F2');
      } else if (action === 'Settings') {
        await page.getByRole('button', { name: 'Open settings' }).click();
      } else if (action === 'Help') {
        await page.getByRole('button', { name: 'Show keyboard shortcuts' }).click();
      } else {
        const priorEvents = await page.evaluate(() => (window as any).__captureProbe.loadingEvents);
        // Send the real status channel without restarting the real worker or dropping
        // the file-backed capture under test.
        await app.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows()[0].webContents.send('backend-status', {
            status: 'loading', message: 'Synthetic loading transition',
          });
        });
        await expect.poll(() => page.evaluate(() => (window as any).__captureProbe.loadingEvents)).toBe(priorEvents + 1);
      }

      const box = await stop.boundingBox();
      const hit = box ? await page.evaluate(({ x, y }) => {
        const element = document.elementFromPoint(x, y);
        return element?.closest('button')?.getAttribute('aria-label') ?? null;
      }, { x: box.x + box.width / 2, y: box.y + box.height / 2 }) : null;
      if (!box || hit !== 'Stop Recording' || !(await stop.isEnabled())) {
        failures.push(`${focusOrigin} focus + ${action}: Stop center hit ${String(hit)}`);
        // Continue through every action even when the baseline has an overlay
        // regression. Escape dismisses modal surfaces. If capture is still live,
        // Space then stops it through the normal keyboard contract.
        await page.keyboard.press('Escape');
        if (await stop.isVisible()) {
          await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
          await page.keyboard.press('Space');
        }
        await start.waitFor({ state: 'visible', timeout: 10000 });
        await expect.poll(() => page.evaluate(() => (window as any).__captureProbe.stops), { timeout: 5000 }).toBe(before + 1);
        await expect.poll(stopInvocations, { timeout: 5000 }).toBe(finalizationsBefore + 1);
      } else {
        await stopAndCount(before, focusOrigin === 'button' ? 'keyboard' : 'pointer');
      }

      if (action === 'Settings' || action === 'Help') await page.keyboard.press('Escape');
      if (action === 'Training' && await page.getByRole('button', { name: 'Exit Training Mode' }).count()) {
        await page.getByRole('button', { name: 'Exit Training Mode' }).click();
      }
      if (action === 'loading') {
        await app.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows()[0].webContents.send('backend-status', { status: 'ready', message: 'Ready' });
        });
        await page.getByText('Ready', { exact: true }).first().waitFor({ timeout: 5000 });
      }
    }
  }

  // The mode may be enabled once idle, but no new file-backed track may start
  // through the advertised Space shortcut while Training is active.
  await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
  await page.keyboard.press('F2');
  const startsBeforeTraining = await page.evaluate(() => (window as any).__captureProbe.starts);
  await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); });
  await page.keyboard.press('Space');
  await page.waitForTimeout(100);
  expect(await start.isVisible()).toBe(true);
  expect(await page.evaluate(() => (window as any).__captureProbe.starts)).toBe(startsBeforeTraining);
  expect(failures, 'AC1: Stop must survive every active-capture transition').toEqual([]);
}, 150000);
