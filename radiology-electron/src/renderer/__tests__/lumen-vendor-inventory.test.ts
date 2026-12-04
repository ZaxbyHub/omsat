/**
 * Lumen vendor inventory (issue #63, AC1). The vendored design foundation must exist, be
 * attributed, and stay inert: no existing component or App.tsx may reference a Lumen `ui-`
 * class or a Lumen CSS variable until a later PR adopts them deliberately.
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

  describe('additive inertness: existing renderer code does not adopt Lumen', () => {
    const tokenNames = [
      ...new Set(
        [...readFileSync(TOKENS, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:/g)].map(
          (m) => m[1]
        )
      ),
    ];
    const existing = [...walk(join(SRC, 'components')), join(SRC, 'App.tsx')].filter((f) =>
      /\.(tsx?|css)$/.test(f)
    );
    // A `ui-` class token: not preceded by a word char or hyphen (so `build-ui-x`, `menu-item`
    // and `--ui-tooltip-shift` do not false-match), followed by a class-name character.
    const UI_CLASS = /(?<![\w-])ui-[a-z]/;
    const tokenRe = new RegExp(
      `(?<![\\w-])(?:${tokenNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w-])`
    );

    it('parsed the Lumen variable list and found existing files to scan', () => {
      expect(tokenNames.length).toBeGreaterThan(50);
      expect(tokenNames).toContain('--accent');
      expect(tokenNames).toContain('--bg-canvas');
      expect(existing.length).toBeGreaterThan(5);
      expect(existing.some((f) => f.endsWith('App.tsx'))).toBe(true);
    });

    it('the matchers detect what they police', () => {
      expect(UI_CLASS.test('<div className="ui-btn ui-btn--primary">')).toBe(true);
      expect(UI_CLASS.test('className="build-ui-x menu-item --ui-tooltip-shift"')).toBe(false);
      expect(tokenRe.test('color: var(--accent);')).toBe(true);
      expect(tokenRe.test('var(--accent-extra-unknown)')).toBe(false);
    });

    // Module specifiers (ES import/export-from, dynamic import, require, CSS @import) that reach the
    // ui/ barrel or a file under it (also via the @renderer alias), or the token sheet.
    const SPEC = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|@import\s+(?:url\()?\s*)['"]([^'"]+)['"]/g;
    const adoptedSpecifier = (text: string): string | undefined =>
      [...text.matchAll(SPEC)]
        .map((m) => m[1])
        .find((s) => s.split('/').includes('ui') || /(?:^|\/)lumen-tokens(?:\.css)?$/.test(s));

    it('the import matcher detects what it polices', () => {
      expect(adoptedSpecifier(`import { Button } from '../ui';`)).toBe('../ui');
      expect(adoptedSpecifier(`import { Tabs } from "@renderer/ui/Tabs";`)).toBe('@renderer/ui/Tabs');
      expect(adoptedSpecifier(`const m = await import('../../ui/index');`)).toBe('../../ui/index');
      expect(adoptedSpecifier(`import '../styles/lumen-tokens.css';`)).toBe('../styles/lumen-tokens.css');
      expect(adoptedSpecifier(`@import "./lumen-tokens.css";`)).toBe('./lumen-tokens.css');
      expect(adoptedSpecifier(`import { x } from './build-ui';\nimport y from '../guide/ui-kit';`)).toBeUndefined();
    });

    for (const file of existing) {
      it(`${rel(file)} references no ui- class or Lumen CSS variable`, () => {
        const text = readFileSync(file, 'utf8');
        expect(text.match(UI_CLASS)?.[0]).toBeUndefined();
        expect(text.match(tokenRe)?.[0]).toBeUndefined();
      });
      it(`${rel(file)} does not import the ui barrel or the token sheet`, () => {
        expect(adoptedSpecifier(readFileSync(file, 'utf8'))).toBeUndefined();
      });
    }
  });
});
