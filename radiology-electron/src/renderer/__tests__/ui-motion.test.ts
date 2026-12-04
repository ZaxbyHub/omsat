/* VENDORED-FROM trainingapp@ce6b7c6 (patched: see PATCHES.md) */
/**
 * Reduced-motion guard (docs/design/design-language.md section 3.4). jsdom cannot run
 * animations, so this parses the shipped ui.css and toast.css: every rule that declares an
 * infinite animation must be switched off inside @media (prefers-reduced-motion:
 * reduce). Collapsing --dur-* tokens to ~0 is NOT enough for infinite animations
 * (they flicker at hundreds of Hz), hence the explicit `animation: none`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string): string =>
  readFileSync(resolve(__dirname, '../src/ui', name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const css = read('ui.css');
const toastCss = read('toast.css');

/** Top-level `selector { body }` rules outside any @media block, with @media bodies split out. */
function parse(text: string): { base: Array<[string, string]>; reduced: Array<[string, string]> } {
  const base: Array<[string, string]> = [];
  const reduced: Array<[string, string]> = [];
  const mediaRe = /@media\s*([^{]+)\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g;
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  const withoutMedia = text.replace(mediaRe, (_m, query: string, inner: string) => {
    if (/prefers-reduced-motion:\s*reduce/.test(query)) {
      for (const r of inner.matchAll(ruleRe)) reduced.push([r[1].trim(), r[2]]);
    }
    return '';
  });
  for (const r of withoutMedia.matchAll(ruleRe)) {
    if (!r[1].trim().startsWith('@keyframes')) base.push([r[1].trim(), r[2]]);
  }
  return { base, reduced };
}

describe('ui.css reduced motion', () => {
  const { base, reduced } = parse(css);
  const infinite = base.filter(([, body]) => /animation:[^;]*\binfinite\b/.test(body));

  it('finds the infinite animations (spinner, skeleton, indeterminate progress)', () => {
    expect(infinite.map(([sel]) => sel).sort()).toEqual(
      ['.ui-progress--indeterminate .ui-progress__fill', '.ui-skeleton', '.ui-spinner'].sort()
    );
  });

  for (const [selector] of infinite) {
    it(`${selector} is animation: none under prefers-reduced-motion`, () => {
      const hit = reduced.find(
        ([sel, body]) =>
          sel
            .split(',')
            .map((s) => s.trim())
            .includes(selector) && /animation:\s*none\b/.test(body)
      );
      expect(hit, `${selector} keeps its infinite animation under reduced motion`).toBeDefined();
    });
  }
});

describe('toast.css reduced motion', () => {
  const { base, reduced } = parse(toastCss);
  const moving = (prop: 'animation' | 'transition') =>
    base.filter(([, body]) => new RegExp(`(?:^|;|\\s)${prop}:\\s*(?!none\\b)`).test(body));

  it('finds the toast entrance animation and leave transition', () => {
    expect(moving('animation').map(([sel]) => sel)).toEqual(['.ui-toast']);
    expect(moving('transition').map(([sel]) => sel)).toEqual(['.ui-toast--leaving']);
  });

  for (const prop of ['animation', 'transition'] as const) {
    for (const [selector] of moving(prop)) {
      it(`${selector} is ${prop}: none under prefers-reduced-motion`, () => {
        const hit = reduced.find(
          ([sel, body]) =>
            sel
              .split(',')
              .map((s) => s.trim())
              .includes(selector) && new RegExp(`${prop}:\\s*none\\b`).test(body)
        );
        expect(hit, `${selector} keeps its ${prop} under reduced motion`).toBeDefined();
      });
    }
  }
});
