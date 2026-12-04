// @vitest-environment node
/**
 * Lucide notice shipping (issue #64, prerequisite 5 carried from the #63 review).
 *
 * The re-skin puts vendored Lucide icon path data (src/ui/icons.tsx) into the renderer
 * bundle, and the Lucide ISC/MIT licence asks that its notice travel with every copy. The
 * renderer build emits src/ui/NOTICE.md byte for byte into out/renderer (a Vite plugin in
 * electron.vite.config.ts), and electron-builder packs all of out/ into the app. This pins
 * each link of that chain; the Windows visual smoke (e2e/visual/run-smoke.mjs) also checks
 * the built file after `npm run build`.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import config, { LUCIDE_NOTICE_FILE } from '../../../electron.vite.config';

const here = dirname(fileURLToPath(import.meta.url));
const APP = resolve(here, '../../..');
const NOTICE = resolve(here, '../src/ui/NOTICE.md');

describe('the Lucide notice ships with the renderer build', () => {
  it('the renderer bundles Lucide path data (the reason the notice must ship)', () => {
    const icons = readFileSync(resolve(here, '../src/ui/icons.tsx'), 'utf8');
    expect(icons).toMatch(/Lucide/);
    expect(icons).toContain("d: 'M18 6 6 18'");
    // The app reaches the icons through the barrel (Banner, StatusPill, Toast dismiss).
    expect(readFileSync(resolve(here, '../src/ui/index.ts'), 'utf8')).toMatch(/Feedback|Toast/);
  });

  it('the renderer build config runs the plugin, which emits NOTICE.md byte for byte', () => {
    const plugins = ((config as any).renderer.plugins as unknown[]).flat(Infinity) as Array<Record<string, any>>;
    const plugin = plugins.find((p) => p && p.name === 'omsat-ship-lucide-notice');
    expect(plugin, 'electron.vite.config.ts renderer.plugins must include shipLucideNotice()').toBeDefined();
    expect(plugin!.apply).toBe('build');

    const emitted: Array<Record<string, unknown>> = [];
    const cwd = process.cwd();
    process.chdir(APP); // the config resolves paths from the app directory, like electron-vite
    try {
      plugin!.generateBundle.call({ emitFile: (f: Record<string, unknown>) => emitted.push(f) });
    } finally {
      process.chdir(cwd);
    }
    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe('asset');
    expect(emitted[0].fileName).toBe(LUCIDE_NOTICE_FILE);
    expect(LUCIDE_NOTICE_FILE).toMatch(/^licenses\/lucide-NOTICE\.md$/);
    expect(Buffer.from(emitted[0].source as Uint8Array).equals(readFileSync(NOTICE))).toBe(true);
  });

  it('electron-builder packs out/ (so out/renderer and the notice are in the installed app)', () => {
    const yml = readFileSync(resolve(APP, 'electron-builder.yml'), 'utf8');
    const files = /"files"\s*:\s*\[([^\]]*)\]/.exec(yml);
    expect(files, 'electron-builder.yml must declare "files"').not.toBeNull();
    expect(files![1]).toMatch(/"out"/);
  });
});
