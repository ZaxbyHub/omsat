/**
 * Acceptance check AC2 (issue #64) — the alpha-modifier drift ratchet.
 *
 * The Tailwind color block is a bridge onto the Lumen tokens with PLAIN values
 * (`primary: 'var(--accent)'`). Tailwind 3 can only apply an opacity modifier to a
 * color it can decompose, so `bg-surface/80`, `bg-primary/[.15]` and the
 * `bg-opacity-50` family silently emit NO rule for a plain var() color: the class is
 * in the DOM, jsdom stays green, and the pixel is simply wrong. This ratchet bans every
 * such utility in the renderer sources (the 15 sites that existed before #64 were
 * replaced by Lumen tokens or component-scoped CSS) and proves on a probe file that
 * the scanner bites. It also pins the bridge itself: every color is a plain
 * `var(--name)` whose variable the token sheet defines.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(here, '../src');
const TOKENS = join(SRC, 'styles/lumen-tokens.css');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const config = createRequire(import.meta.url)('../../../tailwind.config.js');

/** The AC1 families (issue #64), with any variant prefix (hover:, disabled:, ...). `text` is
 * handled separately below: Tailwind's `text-sm/6` and `text-[14px]/6` are font-size / line-height
 * shorthand, not colour alpha. */
const NON_TEXT_FAMILIES =
  'bg|border|border-[xytrblse]|ring|ring-offset|from|to|via|fill|stroke|divide|outline|decoration|placeholder|caret|shadow|accent';
