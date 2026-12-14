/**
 * Lumen vendor inventory (issue #63, AC1). The vendored design foundation must exist and be
 * attributed, and every patch to it is listed in PATCHES.md. Issue #64 adopted it: the #63
 * inertness pin is replaced by the adoption contract at the end of this file.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as ts from 'typescript';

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
    /** Variables a token sheet really declares (a declaration inside a comment does not count). */
    const tokenNamesOf = (css: string): string[] => [
      ...new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])),
    ];
    const tokenNames = tokenNamesOf(readFileSync(TOKENS, 'utf8'));
    /** Every source file under `src` that is not part of the vendored foundation itself
     * (`src/ui/`, with the separator so a sibling like `ui-extra/` is still app code) or the token sheet. */
    const appFilesUnder = (src: string): string[] =>
      walk(src).filter(
        (f) => /\.(tsx?|css)$/.test(f) && !f.startsWith(join(src, 'ui') + sep) && f !== join(src, 'styles/lumen-tokens.css')
      );
    const appFiles = appFilesUnder(SRC);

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

    const deepUiImports = (files: string[], src: string): string[] =>
      files.flatMap((f) =>
        specifiers(readFileSync(f, 'utf8'))
          .filter((s) => reachesUi(s) && !isBarrel(s))
          .map((s) => `${relative(src, f).split('\\').join('/')} -> ${s}`)
      );

    it('app code imports the ui primitives only through the barrel (never a file under ui/)', () => {
      expect(deepUiImports(appFiles, SRC)).toEqual([]);
      // The re-skin did adopt the barrel (guards against this check passing vacuously).
      expect(appFiles.filter((f) => specifiers(readFileSync(f, 'utf8')).some(isBarrel)).length).toBeGreaterThan(5);
    });

    // Component-local custom properties that app code both sets and reads itself (not Lumen
    // tokens). The notice column is shared geometry within its component, so it is intentionally
    // local rather than a design token.
    const LOCAL_VARS: ReadonlySet<string> = new Set<string>(['--omsat-notice-column']);

    const blank = (m: string): string => m.replace(/[^\n]/g, ' ');
    /** Real comment ranges of a .ts/.tsx source, from the TypeScript parser itself: it knows that JSX
     * text, strings, template literals and regex literals are not comments. Comments are trivia
     * before a token (leading) or after it on its line (trailing); every node and token is visited. */
    const commentRanges = (text: string, name: string): Array<[number, number]> => {
      const sf = ts.createSourceFile(
        name,
        text,
        ts.ScriptTarget.Latest,
        true,
        name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      );
      const found = new Map<number, number>(); // pos -> end (dedupes leading/trailing overlap)
      const add = (ranges: ts.CommentRange[] | undefined): void => {
        for (const r of ranges ?? []) found.set(r.pos, r.end);
      };
      // JSX text is text: where it starts, neither leading nor trailing comment scanning applies
      // (after the `>` of `<p>`, a trailing scan would read the text `//x` as a comment).
      const jsxTextStarts = new Set<number>();
      const collectJsxText = (node: ts.Node): void => {
        if (node.kind === ts.SyntaxKind.JsxText) jsxTextStarts.add(node.pos);
        ts.forEachChild(node, collectJsxText);
      };
      collectJsxText(sf);
      const visit = (node: ts.Node): void => {
        // By position, not kind: the SyntaxList that wraps JSX children starts where the first JsxText does.
        if (!jsxTextStarts.has(node.pos)) add(ts.getLeadingCommentRanges(text, node.pos));
        if (!jsxTextStarts.has(node.end)) add(ts.getTrailingCommentRanges(text, node.end));
        node.getChildren(sf).forEach(visit);
      };
      visit(sf);
      return [...found].sort((a, b) => a[0] - b[0]);
    };
    /** Source text with comments blanked (newlines kept); strings and JSX text are left intact. In
     * .css only block comments exist. */
    const withoutComments = (file: string): string => {
      const text = readFileSync(file, 'utf8');
      if (!/\.tsx?$/.test(file)) return text.replace(/\/\*[\s\S]*?\*\//g, blank);
      let out = '';
      let at = 0;
      for (const [pos, end] of commentRanges(text, file)) {
        if (pos < at) continue;
        out += text.slice(at, pos) + blank(text.slice(pos, end));
        at = end;
      }
      return out + text.slice(at);
    };

    const undefinedVarsIn = (files: string[], src: string, names: string[]): string[] =>
      files.flatMap((f) =>
        [...withoutComments(f).matchAll(/var\(\s*(--[\w-]+)/g)]
          .map((m) => m[1])
          .filter((v) => !names.includes(v) && !LOCAL_VARS.has(v))
          .map((v) => `${relative(src, f).split('\\').join('/')}: ${v}`)
      );

    it('every CSS variable that app CSS or app .ts/.tsx reads is defined by the token sheet', () => {
      expect(appFiles.some((f) => /\.tsx?$/.test(f))).toBe(true);
      expect(undefinedVarsIn(appFiles, SRC, tokenNames)).toEqual([]);
    });

    describe('self-tests on fixture trees (each fails if its fix is reverted)', () => {
      const withTree = (files: Record<string, string>, body: (src: string) => void): void => {
        const src = mkdtempSync(join(tmpdir(), 'omsat-vendor-probe-'));
        try {
          for (const [name, text] of Object.entries(files)) {
            mkdirSync(dirname(join(src, name)), { recursive: true });
            writeFileSync(join(src, name), text);
          }
          body(src);
        } finally {
          rmSync(src, { recursive: true, force: true });
        }
      };

      it('FB-21: an undefined var(--nope) in an app .tsx is flagged, a defined one and a comment are not', () => {
        withTree(
          {
            'components/Probe.tsx': "export const s = { color: 'var(--nope)', background: 'var(--accent)' }; /* var(--also-nope) */\n",
            'ui/Vendored.tsx': "export const v = 'var(--ignored-nope)';\n",
          },
          (src) => {
            expect(undefinedVarsIn(appFilesUnder(src), src, ['--accent'])).toEqual(['components/Probe.tsx: --nope']);
          }
        );
      });

      it('a // line comment in .ts/.tsx is not a read, but a URL before a real read does not hide it', () => {
        withTree(
          {
            'components/Line.tsx':
              "// var(--commented)\nconst a = 1; // trailing var(--also-commented)\nconst u = 'https://x.y'; const c = 'var(--real-nope)';\n",
            'components/line.css': '.a { color: var(--css-nope); }\n',
          },
          (src) => {
            expect(undefinedVarsIn(appFilesUnder(src), src, []).sort()).toEqual([
              'components/Line.tsx: --real-nope',
              'components/line.css: --css-nope',
            ]);
          }
        );
      });

      it('a // inside a string does not hide a later read on the same line; a comment-only line is ignored', () => {
        withTree(
          {
            'components/Str.tsx':
              "const p = '//cdn/x'; const color = 'var(--missing)';\n// var(--c)\nconst t = `//${1}` + \"var(--missing2)\"; /* var(--d) */\nconst s = '/* var(--missing3) */';\n",
          },
          (src) => {
            expect(undefinedVarsIn(appFilesUnder(src), src, []).sort()).toEqual([
              'components/Str.tsx: --missing',
              'components/Str.tsx: --missing2',
              'components/Str.tsx: --missing3',
            ]);
          }
        );
      });

      it('the TypeScript parser decides what is a comment: JSX text, template expressions, regex literals', () => {
        withTree(
          {
            'components/Jsx.tsx':
              "export const A = () => <p>https://example.com <span style={{ color: 'var(--missing)' }} /></p>;\n" +
              "export const B = () => <p>//not a comment <i style={{ color: 'var(--jsx-after)' }} /></p>;\n",
            // The SyntaxList wrapping JSX children starts where the JSX text starts: a comment opener
            // in the text must not hide the live expression that follows it.
            'components/Live.tsx':
              "export const L = () => <div>\n  /* note: {<span style={{ color: 'var(--does-not-exist)' }} />} */\n</div>;\n",
            'components/Line.tsx': 'export const D = () => <div>\n  // var(--d)\n</div>;\n',
            'components/Frag.tsx': 'export const G = () => <>\n// var(--g)\n</>;\n',
            'components/Tpl.ts': 'export const t = `value ${ /* var(--comment-only) */ 1 }`;\n',
            'components/Re.ts': "const r = /'/; const c = 'var(--after-regex)';\n",
          },
          (src) => {
            expect(undefinedVarsIn(appFilesUnder(src), src, []).sort()).toEqual([
              'components/Frag.tsx: --g',
              'components/Jsx.tsx: --jsx-after',
              'components/Jsx.tsx: --missing',
              'components/Line.tsx: --d',
              'components/Live.tsx: --does-not-exist',
              'components/Re.ts: --after-regex',
            ]);
          }
        );
      });

      it('FB-22: a token that appears only inside a /* */ comment is not defined', () => {
        const names = tokenNamesOf(':root { --r-live: 4px; }\n/* --r-card: 8px; */\n');
        expect(names).toContain('--r-live');
        expect(names).not.toContain('--r-card');
      });

      it('FB-25: a sibling ui-extra/ directory is app code, so its deep import of ../ui/icons is flagged', () => {
        withTree(
          {
            'ui/Own.tsx': "import { Icon } from './icons';\n",
            'ui-extra/Bar.tsx': "import { Icon } from '../ui/icons';\n",
          },
          (src) => {
            const files = appFilesUnder(src);
            expect(files.map((f) => relative(src, f).split('\\').join('/'))).toEqual(['ui-extra/Bar.tsx']);
            expect(deepUiImports(files, src)).toEqual(['ui-extra/Bar.tsx -> ../ui/icons']);
          }
        );
      });
    });
  });
});
