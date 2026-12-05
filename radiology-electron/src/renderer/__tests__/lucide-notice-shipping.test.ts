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
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import config, { LUCIDE_NOTICE_FILE } from '../../../electron.vite.config';

// js-yaml 4 and app-builder-lib ship no usable types here, so both are loaded untyped. The matcher is
// electron-builder's own (app-builder-lib/out/fileMatcher), resolved through the electron-builder
// package so no extra dependency is declared.
const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (text: string) => unknown };
type Filter = (file: string, stat: { isDirectory(): boolean }) => boolean;
interface Matcher {
  readonly isSpecifiedAsEmptyArray: boolean;
  isEmpty(): boolean;
  containsOnlyIgnore(): boolean;
  prependPattern(p: string): void;
  createFilter(): Filter;
}
const { FileMatcher } = createRequire(requireFromHere.resolve('electron-builder'))('app-builder-lib/out/fileMatcher') as {
  FileMatcher: new (from: string, to: string, expand: (p: string) => string, patterns?: string[] | string | null) => Matcher;
};

const here = dirname(fileURLToPath(import.meta.url));
const APP = resolve(here, '../../..');
const NOTICE = resolve(here, '../src/ui/NOTICE.md');
const NOTICE_PACKED = `out/renderer/${LUCIDE_NOTICE_FILE}`;
const BS = String.fromCharCode(92);

/** Config sections that may carry their own `files` (platform and target options). Any of them
 * declaring `files` is an unanalysed shape, so the check refuses it instead of passing silently. */
function sectionsWithOwnFiles(cfg: Record<string, unknown>): string[] {
  return Object.entries(cfg)
    .filter(([k, v]) => k !== 'files' && v !== null && typeof v === 'object' && !Array.isArray(v) && 'files' in v)
    .map(([k]) => k);
}

/**
 * Whether the notice survives electron-builder's own `files` filter, decided the way the packager's
 * copy does: patterns are normalised by FileMatcher (./ prefix, backslashes, `.` segments), an
 * ignore-only list gets the implicit leading `**` + `/` + `*`, and a directory that fails the filter
 * is never descended into. So the notice ships only if every directory above it and the file pass.
 * Returns the problems found (empty when the notice ships).
 */
function noticeProblems(configText: string, noticePath: string): string[] {
  const cfg = (yaml.load(configText) ?? {}) as Record<string, unknown>;
  const problems = sectionsWithOwnFiles(cfg).map((k) => `section "${k}" declares its own files (not analysed)`);
  // The packager resolves the app dir from `directories.app` and merges an `extends` base config;
  // neither is analysed here, so a config using them is refused rather than judged on the wrong tree.
  if (cfg.extends != null) problems.push('"extends" is set (base config not analysed)');
  if ((cfg.directories as { app?: unknown } | undefined)?.app != null) {
    problems.push('"directories.app" is set (the app dir is not the project dir; not analysed)');
  }
  const files = cfg.files;
  if (!Array.isArray(files)) return [...problems, '"files" must be a list'];
  files.forEach((e, i) => {
    if (typeof e !== 'string') problems.push(`files[${i}] is not a string (object file sets are not analysed)`);
  });
  if (problems.length > 0) return problems;
  const matcher = new FileMatcher(APP, APP, (p) => p, files as string[]);
  // As getMainFileMatchers: an explicit empty array (files: []) gets no implicit `**` + `/` + `*`.
  if (!matcher.isSpecifiedAsEmptyArray && (matcher.isEmpty() || matcher.containsOnlyIgnore())) matcher.prependPattern('**/*');
  const filter = matcher.createFilter();
  const parts = noticePath.split('/');
  parts.forEach((_, k) => {
    const rel = parts.slice(0, k + 1).join('/');
    const isDir = k < parts.length - 1;
    if (!filter(resolve(APP, rel), { isDirectory: () => isDir })) problems.push(`${rel} is excluded by the files filter`);
  });
  return problems;
}