const TEXT_SIZES = 'xs|sm|base|lg|[2-9]?xl';
/** text-[14px]/6, text-[1.5rem]/[1.2], text-[length:var(--x)]/6: a length, not a colour. */
const TEXT_LENGTH = 'length:|size:|absolute-size:|relative-size:|\\d*\\.?\\d+(?:px|rem|em|ch|pt|vw|vh|%)';
const NAMED_FAMILY = `(?:(?:${NON_TEXT_FAMILIES})-|text-(?!(?:${TEXT_SIZES})\\/))`;
const BRACKET_FAMILY = `(?:(?:${NON_TEXT_FAMILIES})-\\[|text-\\[(?!(?:${TEXT_LENGTH})))`;
const PATTERNS: ReadonlyArray<[string, RegExp]> = [
  // bg-surface/80, hover:bg-accent-record/20, border-white/20 (the AC1 grep, plus shadow/accent).
  ['alpha modifier', new RegExp(`(?<![\\w-])${NAMED_FAMILY}[a-z0-9-]+\\/\\d+`, 'g')],
  // bg-primary/[.15], text-error/[0.5]
  ['arbitrary alpha modifier', new RegExp(`(?<![\\w-])${NAMED_FAMILY}[a-z0-9-]+\\/\\[[^\\]]*\\]`, 'g')],
  // bg-[var(--x)]/20, bg-[#fff]/50, bg-[color:var(--bg-surface)]/80, bg-[#fff]/[.5], border-x-[#fff]/20
  ['bracketed colour alpha modifier', new RegExp(`(?<![\\w-])${BRACKET_FAMILY}[^\\]\\s"'\`]+\\]\\/(?:\\d+|\\[[^\\]]*\\])`, 'g')],
  // bg-opacity-50, hover:border-opacity-20 (no effect on a plain var() color either)
  ['opacity utility', /(?<![\w-])(?:bg|text|border|ring|divide|placeholder)-opacity-[\w[\].]+/g],
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Every banned utility in the .ts/.tsx files under `root`, as `file:line: match (kind)`. */
function scan(root: string): string[] {
  const hits: string[] = [];
  for (const file of walk(root).filter((f) => /\.tsx?$/.test(f))) {
    readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .forEach((line, i) => {
        for (const [kind, re] of PATTERNS) {
          for (const m of line.matchAll(re)) {
            hits.push(`${relative(root, file).split('\\').join('/')}:${i + 1}: ${m[0]} (${kind})`);
          }
        }
      });
  }
  return hits;
}

describe('AC2 (issue #64): alpha-modifier drift ratchet', () => {
  it('the scanner bites: a probe file with bg-surface/80 (and its siblings) fails the guard', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omsat-alpha-probe-'));
    try {
      writeFileSync(
        join(dir, 'Probe.tsx'),
        [
          'export const A = () => <div className="bg-surface/80" />;',
          'export const B = () => <div className="p-2 hover:bg-accent-record/20 border-white/20" />;',
          'export const C = () => <div className="bg-primary/[.15] bg-opacity-50" />;',
          'export const D = () => <div className="w-1/2 grid-cols-[1fr_2fr] text-text-primary" />;',
          'export const E = () => <div className="bg-[var(--x)]/20 bg-[#fff]/50 bg-[color:var(--bg-surface)]/80" />;',
          'export const F = () => <div className="text-[#fff]/[.5] hover:border-[var(--x)]/[0.3] w-[calc(100%-2px)]" />;',
          'export const G = () => <div className="border-x-[var(--border-control)]/20 border-x-[#fff]/20 border-y-[#fff]/20 border-t-[#fff]/20 border-r-[#fff]/20" />;',
          'export const H = () => <div className="border-b-[#fff]/20 border-l-[#fff]/20 border-s-[#fff]/20 border-e-[#fff]/20 ring-offset-[#fff]/20" />;',
          'export const I = () => <div className="text-[14px]/6 text-[14px]/[1.2] text-[length:var(--fs)]/6 text-[1.5rem]/tight text-sm/6 text-xl/[1.1] text-base/7 text-2xl/8" />;',
          'export const J = () => <div className="text-[#fff]/50 text-[var(--x)]/20 text-primary/50 text-[color:var(--x)]/[.5]" />;',
        ].join('\n')
      );
      const hits = scan(dir);
      expect(hits).toEqual([
        'Probe.tsx:1: bg-surface/80 (alpha modifier)',
        'Probe.tsx:2: bg-accent-record/20 (alpha modifier)',
        'Probe.tsx:2: border-white/20 (alpha modifier)',
        'Probe.tsx:3: bg-primary/[.15] (arbitrary alpha modifier)',
        'Probe.tsx:3: bg-opacity-50 (opacity utility)',
        'Probe.tsx:5: bg-[var(--x)]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:5: bg-[#fff]/50 (bracketed colour alpha modifier)',
        'Probe.tsx:5: bg-[color:var(--bg-surface)]/80 (bracketed colour alpha modifier)',
        'Probe.tsx:6: text-[#fff]/[.5] (bracketed colour alpha modifier)',
        'Probe.tsx:6: border-[var(--x)]/[0.3] (bracketed colour alpha modifier)',
        'Probe.tsx:7: border-x-[var(--border-control)]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:7: border-x-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:7: border-y-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:7: border-t-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:7: border-r-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:8: border-b-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:8: border-l-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:8: border-s-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:8: border-e-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:8: ring-offset-[#fff]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:10: text-primary/50 (alpha modifier)',
        'Probe.tsx:10: text-[#fff]/50 (bracketed colour alpha modifier)',
        'Probe.tsx:10: text-[var(--x)]/20 (bracketed colour alpha modifier)',
        'Probe.tsx:10: text-[color:var(--x)]/[.5] (bracketed colour alpha modifier)',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the renderer sources carry no alpha-modifier or opacity color utility', () => {
    expect(walk(SRC).filter((f) => /\.tsx?$/.test(f)).length).toBeGreaterThan(20);
    expect(scan(SRC)).toEqual([]);
  });

  it('every Tailwind color is a plain var(--name) defined by the Lumen token sheet', () => {
    const defined = new Set(
      [...readFileSync(TOKENS, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])
    );
    const colors: Record<string, unknown> = config.theme.extend.colors;
    expect(Object.keys(colors).length).toBeGreaterThan(10);
    // Nothing in theme.colors would override the bridge with a non-var palette.
    expect(config.theme.colors).toBeUndefined();
    const bad = Object.entries(colors).flatMap(([name, value]) => {
      const m = typeof value === 'string' ? /^var\((--[\w-]+)\)$/.exec(value) : null;
      if (!m) return [`${name}: ${JSON.stringify(value)} is not a plain var(--name)`];
      return defined.has(m[1]) ? [] : [`${name}: ${m[1]} is not defined in lumen-tokens.css`];
    });
    expect(bad).toEqual([]);
  });

  it('no theme value in tailwind.config.js is a colour literal (rgba(, hsl(, hex)', () => {
    const literal = /rgba?\(|hsla?\(|#[0-9a-f]{3,8}\b/i;
    const walkTheme = (value: unknown, path: string): string[] =>
      typeof value === 'string'
        ? literal.test(value) ? [`${path}: ${value}`] : []
        : value && typeof value === 'object'
          ? Object.entries(value).flatMap(([k, v]) => walkTheme(v, `${path}.${k}`))
          : [];
    // The scanner bites on a literal, and the boxShadow bridge now uses tokens only.
    expect(walkTheme({ boxShadow: { x: '0 0 4px rgba(0, 0, 0, 0.5)' }, c: ['#fff'] }, 'probe')).toEqual([
      'probe.boxShadow.x: 0 0 4px rgba(0, 0, 0, 0.5)',
      'probe.c.0: #fff',
    ]);
    expect(config.theme.extend.boxShadow).toEqual({
      'record-active': '0 0 24px color-mix(in srgb, var(--danger) 45%, transparent)',
      header: 'var(--shadow-2)',
    });
    expect(walkTheme(config.theme, 'theme')).toEqual([]);
  });

  it('the font and radius bridges point at tokens the sheet defines', () => {
    const defined = new Set(
      [...readFileSync(TOKENS, 'utf8').matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])
    );
    const refs = [
      ...Object.values(config.theme.extend.fontFamily as Record<string, string[]>).flat(),
      ...Object.values(config.theme.extend.borderRadius as Record<string, string>),
    ];
    for (const ref of refs) {
      const m = /^var\((--[\w-]+)\)$/.exec(ref);
      expect(m, `${ref} must be a plain var(--name)`).not.toBeNull();
      expect(defined.has((m as RegExpExecArray)[1]), `${ref} must be defined in lumen-tokens.css`).toBe(true);
    }
  });
});
