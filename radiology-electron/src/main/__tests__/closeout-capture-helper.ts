import type { ElectronApplication } from 'playwright';

/** Count calls through the actual main-process stopRecording invoke handler. */
export async function watchStopRecording(app: ElectronApplication): Promise<() => Promise<number>> {
  await app.evaluate(({ ipcMain }) => {
    const channel = 'omsat:stopRecording';
    const handlers = (ipcMain as any)._invokeHandlers;
    if (!(handlers instanceof Map)) throw new Error('Electron invoke-handler map is unavailable');
    const original = handlers.get(channel);
    if (typeof original !== 'function') throw new Error(`Missing registered ${channel} handler`);

    const counter = { calls: 0 };
    (globalThis as any).__omsatStopRecordingCounter = counter;
    handlers.set(channel, function (this: unknown, ...args: unknown[]) {
      counter.calls += 1;
      return original.apply(this, args);
    });
  });
  return () => app.evaluate(() => (globalThis as any).__omsatStopRecordingCounter.calls as number);
}
