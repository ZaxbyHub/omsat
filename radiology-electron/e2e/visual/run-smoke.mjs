#!/usr/bin/env node
// Driver for the Windows visual smoke (issue #64, AC6). Run from radiology-electron/ after
// `npm run build`:
//   node e2e/visual/run-smoke.mjs                      compare against the committed baselines
//   node e2e/visual/run-smoke.mjs --update-snapshots   re-record them (review the diff!)
// Extra arguments are passed to `playwright test`. The browser comes from
// `npx playwright install chromium` (dev / CI time); this driver never downloads anything.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fail = (msg) => {
  console.error(`run-smoke: ${msg}`);
  process.exit(1);
};

if (process.platform !== 'win32') {
  console.error('run-smoke: the pixel baselines are win32-only (e2e/visual/__screenshots__/win32); run this on Windows.');
  process.exit(2);
}

const renderer = join(APP, 'out/renderer');
if (!existsSync(join(renderer, 'index.html'))) fail('out/renderer/index.html is missing - run "npm run build" first');

// The built renderer bundles Lucide icon data, so its notice must ship with it (#64 P5).
const shipped = join(renderer, 'licenses/lucide-NOTICE.md');
if (!existsSync(shipped)) fail('out/renderer/licenses/lucide-NOTICE.md is missing - the Lucide notice is not shipped');
if (!readFileSync(shipped).equals(readFileSync(join(APP, 'src/renderer/src/ui/NOTICE.md')))) {
  fail('out/renderer/licenses/lucide-NOTICE.md differs from src/renderer/src/ui/NOTICE.md');
}

const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
const result = spawnSync(
  process.execPath,
  [cli, 'test', '--config', 'playwright.visual.config.ts', ...process.argv.slice(2)],
  { cwd: APP, stdio: 'inherit', env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' } }
);
if (result.error) fail(result.error.message);
process.exit(result.status ?? 1);
