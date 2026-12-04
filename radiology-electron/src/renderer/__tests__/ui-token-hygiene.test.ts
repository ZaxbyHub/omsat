/* VENDORED-FROM trainingapp@ce6b7c6 (patched: see PATCHES.md) */
/**
 * Phase-2 guardrail: src/renderer/src/ui/ components use ONLY the Lumen tokens. Any
 * reference to a legacy token family, any hard-coded color literal, or any
 * CSS-in-JS escape hatch (docs/design/design-language.md section 4) fails this test.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Inlined from trainingapp styles/retired-tokens.ts and styles/color-literals.ts (not vendored:
// omsat's renderer is forbidden from carrying the retirement/ratchet machinery, see
// lumen-vendor-barrel.test.ts). Same frozen list and same matchers as upstream.
const RETIRED_TOKENS: readonly string[] = [
  // color
  '--color-bg',
  '--color-bubble-assistant',
  '--color-bubble-system',
  '--color-bubble-user',
  '--color-danger',
  '--color-danger-hover',
  '--color-info',
  '--color-info-strong',
  '--color-primary',
  '--color-primary-hover',
  '--color-primary-rgb',
  '--color-raised',
  '--color-secondary',
  '--color-secondary-hover',
  '--color-source-pill-bg',
  '--color-success',
  '--color-success-strong',
  '--color-surface',
  '--color-surface-elevated',
  '--color-text-muted',
  '--color-text-on-bubble-assistant',
  '--color-text-on-bubble-system',
  '--color-text-on-bubble-user',
  '--color-text-on-primary',
  '--color-text-on-secondary',
  '--color-text-primary',
  '--color-warning',
  '--color-warning-strong',
  // type
  '--font-family',
  '--font-size-body',
  '--font-size-caption',
  '--font-size-display',
  '--font-size-h1',
  '--font-size-h2',
  '--font-size-h3',
  '--font-size-small',
  '--line-height-body',
  '--line-height-heading',
  '--line-height-tight',
  // radius
  '--radius-lg',
  '--radius-md',
  '--radius-sm',
  '--radius-xs',
  // shadow (Lumen is --shadow-1/2/3)
  '--shadow-lg',
  '--shadow-md',
  '--shadow-sm',
  // spacing
  '--spacing-bar-pad',
  '--spacing-card-pad',
  '--spacing-frame-pad',
  '--spacing-input-pad',
  '--spacing-lg',
  '--spacing-md',
  '--spacing-section',
  '--spacing-section-pad',
  '--spacing-sm',
  '--spacing-xl',
  '--spacing-xs',
  '--spacing-xxl',
  '--spacing-xxxl',
];

/** Matches any retired token; (?![\w-]) keeps longer, non-retired names (--font-family-mono) legal. */
const RETIRED_TOKEN_RE = new RegExp(`(${RETIRED_TOKENS.join('|')})(?![\\w-])`);
const COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/;

/**
 * CSS named colors (CSS Color 4). `transparent`, `currentColor`, `inherit`, `initial`, `unset` and the
 * system colors (CanvasText, ...) are deliberately NOT listed: they carry no hard-coded hue.
 */
const NAMED_COLORS =
  ('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown ' +
    'burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan ' +
    'darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid ' +
    'darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
    'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ' +
    'ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki ' +
    'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow ' +
    'lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray ' +
    'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine ' +
    'mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise ' +
    'mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab ' +
    'orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru ' +
    'pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown ' +
    'seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan ' +
    'teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen').split(' ');
const NAMED_COLOR_WORD = new RegExp(`(?<![\\w-])(?:${NAMED_COLORS.join('|')})(?![\\w-])`, 'i');

