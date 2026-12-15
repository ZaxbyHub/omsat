import { expect, type Page } from '@playwright/test';

/** Forward a fixed number of callbacks from the synthetic microphone. */
export async function limitVisualCapture(page: Page, limit: number): Promise<void> {
  await page.evaluate((blocks) => {
    const target = window as Window & { __omsatVisualCapture?: { forwarded: number } };
    const capture = { forwarded: 0 };
    target.__omsatVisualCapture = capture;
    const create = AudioContext.prototype.createScriptProcessor;
    const process = Object.getOwnPropertyDescriptor(ScriptProcessorNode.prototype, 'onaudioprocess');
    const setProcessor = process?.set;
    if (!setProcessor) throw new Error('Visual capture requires a native audio callback setter');

    AudioContext.prototype.createScriptProcessor = function (...args) {
      const processor = create.apply(this, args);
      Object.defineProperty(processor, 'onaudioprocess', {
        configurable: true,
        get: process?.get,
        set(callback: ScriptProcessorNode['onaudioprocess']) {
          setProcessor.call(processor, callback && function (event: AudioProcessingEvent) {
            if (capture.forwarded >= blocks) return;
            callback.call(processor, event);
            capture.forwarded += 1;
          });
        },
      });
      return processor;
    };
  }, limit);
}

export async function expectVisualCapture(page: Page, blocks: number): Promise<void> {
  await expect.poll(() => page.evaluate(() =>
    (window as Window & { __omsatVisualCapture?: { forwarded: number } }).__omsatVisualCapture?.forwarded,
  )).toBe(blocks);
}
