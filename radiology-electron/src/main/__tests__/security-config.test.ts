/**
 * security-config.test.ts — Phase 4.2 guardrail for issue #24 (audit F-160).
 *
 * The defect class: packaging/security configuration that a
 * build-artifact-agnostic test suite cannot see drift (version support
 * band, fuse flips, sandbox default, signing-readiness hook, offline
 * invariant). These assertions pin every surface the class names so a
 * regression fails in CI, not only in the pre-merge packaged verification.
 *
 * Config parsing is a deliberate line-scan (matching the pre-merge
 * verification drivers): electron-builder.yml is JSON-shaped, and no YAML
 * dependency is imported from the test tree.
 */
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const APP_DIR = process.cwd();
if (!fs.existsSync(path.join(APP_DIR, 'electron-builder.yml'))) {
  throw new Error(`security-config.test.ts must run from radiology-electron/ (cwd=${APP_DIR})`);
}

const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
const lockfile = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package-lock.json'), 'utf8'));
const builderYml = fs.readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8');

const REQUIRED_FUSE_FLIPS: Record<string, boolean> = {
  runAsNode: false,
  enableNodeCliInspectArguments: false,
  enableNodeOptionsEnvironmentVariable: false,
  // Stays ENABLED: the renderer is served via file:// loadFile into
  // app.asar; disabling this fuse blanks the packaged document load
  // (empirically proven during the issue-24 implementation review).
  grantFileProtocolExtraPrivileges: true,
  onlyLoadAppFromAsar: true,
  enableEmbeddedAsarIntegrityValidation: true,
  enableCookieEncryption: true,
};

// The nine keys the pinned app-builder-lib FuseOptionsV1 schema accepts
// (scheme.json, electron-builder 26.x). Anything else in the block is a
// config that would be rejected (or silently ignored) by the builder.
const FUSE_ALLOWLIST = new Set([
  'enableCookieEncryption',
  'enableEmbeddedAsarIntegrityValidation',
  'enableNodeCliInspectArguments',
  'enableNodeOptionsEnvironmentVariable',
  'grantFileProtocolExtraPrivileges',
  'loadBrowserProcessSpecificV8Snapshot',
  'onlyLoadAppFromAsar',
  'resetAdHocDarwinSignature',
  'runAsNode',
]);

interface FuseEntry {
  key: string;
  value: string;
}

