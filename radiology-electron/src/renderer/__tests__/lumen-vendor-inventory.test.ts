/**
 * Lumen vendor inventory (issue #63, AC1). The vendored design foundation must exist and be
 * attributed, and every patch to it is listed in PATCHES.md. Issue #64 adopted it: the #63
 * inertness pin is replaced by the adoption contract at the end of this file.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const RENDERER = resolve(__dirname, '..');
const SRC = join(RENDERER, 'src');
const UI_DIR = join(SRC, 'ui');
const TOKENS = join(SRC, 'styles/lumen-tokens.css');
const TESTS_DIR = join(RENDERER, '__tests__');
const PATCHES = join(UI_DIR, 'PATCHES.md');
/** Line 1 of a vendored file: verbatim, or patched (the patch is listed in PATCHES.md), or adapted. */
const HEADER_LINE = /^\/\* VENDORED-FROM trainingapp@ce6b7c6(?: \((?:patched: see PATCHES\.md|adapted: [^)]*)\))? \*\/$/;
const PATCHED_LINE = /^\/\* VENDORED-FROM trainingapp@ce6b7c6 \(patched: see PATCHES\.md\) \*\/$/;
/** sha256 of upstream trainingapp@ce6b7c6 web_ui/src/ui/NOTICE.md, LF-normalized. */
const NOTICE_SHA256 = 'a3e25ea09291a68fc9d095642526ae0e35a78d59f886e1a11fe3f9c6aa25e622';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const rel = (p: string): string => relative(SRC, p).split('\\').join('/');
/** Path relative to src/renderer, the form PATCHES.md headings use. */
const relR = (p: string): string => relative(RENDERER, p).split('\\').join('/');
const firstLine = (p: string): string => readFileSync(p, 'utf8').split(/\r?\n/, 1)[0];

