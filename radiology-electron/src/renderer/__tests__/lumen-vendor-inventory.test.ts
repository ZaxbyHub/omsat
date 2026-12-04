/**
 * Lumen vendor inventory (issue #63, AC1). The vendored design foundation must exist, be
 * attributed, and stay inert: no existing component or App.tsx may reference a Lumen `ui-`
 * class or a Lumen CSS variable until a later PR adopts them deliberately.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '../src');
const UI_DIR = join(SRC, 'ui');
const TOKENS = join(SRC, 'styles/lumen-tokens.css');
const HEADER = 'VENDORED-FROM trainingapp@ce6b7c6';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const rel = (p: string): string => relative(SRC, p).split('\\').join('/');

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

  const stamped = [...walk(UI_DIR), TOKENS].filter((f) => !f.endsWith('NOTICE.md'));

  it('finds files to check (guards against a vacuous loop)', () => {
    expect(stamped.length).toBeGreaterThanOrEqual(16);
  });

  for (const file of stamped) {
    it(`${rel(file)} carries the VENDORED-FROM header on line 1`, () => {
      const first = readFileSync(file, 'utf8').split(/\r?\n/, 1)[0];
      expect(first).toContain(HEADER);
    });
  }

  it('NOTICE.md exists and carries the Lucide ISC/MIT notice', () => {
    const p = join(UI_DIR, 'NOTICE.md');
    expect(existsSync(p)).toBe(true);
    const text = readFileSync(p, 'utf8');
    expect(text).toMatch(/Lucide/);
    expect(text).toMatch(/ISC License/);
    expect(text).toMatch(/MIT/);
    expect(text).toMatch(/Permission to use, copy, modify, and\/or distribute this software/);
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

    for (const file of existing) {
      it(`${rel(file)} references no ui- class or Lumen CSS variable`, () => {
        const text = readFileSync(file, 'utf8');
        expect(text.match(UI_CLASS)?.[0]).toBeUndefined();
        expect(text.match(tokenRe)?.[0]).toBeUndefined();
      });
    }
  });
});