/** First named color used as a VALUE in a stylesheet (property names such as `white-space` are not values). */
function namedColorInCss(css: string): string | undefined {
  for (const body of css.matchAll(/\{([^{}]*)\}/g)) {
    for (const decl of body[1].split(';')) {
      const colon = decl.indexOf(':');
      if (colon < 0) continue;
      // Quoted strings (font names, `content`) and custom-property names are not color keywords.
      const value = decl
        .slice(colon + 1)
        .replace(/(['"])(?:(?!\1).)*\1/g, '')
        .replace(/--[\w-]+/g, '');
      const hit = NAMED_COLOR_WORD.exec(value);
      if (hit) return hit[0];
    }
  }
  return undefined;
}

/** First named color assigned to a color-ish property or SVG attribute as a string literal in TS/TSX. */
function namedColorInTsx(text: string): string | undefined {
  const re = new RegExp(
    `(?:[Cc]olor|fill|stroke|background\\w*|border\\w*|outline\\w*|[sS]hadow)\\s*[:=]\\s*\\{?\\s*['"\`][^'"\`\\n]*?(?<![\\w-])(${NAMED_COLORS.join('|')})(?![\\w-])`,
    'i'
  );
  return re.exec(text)?.[1];
}

const UI_DIR = resolve(__dirname, '../src/ui');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const sources = walk(UI_DIR).filter(
  (f) => /\.(css|tsx?)$/.test(f) && !/\.test\.(tsx?)$/.test(f)
);

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const LUMEN_TOKENS = readFileSync(resolve(UI_DIR, '../styles/lumen-tokens.css'), 'utf8');
const declared = (css: string): Set<string> =>
  new Set([...stripComments(css).matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
const LUMEN_DECLARED = declared(LUMEN_TOKENS);
/** The frozen retired-token list (inlined above). */
const LEGACY_NAMES = RETIRED_TOKENS;
// Trailing (?![\w-]) keeps --font-family from matching --font-family-mono style names.
const LEGACY = RETIRED_TOKEN_RE;
const COLOR_LITERAL = COLOR_LITERAL_RE; // hex + every color function (inlined above)
const ESCAPE_HATCH = /\bcssText\b|\binsertRule\b|dangerouslySetInnerHTML|\.innerHTML\b/;

describe('src/ui token hygiene', () => {
  it('finds the component sources to scan', () => {
    expect(sources.some((f) => f.endsWith('ui.css'))).toBe(true);
    expect(sources.some((f) => f.endsWith('Button.tsx'))).toBe(true);
  });

  for (const file of sources) {
    const rel = file.slice(resolve(UI_DIR, '..').length + 1);
    it(`${rel} references no legacy tokens, color literals, or CSS-in-JS`, () => {
      const text = stripComments(readFileSync(file, 'utf8'));
      expect(text.match(LEGACY)?.[0]).toBeUndefined();
      expect(text.match(COLOR_LITERAL)?.[0]).toBeUndefined();
      expect(text.match(ESCAPE_HATCH)?.[0]).toBeUndefined();
      expect(file.endsWith('.css') ? namedColorInCss(text) : namedColorInTsx(text)).toBeUndefined();
    });
  }

  it('the named-color matchers reject hues and keep keyword values legal', () => {
    expect(namedColorInCss('.a { color: red; }')).toBe('red');
    expect(namedColorInCss('.a { border: 1px solid Tomato; }')).toBe('Tomato');
    expect(namedColorInCss('.a { background: var(--x, white); }')).toBe('white');
    for (const ok of [
      '.a { color: transparent; }',
      '.a { color: currentColor; background: inherit; border-color: initial; outline-color: unset; }',
      '.a { white-space: nowrap; font-family: "Red Hat Display", sans-serif; content: "red"; }',
      '.a { color: var(--red-text); border-color: CanvasText; animation: ui-green 1s; }',
    ]) {
      expect(namedColorInCss(ok), ok).toBeUndefined();
    }
    expect(namedColorInTsx('<span style={{ color: "red" }} />')).toBe('red');
    expect(namedColorInTsx('<path fill="white" />')).toBe('white');
    expect(namedColorInTsx('<path stroke="currentColor" fill="none" />')).toBeUndefined();
  });

  it('uses the frozen retired token list (includes --font-family, excludes Lumen names)', () => {
    expect(LEGACY_NAMES).toContain('--font-family');
    expect(LEGACY_NAMES).toContain('--color-primary');
    expect(LEGACY_NAMES.filter((n) => LUMEN_DECLARED.has(n))).toEqual([]);
    expect(LEGACY.test('font-family: var(--font-family)')).toBe(true);
    expect(LEGACY.test('var(--font-family-mono)')).toBe(false);
  });

  it('every var(--x) used in any src/ui css or tsx file (incl. inline styles) is defined in lumen-tokens.css', () => {
    const scanned = sources.filter((f) => /\.(css|tsx)$/.test(f));
    expect(scanned.filter((f) => f.endsWith('.css')).length).toBeGreaterThanOrEqual(2); // ui.css + toast.css (gallery/ is not vendored)
    expect(scanned.some((f) => f.endsWith('.tsx'))).toBe(true);
    // Component-private runtime properties (--ui-*) are not tokens. They are allowed only for the component
    // that owns them: the TSX file that sets one (style.setProperty) may use it, and a stylesheet rule may
    // use it only when its selector names a `ui-` class that the owning file emits (Tooltip's
    // --ui-tooltip-shift is read by the .ui-tooltip rules, and by nothing else).
    const owners = new Map<string, string>(); // private var -> owning tsx file
    for (const f of scanned.filter((p) => p.endsWith('.tsx'))) {
      for (const m of stripComments(readFileSync(f, 'utf8')).matchAll(/setProperty\(\s*['"`](--ui-[\w-]+)/g)) {
        owners.set(m[1], f);
      }
    }
    const classesOf = (f: string): Set<string> =>
      new Set(stripComments(readFileSync(f, 'utf8')).match(/(?<![\w-])ui-[a-z][\w-]*/g) ?? []);
    const missing: string[] = [];
    for (const f of scanned) {
      const text = stripComments(readFileSync(f, 'utf8'));
      const uses: Array<{ name: string; selector?: string }> = [];
      if (f.endsWith('.css')) {
        for (const rule of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
          for (const m of rule[2].matchAll(/var\(\s*(--[\w-]+)/g)) uses.push({ name: m[1], selector: rule[1] });
        }
      } else {
        for (const m of text.matchAll(/var\(\s*(--[\w-]+)/g)) uses.push({ name: m[1] });
      }
      for (const { name, selector } of uses) {
        if (LUMEN_DECLARED.has(name)) continue;
        const owner = owners.get(name);
        if (owner === undefined) {
          missing.push(`${f}: ${name} (undeclared)`);
        } else if (selector === undefined) {
          if (owner !== f) missing.push(`${f}: ${name} (private to ${owner})`);
        } else {
          const owned = classesOf(owner);
          if (!selectorOwned(selector, owned)) missing.push(`${f}: ${name} used by "${selector.trim()}", not an owner class`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('ownership is judged per comma-separated selector', () => {
    const owned = new Set(['ui-tooltip']);
    expect(selectorOwned('.ui-tooltip', owned)).toBe(true);
    expect(selectorOwned('.ui-tooltip--end, .ui-tooltip', new Set(['ui-tooltip', 'ui-tooltip--end']))).toBe(true);
    expect(selectorOwned('.ui-tooltip, .ui-unrelated', owned)).toBe(false);
    expect(selectorOwned('.ui-tooltip, body', owned)).toBe(false);
  });
});

/** True only when every comma-separated selector in the group names a class the owner emits. */
function selectorOwned(selector: string, owned: Set<string>): boolean {
  return selector.split(',').every((part) => {
    const named = part.match(/(?<![\w-])\.ui-[a-z][\w-]*/g)?.map((c) => c.slice(1)) ?? [];
    return named.some((c) => owned.has(c));
  });
}