function readFuseBlock(text: string): FuseEntry[] {
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((l) => /"electronFuses"\s*:/.test(l));
  if (header === -1) return [];
  const baseIndent = (lines[header].match(/^\s*/) ?? [''])[0].length;
  const entries: FuseEntry[] = [];
  let depth = 0;
  for (let i = header + 1; i < lines.length; i++) {
    const line = lines[i];
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    const trimmed = line.trim();
    if (trimmed.startsWith('}')) break;
    const ind = (line.match(/^\s*/) ?? [''])[0].length;
    if (depth === 0 && ind <= baseIndent) break;
    const entry = trimmed.match(/^"([A-Za-z0-9]+)"\s*:\s*(true|false|"[^"]*")/);
    if (entry) entries.push({ key: entry[1], value: entry[2] });
  }
  return entries;
}

function stripLineComments(text: string): string {
  // Strip // line comments so a comment quoting "sandbox: true" cannot
  // satisfy (or defeat) the flag assertions; block comments are not used
  // around these flags in this codebase.
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|[^:"'])\/\/.*$/, '$1'))
    .join('\n');
}

function listSourceFiles(dir: string, seen: Set<string> = new Set()): string[] {
  // Cycle guard: statSync follows symlinks/junctions, so anchor on the
  // resolved path and refuse to revisit a directory (latent on this tree,
  // which has no links — enforced so a future junction cannot hang CI).
  const real = fs.realpathSync(dir);
  if (seen.has(real)) return [];
  seen.add(real);
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) {
      out.push(...listSourceFiles(full, seen));
    } else if (/\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

describe('security-config guardrail (issue #24, audit F-160)', () => {
  it('pins Electron inside the supported band in package.json AND the lockfile', () => {
    expect(pkg.devDependencies.electron).toMatch(/^\^44\./);
    const resolved = lockfile.packages?.['node_modules/electron']?.version ?? '';
    expect(resolved).toMatch(/^44\./);
  });

  it('carries a schema-valid electronFuses block with the required flips', () => {
    const entries = readFuseBlock(builderYml);
    expect(entries.length).toBeGreaterThan(0);
    for (const { key } of entries) {
      expect(FUSE_ALLOWLIST.has(key), `non-schema fuse key: ${key}`).toBe(true);
    }
    for (const [key, want] of Object.entries(REQUIRED_FUSE_FLIPS)) {
      const entry = entries.find((e) => e.key === key);
      expect(entry, `missing required fuse: ${key}`).toBeDefined();
      expect(entry?.value).toBe(String(want));
    }
  });

  it('runs every renderer sandboxed (sandbox: true in every window-creation site)', () => {
    // Walk ALL of src (not just index.ts) so a future BrowserWindow factory
    // one file over cannot reintroduce an unsandboxed window unnoticed.
    const srcRoot = path.join(APP_DIR, 'src');
    const sourceFiles = listSourceFiles(srcRoot).filter(
      (f) => !f.endsWith('security-config.test.ts'),
    );
    const windowFiles = sourceFiles.filter((f) =>
      /new\s+BrowserWindow/.test(fs.readFileSync(f, 'utf8')),
    );
    expect(windowFiles.length, 'no BrowserWindow construction site found').toBeGreaterThan(0);
    for (const file of windowFiles) {
      const code = stripLineComments(fs.readFileSync(file, 'utf8'));
      const rel = path.relative(APP_DIR, file);
      expect(code, `${rel} must not disable the sandbox`).not.toMatch(/sandbox:\s*false/);
      expect(code, `${rel} must set sandbox: true`).toMatch(/sandbox:\s*true/);
      expect(code, `${rel} must keep contextIsolation on`).toMatch(/contextIsolation:\s*true/);
      expect(code, `${rel} must not re-enable nodeIntegration`).not.toMatch(/nodeIntegration:\s*true/);
    }
  });

  it('wires the env-driven signing readiness hook', () => {
    expect(builderYml).toMatch(/"afterSign"\s*:\s*"build\/afterSign\.js"/);
    expect(fs.existsSync(path.join(APP_DIR, 'build', 'afterSign.js'))).toBe(true);
    // Anchored inside the mac block: a stray "notarize": false elsewhere
    // must not satisfy this.
    expect(builderYml).toMatch(/"mac"\s*:\s*\{[^{}]*"notarize"\s*:\s*false/);
  });

  it('exercises the afterSign hook in both env states (no-op without CSC env, log-only with)', () => {
    const hook = require(path.join(APP_DIR, 'build', 'afterSign.js')) as (ctx?: unknown) => void;
    expect(typeof hook).toBe('function');
    // env-unset branch: the pre-fix regression shape (a hook that throws or
    // logs when unsigned) must fail here, in CI, not only in the packaged
    // verification replay.
    const prev = { CSC_LINK: process.env.CSC_LINK, WIN_CSC_LINK: process.env.WIN_CSC_LINK, CSC_NAME: process.env.CSC_NAME };
    delete process.env.CSC_LINK;
    delete process.env.WIN_CSC_LINK;
    delete process.env.CSC_NAME;
    try {
      const errSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(() => hook(undefined)).not.toThrow();
        expect(errSpy).not.toHaveBeenCalled();
        expect(warnSpy).not.toHaveBeenCalled();
        // env-set branch: log-only seam — must not throw on a stub context.
        process.env.CSC_LINK = 'C:\\certs\\fixture.pfx';
        expect(() => hook({ packager: { appInfo: { productFilename: 'OMSAT-C' } } })).not.toThrow();
        expect(errSpy).toHaveBeenCalled();
      } finally {
        errSpy.mockRestore();
        warnSpy.mockRestore();
      }
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('keeps the security-posture docs consistent with the shipped fuse state', () => {
    // Defect-class pin (implementation review round 2): the prose must not
    // drift back to listing grantFileProtocolExtraPrivileges among the
    // fused-off capabilities — the fuse is deliberately ENABLED because the
    // renderer is served via file:// into the ASAR. (The pre-merge
    // verification replay catches the doc-revert shape end to end.)
    const codeSigning = fs
      .readFileSync(path.join(APP_DIR, '..', 'docs', 'CODE_SIGNING.md'), 'utf8')
      .replace(/\s+/g, ' ');
    // Harmful drift shapes (implementation review R3 probe R3-1): grant
    // listed inside a fused-off/disabled capability enumeration — including
    // the exact c07c679 wording that started this finding.
    expect(codeSigning).not.toMatch(
      /fused off: `?runAsNode`?, `?enableNodeCliInspectArguments`?, `?enableNodeOptionsEnvironmentVariable`?, `?grantFileProtocolExtraPrivileges`?/i,
    );
    expect(codeSigning).not.toMatch(
      /disable unused capability surfaces\s*\([^)]*grantFileProtocolExtraPrivileges/i,
    );
    // The affirmative pin: the doc must state the stays-enabled decision.
    expect(codeSigning).toMatch(/grantFileProtocolExtraPrivileges[^.]*deliberately stays ENABLED/i);
    expect(builderYml).toMatch(/"grantFileProtocolExtraPrivileges"\s*:\s*true/);
  });

  it('keeps the offline invariant: no electron-updater anywhere (E-2)', () => {
    expect(JSON.stringify(lockfile)).not.toContain('electron-updater');
    expect(pkg.dependencies['electron-updater']).toBeUndefined();
    expect(pkg.devDependencies['electron-updater']).toBeUndefined();
    const srcRoot = path.join(APP_DIR, 'src');
    const self = path.join(APP_DIR, 'src', 'main', '__tests__', 'security-config.test.ts');
    const stack = [srcRoot];
    const seenDirs = new Set<string>([fs.realpathSync(srcRoot)]);
    let hit: string | null = null;
    while (stack.length > 0 && !hit) {
      const dir = stack.pop() as string;
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (full === self) continue; // this guardrail quotes the tokens it forbids
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          const real = fs.realpathSync(full);
          if (seenDirs.has(real)) continue; // cycle guard (junction-safe)
          seenDirs.add(real);
          stack.push(full);
        } else if (/autoUpdater|electron-updater/.test(fs.readFileSync(full, 'utf8'))) {
          hit = full;
          break;
        }
      }
    }
    expect(hit).toBeNull();
  });
});