describe('the Lucide notice ships with the renderer build', () => {
  it('the renderer bundles Lucide path data (the reason the notice must ship)', () => {
    const icons = readFileSync(resolve(here, '../src/ui/icons.tsx'), 'utf8');
    expect(icons).toMatch(/Lucide/);
    expect(icons).toContain("d: 'M18 6 6 18'");
    // The app reaches the icons through the barrel: it re-exports Icon, and the components that
    // draw Lucide paths in the app (Banner / StatusPill in Feedback, the Toast dismiss) are exported too.
    const barrel = readFileSync(resolve(here, '../src/ui/index.ts'), 'utf8');
    expect(barrel).toMatch(/export\s*\{[^}]*\bIcon\b[^}]*\}\s*from\s*'\.\/icons'/);
    for (const mod of ['Feedback', 'Toast']) {
      expect(barrel, `the barrel must export ./${mod}`).toMatch(new RegExp(`from\\s*'\\./${mod}'`));
      expect(readFileSync(resolve(here, `../src/ui/${mod}.tsx`), 'utf8'), `${mod}.tsx must use the icons`).toMatch(/from '\.\/icons'/);
    }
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
    expect((yaml.load(yml) as { files?: unknown }).files, 'electron-builder.yml must declare "files" including out').toContain('out');
    expect(noticeProblems(yml, NOTICE_PACKED)).toEqual([]);
  });

  it("the check runs electron-builder's matcher over parsed YAML: it rejects every way to exclude the notice and allows unrelated exclusions", () => {
    const asYaml = (...entries: string[]): string => `files:\n${entries.map((e) => `  - ${JSON.stringify(e)}`).join('\n')}\n`;
    expect(noticeProblems(asYaml('out', 'resources'), NOTICE_PACKED)).toEqual([]);
    for (const bad of [
      '!out/renderer/licenses',
      '!out/renderer/licenses/',
      '!out/renderer/./licenses/**',
      ['!out', 'renderer', 'licenses', '**'].join(BS),
      '!**/[l]ucide-NOTICE.md',
      '!**/*.md',
      '!out/renderer',
    ]) {
      expect(noticeProblems(asYaml('out', bad), NOTICE_PACKED), bad).not.toEqual([]);
    }
    for (const ok of ['!out/main/**', '!**/*.map']) {
      expect(noticeProblems(asYaml('out', ok, 'resources'), NOTICE_PACKED), ok).toEqual([]);
    }
  });

  it('an empty `files` list ships nothing, and an ignore-only list keeps the implicit include-all', () => {
    expect(noticeProblems('files: []\n', NOTICE_PACKED)).not.toEqual([]);
    expect(noticeProblems('files:\n  - "!**/*.map"\n', NOTICE_PACKED)).toEqual([]);
  });

  it('refuses shapes it cannot analyse: object file sets, a non-list `files`, and per-platform `files`', () => {
    expect(noticeProblems('files:\n  - out\n  - from: a\n    to: b\n', NOTICE_PACKED).join()).toMatch(/files\[1\] is not a string/);
    expect(noticeProblems('files: out\n', NOTICE_PACKED).join()).toMatch(/must be a list/);
    expect(noticeProblems('files:\n  - out\nextends: base.yml\n', NOTICE_PACKED).join()).toContain('"extends" is set');
    expect(noticeProblems('files:\n  - out\ndirectories:\n  app: dist\n', NOTICE_PACKED).join()).toContain('"directories.app" is set');
    expect(noticeProblems('files:\n  - out\ndirectories:\n  output: release\n', NOTICE_PACKED)).toEqual([]);
    for (const section of ['win', 'mac', 'linux', 'nsis']) {
      const text = `files:\n  - out\n${section}:\n  files:\n    - "!**/*.md"\n`;
      expect(noticeProblems(text, NOTICE_PACKED).join(), section).toContain(`section "${section}" declares its own files`);
    }
  });
});
