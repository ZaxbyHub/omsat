import { afterEach, expect, test } from 'vitest';
import { launchSession, type Session } from './closeout-electron-helper';

let session: Session | undefined;
afterEach(async () => {
  const current = session;
  session = undefined;
  await current?.close();
}, 15_000);

test('discard confirmation stays readable through opening, hover and focus', async () => {
  session = await launchSession();
  const { page } = session;
  const note = page.getByRole('textbox', { name: 'Transcript' });
  const opener = page.getByRole('button', { name: 'New Session', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Start a new session?' });
  const discard = dialog.getByRole('button', { name: 'Discard', exact: true });
  await note.fill('Synthetic note retained when confirmation is cancelled.');

  // Change only the CSS theme attribute maintained by ThemeProvider. No reload
  // or source-style overrides, so each frame uses the production tokens.
  for (const theme of ['light', 'dark']) {
    await page.evaluate(mode => { document.documentElement.dataset.theme = mode; }, theme);
    for (const reducedMotion of ['no-preference', 'reduce'] as const) {
      await page.emulateMedia({ reducedMotion, forcedColors: 'none' });
      const samplesPromise = page.evaluate(async () => {
        const samples: { time: number; fg: string; bg: string; filter: string; opacity: number }[] = [];
        let firstFrame: number | undefined;
        const until = performance.now() + 2500;
        return new Promise<typeof samples>(resolve => {
          const sample = (now: number) => {
            const button = [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')]
              .find(node => node.textContent?.trim() === 'Discard');
            if (button?.getClientRects().length) {
              firstFrame ??= now;
              const css = getComputedStyle(button);
              let opacity = 1;
              for (let ancestor: HTMLElement | null = button; ancestor; ancestor = ancestor.parentElement) {
                opacity *= Number(getComputedStyle(ancestor).opacity);
              }
              samples.push({
                time: now - firstFrame, fg: css.color, bg: css.backgroundColor, filter: css.filter, opacity,
              });
            }
            if ((firstFrame !== undefined && now - firstFrame >= 320) || now >= until) resolve(samples);
            else requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
      });
      await opener.press('Enter');
      await discard.waitFor();
      await discard.hover();
      await page.keyboard.press('Tab');
      const samples = await samplesPromise;
      expect(samples.length, `${theme}/${reducedMotion} frame count`).toBeGreaterThan(2);
      expect(samples.some(frame => frame.time >= 250)).toBe(true);
      expect(samples.some(frame => frame.filter !== 'none')).toBe(true);
      for (const frame of samples) {
        expect(frame.opacity, JSON.stringify(frame)).toBe(1);
        expect(contrast(frame.fg, frame.bg, frame.filter), `${theme}/${reducedMotion}: ${JSON.stringify(frame)}`)
          .toBeGreaterThanOrEqual(4.5);
      }
      await dialog.getByRole('button', { name: 'Keep' }).click();
    }
  }

  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await opener.press('Enter');
  await page.keyboard.press('Tab');
  expect(await discard.evaluate(node => {
    const css = getComputedStyle(node);
    return document.activeElement === node && node.matches(':focus-visible') &&
      css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0 &&
      css.outlineColor !== 'transparent' && css.outlineColor !== 'rgba(0, 0, 0, 0)';
  })).toBe(true);
  await dialog.getByRole('button', { name: 'Keep' }).click();
  expect(await note.inputValue()).toBe('Synthetic note retained when confirmation is cancelled.');
}, 65_000);

function contrast(fg: string, bg: string, filter: string): number {
  const brightness = /^brightness\(([\d.]+)\)$/.exec(filter);
  if (!brightness && filter !== 'none') throw new Error('Unhandled CSS filter: ' + filter);
  const scale = brightness ? Number(brightness[1]) : 1;
  const luminance = (css: string) => {
    const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(css);
    if (!rgb) throw new Error('Expected opaque CSS color: ' + css);
    const channels = rgb.slice(1).map(channel => {
      const srgb = Math.min(Number(channel) * scale, 255) / 255;
      return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const values = [luminance(fg), luminance(bg)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}
