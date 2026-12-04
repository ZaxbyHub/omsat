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

/** The AC1 families (issue #64), with any variant prefix (hover:, disabled:, ...). */
const FAMILIES = 'bg|text|border|ring|from|to|via|fill|stroke|divide|outline|decoration|placeholder|caret|shadow|accent';
const PATTERNS: ReadonlyArray<[string, RegExp]> = [
  // bg-surface/80, hover:bg-accent-record/20, border-white/20 (the AC1 grep, plus shadow/accent).
  ['alpha modifier', new RegExp(`(?<![\\w-])(?:${FAMILIES})-[a-z0-9-]+\\/\\d+`, 'g')],
  // bg-primary/[.15], text-error/[0.5]
  ['arbitrary alpha modifier', new RegExp(`(?<![\\w-])(?:${FAMILIES})-[a-z0-9-]+\\/\\[[^\\]]*\\]`, 'g')],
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
        ].join('\n')
      );
      const hits = scan(dir);
      expect(hits).toEqual([
        'Probe.tsx:1: bg-surface/80 (alpha modifier)',
        'Probe.tsx:2: bg-accent-record/20 (alpha modifier)',
        'Probe.tsx:2: border-white/20 (alpha modifier)',
        'Probe.tsx:3: bg-primary/[.15] (arbitrary alpha modifier)',
        'Probe.tsx:3: bg-opacity-50 (opacity utility)',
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