describe('lumen vendor inventory', () => {
  it('has the vendored files on disk', () => {
    expect(existsSync(UI_DIR)).toBe(true);
    expect(existsSync(TOKENS)).toBe(true);
    const names = readdirSync(UI_DIR).sort();
    for (const f of [
      'Button.tsx', 'Forms.tsx', 'Feedback.tsx', 'Layout.tsx', 'Combobox.tsx', 'Overlays.tsx',
      'Tabs.tsx', 'Toast.tsx', 'toast.css', 'icons.tsx', 'cx.ts', 'overlayStack.ts',
      'tooltip-position.ts', 'ui.css', 'index.ts', 'NOTICE.md',
    ]) {
      expect(names, `missing src/ui/${f}`).toContain(f);
    }
  });

  // NOTICE.md is carried verbatim (a header would change it) and PATCHES.md is ours, not vendored.
  const stamped = [...walk(UI_DIR), TOKENS].filter((f) => !/(?:NOTICE|PATCHES)\.md$/.test(f));
  // Vendored upstream guard tests live in __tests__/ and say so on line 1.
  const stampedTests = readdirSync(TESTS_DIR)
    .map((n) => join(TESTS_DIR, n))
    .filter((f) => statSync(f).isFile() && firstLine(f).includes('VENDORED-FROM'));

  it('finds files to check (guards against a vacuous loop)', () => {
    expect(stamped.length).toBeGreaterThanOrEqual(16);
    expect(stampedTests.length).toBeGreaterThanOrEqual(4);
  });

  for (const file of [...stamped, ...stampedTests]) {
    it(`${relR(file)} carries the VENDORED-FROM header on line 1`, () => {
      expect(firstLine(file)).toMatch(HEADER_LINE);
    });
  }

  it('NOTICE.md exists, carries the Lucide ISC/MIT notice, and is the upstream file verbatim', () => {
    const p = join(UI_DIR, 'NOTICE.md');
    expect(existsSync(p)).toBe(true);
    const text = readFileSync(p, 'utf8');
    expect(text).toMatch(/Lucide/);
    expect(text).toMatch(/ISC License/);
    expect(text).toMatch(/MIT/);
    expect(text).toMatch(/Permission to use, copy, modify, and\/or distribute this software/);
    // Pinned to the upstream bytes (line endings normalized), so an edit to the notice is caught.
    expect(createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex')).toBe(NOTICE_SHA256);
  });

  describe('PATCHES.md lists exactly the patched files', () => {
    const patchedFiles = [...stamped, ...stampedTests].filter((f) => PATCHED_LINE.test(firstLine(f)));
    const patchesText = existsSync(PATCHES) ? readFileSync(PATCHES, 'utf8') : '';
    // One section per file: "### `path`" (relative to src/renderer) with What / Why / Review bullets.
    const sections = new Map<string, string>();
    for (const m of patchesText.matchAll(/^### `([^`]+)`\r?\n([\s\S]*?)(?=^### |(?![\s\S]))/gm)) sections.set(m[1], m[2]);

    it('exists and has entries', () => {
      expect(existsSync(PATCHES)).toBe(true);
      expect(patchedFiles.length).toBeGreaterThan(0);
      expect(sections.size).toBeGreaterThan(0);
    });
    it('every file whose header says patched has an entry', () => {
      expect(patchedFiles.map(relR).filter((p) => !sections.has(p))).toEqual([]);
    });
    it('every entry names a vendored file whose header says patched', () => {
      expect([...sections.keys()].filter((p) => !patchedFiles.map(relR).includes(p))).toEqual([]);
    });
    it('every entry states what changed, why, and the review reference', () => {
      for (const [path, body] of sections) {
        for (const key of ['What', 'Why', 'Review']) {
          expect(body, `${path} lacks a "- ${key}:" bullet`).toMatch(new RegExp(`^- ${key}: \\S`, 'm'));
        }
      }
    });
  });

  it('the app shell wires the tokens: <html data-theme="dark"> and main.tsx imports the token sheet', () => {
    expect(readFileSync(join(RENDERER, 'index.html'), 'utf8')).toMatch(/<html\b[^>]*\sdata-theme="dark"/);
    expect(readFileSync(join(SRC, 'main.tsx'), 'utf8')).toMatch(/^import\s+['"]\.\/styles\/lumen-tokens\.css['"]/m);
  });

  // Issue #64 adopts Lumen, so the #63 inertness pin ("no component imports the ui barrel or the
  // token sheet") is replaced by the adoption contract: the token sheet is imported exactly once,
  // in main.tsx; app code reaches the primitives only through the ui barrel; and every Lumen
  // variable that app CSS reads is defined by the token sheet.
  describe('adoption contract (issue #64): one token-sheet import, barrel-only ui imports', () => {
    const tokenNames = [
      ...new Set(
        [...readFileSync(TOKENS, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:/g)].map(
          (m) => m[1]
        )
      ),
    ];
    // Every renderer source file that is not part of the vendored foundation itself.
    const appFiles = walk(SRC).filter(
      (f) => /\.(tsx?|css)$/.test(f) && !f.startsWith(UI_DIR) && f !== TOKENS
    );

    // Module specifiers (ES import/export-from, dynamic import, require, CSS @import).
    const SPEC = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|@import\s+(?:url\()?\s*)['"]([^'"]+)['"]/g;
    const specifiers = (text: string): string[] => [...text.matchAll(SPEC)].map((m) => m[1]);
    const isTokenSheet = (s: string): boolean => /(?:^|\/)lumen-tokens(?:\.css)?$/.test(s);
    const reachesUi = (s: string): boolean => s.split('/').includes('ui');
    /** The barrel itself: `./ui`, `../ui`, `../../ui` (optionally `/index`) or `@renderer/ui`. */
    const isBarrel = (s: string): boolean => /^(?:(?:\.\.?\/)+|@renderer\/)ui(?:\/index)?$/.test(s);

    it('parsed the Lumen variable list and found app files to scan', () => {
      expect(tokenNames.length).toBeGreaterThan(50);
      expect(tokenNames).toContain('--accent');
      expect(tokenNames).toContain('--bg-canvas');
      expect(appFiles.length).toBeGreaterThan(10);
      expect(appFiles.some((f) => f.endsWith('main.tsx'))).toBe(true);
      expect(appFiles.some((f) => f.endsWith('App.tsx'))).toBe(true);
      expect(appFiles.some((f) => f.endsWith('.css'))).toBe(true);
    });

    it('the matchers detect what they police', () => {
      expect(specifiers(`import { Button } from '../ui';`)).toEqual(['../ui']);
      expect(specifiers(`const m = await import('../../ui/index');`)).toEqual(['../../ui/index']);
      expect(specifiers(`@import "./lumen-tokens.css";`)).toEqual(['./lumen-tokens.css']);
      expect(isTokenSheet('./styles/lumen-tokens.css')).toBe(true);
      expect(isTokenSheet('./styles/lumen-tokens-extra.css')).toBe(false);
      expect(reachesUi('../ui/Toast')).toBe(true);
      expect(reachesUi('./build-ui')).toBe(false);
      for (const ok of ['./ui', '../ui', '../../ui', '../ui/index', '@renderer/ui']) expect(isBarrel(ok), ok).toBe(true);
      for (const deep of ['../ui/Toast', '../ui/overlayStack', '@renderer/ui/Tabs', '../ui/ui.css']) {
        expect(isBarrel(deep), deep).toBe(false);
      }
    });

    it('the token sheet is imported exactly once, by main.tsx', () => {
      const importers = appFiles.flatMap((f) => specifiers(readFileSync(f, 'utf8')).filter(isTokenSheet).map(() => rel(f)));
      expect(importers).toEqual(['main.tsx']);
    });

    it('app code imports the ui primitives only through the barrel (never a file under ui/)', () => {
      const deep = appFiles.flatMap((f) =>
        specifiers(readFileSync(f, 'utf8'))
          .filter((s) => reachesUi(s) && !isBarrel(s))
          .map((s) => `${rel(f)} -> ${s}`)
      );
      expect(deep).toEqual([]);
      // The re-skin did adopt the barrel (guards against this check passing vacuously).
      expect(appFiles.filter((f) => specifiers(readFileSync(f, 'utf8')).some(isBarrel)).length).toBeGreaterThan(5);
    });

    it('every CSS variable that app CSS reads is defined by the token sheet', () => {
      const undefinedVars = appFiles
        .filter((f) => f.endsWith('.css'))
        .flatMap((f) =>
          [...readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/var\(\s*(--[\w-]+)/g)]
            .map((m) => m[1])
            .filter((v) => !tokenNames.includes(v))
            .map((v) => `${rel(f)}: ${v}`)
        );
      expect(undefinedVars).toEqual([]);
    });
  });
});
