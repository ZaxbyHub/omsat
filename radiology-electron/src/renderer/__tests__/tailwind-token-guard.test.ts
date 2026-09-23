/**
 * Defect-class guardrail (issue #17, Phase 4.2 predicate P1).
 *
 * The class: "renderer assertions written against contracts nothing enforced"
 * — Tailwind emits NO rule and NO warning for unknown tokens, so utilities
 * like animate-pulse-record silently did nothing. This guard resolves every
 * animate / shadow / accent utility referenced in renderer TSX sources
 * against the resolved Tailwind theme (defaults merged with the repo config)
 * or against concrete classes defined in the renderer stylesheet, and fails
 * on the first orphan. Demonstrated RED against the base config (see
 * 08a-recurrence-sweep.md) where pulse-record/record-active/header/accent-info
 * were unresolved.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const resolveConfig = require('tailwindcss/resolveConfig') as (config: unknown) => {
  theme?: { animation?: Record<string, unknown>; boxShadow?: Record<string, unknown>; colors?: Record<string, unknown> };
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const tailwindConfig = require('../../../tailwind.config.js');

function listFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = dir + '/' + entry.name;
    if (entry.isDirectory()) listFiles(p, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(p);
  }
  return out;
}

const rendererSrc = resolve(here, '../src');
const sourceFiles = listFiles(rendererSrc);
const allSource = sourceFiles.map((f) => readFileSync(f, 'utf-8')).join('\n');

// Concrete classes declared in the renderer stylesheet count as resolved
// (e.g. .animate-fade-in is hand-written CSS, not a theme token).
const cssText = readFileSync(resolve(here, '../src/assets/index.css'), 'utf-8');
const cssClasses = new Set([...cssText.matchAll(/\.([a-zA-Z][a-zA-Z0-9-]*)\s*[{,]/g)].map((m) => m[1]));

const resolved = resolveConfig(tailwindConfig);
const animation = resolved.theme?.animation ?? {};
const boxShadow = resolved.theme?.boxShadow ?? {};
const colors = resolved.theme?.colors ?? {};

describe('Phase 4.2 guardrail: every custom-looking Tailwind utility in renderer sources resolves', () => {
  it('every animate-<name> utility resolves in the theme (or index.css)', () => {
    const orphans: string[] = [];
    for (const match of allSource.matchAll(/\banimate-([a-zA-Z0-9-]+)/g)) {
      const name = match[1];
      if (animation[name] === undefined && cssClasses.has(`animate-${name}`) === false) {
        orphans.push(`animate-${name}`);
      }
    }
    expect(
      orphans.length === 0,
      `GUARDRAIL: unconfigured animate-* tokens emit no CSS — define them in tailwind.config.js: ${[...new Set(orphans)].join(', ')}`
    ).toBe(true);
  });

  it('every shadow-<name> utility resolves in the theme (or index.css)', () => {
    const orphans: string[] = [];
    for (const match of allSource.matchAll(/\bshadow-([a-zA-Z0-9-]+)/g)) {
      const name = match[1];
      // Skip arbitrary-value and opacity modifiers (shadow-primary/10 etc. use
      // color shadows; a bare name must exist in boxShadow).
      if (/^\d/.test(name)) continue;
      if (boxShadow[name] === undefined && cssClasses.has(`shadow-${name}`) === false) {
        orphans.push(`shadow-${name}`);
      }
    }
    expect(
      orphans.length === 0,
      `GUARDRAIL: unconfigured shadow-* tokens emit no CSS — define them in tailwind.config.js: ${[...new Set(orphans)].join(', ')}`
    ).toBe(true);
  });

  it('every accent-<name> color utility resolves in the theme', () => {
    const orphans: string[] = [];
    for (const match of allSource.matchAll(/\b[a-z-]*accent-([a-zA-Z0-9-]+)/g)) {
      const name = match[1].replace(/\/.*$/, '');
      if (colors[`accent-${name}`] === undefined) {
        orphans.push(`accent-${name}`);
      }
    }
    expect(
      orphans.length === 0,
      `GUARDRAIL: unconfigured accent-* colors emit no CSS — define them in tailwind.config.js colors: ${[...new Set(orphans)].join(', ')}`
    ).toBe(true);
  });
});
