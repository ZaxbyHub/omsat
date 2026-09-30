/**
 * security-config.test.ts — Phase 4.2 guardrail for issue #24 (audit F-160).
 *
 * The defect class: packaging/security configuration that a
 * build-artifact-agnostic test suite cannot see drift (version support
 * band, fuse flips, sandbox default, signing-readiness hook, offline
 * invariant). These assertions pin every surface the class names so a
 * regression fails in CI, not only at the frozen issue-tracer replay.
 *
 * Config parsing is a deliberate line-scan (same approach as the frozen
 * drivers): electron-builder.yml is JSON-shaped, and no YAML dependency is
 * imported from the test tree.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const APP_DIR = process.cwd();
if (!fs.existsSync(path.join(APP_DIR, 'electron-builder.yml'))) {
  throw new Error(`security-config.test.ts must run from radiology-electron/ (cwd=${APP_DIR})`);
}

const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
const lockfile = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package-lock.json'), 'utf8'));
const builderYml = fs.readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8');
const mainIndex = fs.readFileSync(path.join(APP_DIR, 'src', 'main', 'index.ts'), 'utf8');

const REQUIRED_FUSE_FLIPS: Record<string, boolean> = {
  runAsNode: false,
  enableNodeCliInspectArguments: false,
  enableNodeOptionsEnvironmentVariable: false,
  grantFileProtocolExtraPrivileges: false,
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
    const entry = trimmed.match(/^"([A-Za-z]+)"\s*:\s*(true|false|"[^"]*")/);
    if (entry) entries.push({ key: entry[1], value: entry[2] });
  }
  return entries;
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

  it('runs the renderer sandboxed (sandbox: true, no sandbox: false)', () => {
    expect(mainIndex).toMatch(/sandbox:\s*true/);
    expect(mainIndex).not.toMatch(/sandbox:\s*false/);
  });

  it('wires the env-driven signing readiness hook', () => {
    expect(builderYml).toMatch(/"afterSign"\s*:\s*"build\/afterSign\.js"/);
    expect(fs.existsSync(path.join(APP_DIR, 'build', 'afterSign.js'))).toBe(true);
    expect(builderYml).toMatch(/"notarize"\s*:\s*false/);
  });

  it('keeps the offline invariant: no electron-updater anywhere (E-2)', () => {
    expect(JSON.stringify(lockfile)).not.toContain('electron-updater');
    expect(pkg.dependencies['electron-updater']).toBeUndefined();
    expect(pkg.devDependencies['electron-updater']).toBeUndefined();
    const srcRoot = path.join(APP_DIR, 'src');
    const self = path.join(APP_DIR, 'src', 'main', '__tests__', 'security-config.test.ts');
    const stack = [srcRoot];
    let hit: string | null = null;
    while (stack.length > 0 && !hit) {
      const dir = stack.pop() as string;
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (full === self) continue; // this guardrail quotes the tokens it forbids
        const stat = fs.statSync(full);
        if (stat.isDirectory()) stack.push(full);
        else if (/autoUpdater|electron-updater/.test(fs.readFileSync(full, 'utf8'))) {
          hit = full;
          break;
        }
      }
    }
    expect(hit).toBeNull();
  });
});
