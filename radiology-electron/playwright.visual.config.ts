/**
 * Windows-only visual smoke (issue #64, AC6). Run through `node e2e/visual/run-smoke.mjs`
 * after `npm run build`; it serves the production renderer (out/renderer) from 127.0.0.1
 * and drives it in Playwright's bundled Chromium with the electronAPI stub seam
 * (e2e/visual/electron-api-stub.ts). The browser is downloaded at dev / CI time only
 * (`npx playwright install chromium`); the app itself never touches the network, and the
 * spec fails if the page requests anything off the loopback server.
 *
 * Determinism: fixed viewport and device scale, fonts pinned to faces that ship with
 * Windows (smoke.css), software rasterisation with grayscale text antialiasing, animations
 * disabled, caret hidden, focus blurred, pointer parked, and, while recording, the live
 * parts (elapsed timer, audio visualizer) masked.
 *
 * Budget: maxDiffPixelRatio 0.01 (1% of the 900x650 frame, about 5,850 pixels) with a
 * per-pixel colour threshold of 0.02 (Playwright's default is 0.2). Everything above pins
 * the pixels on one machine exactly (OMSAT_SMOKE_EXACT=1 runs with a zero-pixel budget to
 * check that); the 1% absorbs glyph antialiasing differences between Windows builds (a
 * developer machine vs windows-latest), which touch text edges only (pixelmatch also
 * skips the pixels it classifies as antialiasing). The low per-pixel threshold is what
 * makes the dark theme checkable: its surfaces sit a few luminance steps apart (canvas
 * #0f111a vs surface #171a25 is a pixelmatch delta of about 40, under the default 0.2
 * cut-off of about 1,400), so at the default a panel losing its surface token, exactly what
 * a dropped alpha-modifier utility does, would pass. What the smoke is for, a lost surface
 * or accent token, a moved or missing panel, a dialog or toast that does not render,
 * changes far more than 1%. A change confined to a 1px border or one short label can fit
 * under the budget; those are pinned by the jsdom specs (classes and tokens), not pixels.
 *
 * The whole-app sweep (issue #65: sweep.visual.ts, sweep-functional.visual.ts, sweep-lib.ts,
 * manifest.json) runs under this same config but passes zero tolerance on every capture
 * (maxDiffPixels 0, threshold 0) instead of the budget above, freezes the JavaScript
 * animations through the data-visual-freeze seam rather than masking them, and covers both
 * themes at three viewports. `node e2e/visual/run-smoke.mjs` runs the smoke only; `--all`
 * adds the sweep. Runbook: e2e/visual/README.md.
 */
import { defineConfig } from '@playwright/test';
import { writeToneWav } from './e2e/visual/fake-audio';

const PORT = Number(process.env.OMSAT_SMOKE_PORT || 4319);
const EXACT = process.env.OMSAT_SMOKE_EXACT === '1';
const toneWav = writeToneWav();

export default defineConfig({
  testDir: 'e2e/visual',
  testMatch: /.*\.visual\.ts$/,
  outputDir: 'e2e/visual/.results',
  snapshotPathTemplate: '{testDir}/__screenshots__/{platform}/{arg}{ext}',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 90_000,
  reporter: [['list']],
  expect: {
    timeout: 20_000,
    toHaveScreenshot: {
      ...(EXACT ? { maxDiffPixels: 0, threshold: 0 } : { maxDiffPixelRatio: 0.01, threshold: 0.02 }),
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
      stylePath: './e2e/visual/smoke.css',
    },
  },
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    browserName: 'chromium',
    headless: true,
    // The app window's content size (src/main/index.ts creates a 900x650 BrowserWindow).
    viewport: { width: 900, height: 650 },
    deviceScaleFactor: 1,
    colorScheme: 'dark',
    locale: 'en-US',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
    launchOptions: {
      args: [
        // Owned by this PR (issue #64), extended by #65.
        '--autoplay-policy=no-user-gesture-required',
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-audio-capture=${toneWav}`,
        // Pixel determinism across machines.
        '--disable-gpu',
        '--disable-lcd-text',
        '--force-color-profile=srgb',
        '--hide-scrollbars',
      ],
    },
  },
  webServer: {
    command: 'node e2e/visual/serve.mjs',
    url: `http://127.0.0.1:${PORT}/index.html`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: { OMSAT_SMOKE_PORT: String(PORT) },
  },
});
