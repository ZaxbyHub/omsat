/**
 * Acceptance check AC5 (issue #64) — class NEW-SURFACE.
 *
 * Contract: stacking follows the Lumen z-contract — contained 200 < drawer 300 <
 * dialog 1000 < boot 1100 < toast 1200 (vendored ui.css / toast.css; tooltip 1090
 * and the combobox list 1050 sit between dialog and toast). The app's own layers
 * are named Tailwind tiers: the in-page tiers content < chrome < control sit below
 * `contained`, and the LoadingScreen gate sits AT `contained` (above the record
 * button, below the Settings dialog that holds the restart-engine recovery control,
 * below the toasts). No literal z-[60] / z-[70] / z-10..z-50 utility remains in
 * the components or App.tsx.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import * as ts from 'typescript';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(here, '../src');
const read = (p: string): string => readFileSync(p, 'utf8');
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const zIndex: Record<string, string> = createRequire(import.meta.url)('../../../tailwind.config.js').theme.extend.zIndex;

/** z-index declared by the first rule whose selector is exactly `selector`. */
function zOf(css: string, selector: string): number {
  for (const m of stripComments(css).matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const sels = m[1].split(',').map((s) => s.trim());
    if (!sels.includes(selector)) continue;
    const z = /(?:^|;)\s*z-index\s*:\s*(\d+)/.exec(m[2]);
    if (z) return Number(z[1]);
  }
  throw new Error(`no z-index rule for ${selector}`);
}

const uiCss = read(join(SRC, 'ui/ui.css'));
const toastCss = read(join(SRC, 'ui/toast.css'));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]
  );
}
/** The app source files whose z-index must come from a named tier: components/ and hooks/ (.ts/.tsx,
 * plus component .css), App.tsx and main.tsx. Missing directories are tolerated (fixture trees). */
function appZSources(srcRoot: string): string[] {
  const under = (d: string): string[] => (existsSync(join(srcRoot, d)) ? walk(join(srcRoot, d)) : []);
  return [
    ...under('components').filter((f) => /\.(?:tsx?|css)$/.test(f)),
    ...under('hooks').filter((f) => /\.tsx?$/.test(f)),
    ...['App.tsx', 'main.tsx'].map((f) => join(srcRoot, f)).filter((f) => existsSync(f)),
  ];
}
const appSources = appZSources(SRC);

const Z_UTILITY = /(?<![\w-])-?z-(?:\[[^\]]*\]|\d+)(?![\w-])/g; // z-50, -z-10, z-[60]
const Z_IN_TEXT = /(?<![\w-])z-index\s*:\s*["']?-?\d/g; // CSS text: z-index: 50

/** Numeric z-index literals in app source, as hit descriptions.
 * .css: `z-index: <number>`. .ts/.tsx: decided on the TypeScript AST, not on text:
 *  - a property named zIndex (identifier, string literal, or computed `['zIndex']`) or an assignment
 *    to `x.zIndex` / `x['zIndex']` whose value is a number, a +/- number, or a string that parses as one
 *    (also through `?:`, `??` and `||` branches), and `setProperty('z-index', <number>)`;
 *  - not covered (computed, not literal at the use site): shorthand `{ zIndex }`, class fields,
 *    arithmetic or String() conversions;
 *  - Tailwind z-N / z-[..] utilities and CSS `z-index: <n>` inside string, template and JSX text. */
function zLiterals(src: string, fileName = 'x.tsx'): string[] {
  if (fileName.endsWith('.css')) return [...stripComments(src).matchAll(Z_IN_TEXT)].map((m) => m[0]);
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: string[] = [];
  const unwrap = (e: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)
      ? unwrap(e.expression)
      : e;
  const isNumeric = (raw: ts.Expression): boolean => {
    const e = unwrap(raw);
    if (ts.isNumericLiteral(e)) return true;
    if (ts.isPrefixUnaryExpression(e)) {
      return (e.operator === ts.SyntaxKind.PlusToken || e.operator === ts.SyntaxKind.MinusToken) && isNumeric(e.operand);
    }
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) {
      return e.text.trim() !== '' && Number.isFinite(Number(e.text));
    }
    // A literal reached through a branch still lands: `open ? 50 : 10`, `n ?? 50`, `n || 50`.
    if (ts.isConditionalExpression(e)) return isNumeric(e.whenTrue) || isNumeric(e.whenFalse);
    if (
      ts.isBinaryExpression(e) &&
      (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return isNumeric(e.left) || isNumeric(e.right);
    }
    return false;
  };
  const isZKey = (e: ts.Node): boolean =>
    (ts.isIdentifier(e) || ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && e.text === 'zIndex';
  const isZName = (n: ts.PropertyName): boolean =>
    ts.isComputedPropertyName(n) ? isZKey(unwrap(n.expression)) : isZKey(n);
  const textHits = (text: string): void => {
    for (const re of [Z_UTILITY, Z_IN_TEXT]) for (const m of text.matchAll(re)) hits.push(m[0]);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n) && isZName(n.name) && isNumeric(n.initializer)) {
      hits.push(`zIndex: ${n.initializer.getText(sf)}`);
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && isNumeric(n.right)) {
      const l = n.left;
      if (
        (ts.isPropertyAccessExpression(l) && l.name.text === 'zIndex') ||
        (ts.isElementAccessExpression(l) && isZKey(unwrap(l.argumentExpression)))
      ) {
        hits.push(`zIndex = ${n.right.getText(sf)}`);
      }
    } else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'setProperty' &&
      n.arguments.length >= 2 &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      n.arguments[0].text === 'z-index' &&
      isNumeric(n.arguments[1])
    ) {
      hits.push(`setProperty('z-index', ${n.arguments[1].getText(sf)})`);
    } else if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      textHits(n.text);
    } else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || n.kind === ts.SyntaxKind.JsxText) {
      textHits((n as ts.TemplateLiteralLikeNode | ts.JsxText).text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

describe('AC5 (issue #64): the Lumen z-contract', () => {
  beforeEach(() => {
    (window as any).electronAPI = {
      ...(window as any).electronAPI,
      getBackendInfo: vi.fn(async () => ({ runtime: 'R', device: 'CPU', model: 'M', ready: false })),
      restartBackend: vi.fn(async () => undefined),
      on: vi.fn(() => () => undefined),
    };
    (navigator as any).mediaDevices = {
      getUserMedia: vi.fn(async () => ({ getTracks: () => [], getAudioTracks: () => [] })),
      enumerateDevices: vi.fn(async () => [{ deviceId: 'real-1', label: 'Mic', kind: 'audioinput' }]),
      addEventListener: () => () => undefined,
      removeEventListener: () => undefined,
    };
  });

  it('the vendored layers hold the contract values', () => {
    expect(zOf(uiCss, '.ui-dialog__backdrop--contained')).toBe(200);
    expect(zOf(uiCss, '.ui-dialog__backdrop')).toBe(1000);
    expect(zOf(uiCss, '.ui-dialog__backdrop--boot')).toBe(1100);
    expect(zOf(toastCss, '.ui-toast-viewport')).toBe(1200);
    // Above the dialog (1000) so a tooltip or list inside a dialog shows over it, below the
    // boot layer (1100) and the toasts (1200); the documented values, pinned exactly.
    expect(zOf(uiCss, '.ui-tooltip')).toBe(1090);
    expect(zOf(uiCss, '.ui-combobox__list')).toBe(1050);
    for (const sel of ['.ui-tooltip', '.ui-combobox__list']) {
      expect(zOf(uiCss, sel)).toBeGreaterThan(1000);
      expect(zOf(uiCss, sel)).toBeLessThan(1100);
    }
  });

  it('the Tailwind z-scale bridges onto it: content < chrome < control < contained = the vendored 200', () => {
    const z = (k: string): number => Number(zIndex[k]);
    expect(Object.keys(zIndex).sort()).toEqual(['chrome', 'contained', 'content', 'control']);
    expect(z('content')).toBeGreaterThan(0);
    expect(z('content')).toBeLessThan(z('chrome'));
    expect(z('chrome')).toBeLessThan(z('control'));
    expect(z('control')).toBeLessThan(z('contained'));
    expect(z('contained')).toBe(zOf(uiCss, '.ui-dialog__backdrop--contained'));
  });

  it('no literal or arbitrary z utility or inline zIndex literal remains in the components, hooks, App.tsx or main.tsx', () => {
    expect(appSources.length).toBeGreaterThan(8);
    const offenders = appSources.flatMap((f) => zLiterals(read(f), f).map((m) => `${f.slice(SRC.length + 1)}: ${m}`));
    expect(offenders).toEqual([]);
  });

  it('the source collection reaches hooks/, main.tsx and component .css (fixture tree)', () => {
    const root = mkdtempSync(join(tmpdir(), 'omsat-zsrc-'));
    try {
      const files: Record<string, string> = {
        'hooks/useX.ts': 'export const s = { zIndex: 50 };\n',
        'main.tsx': "document.body.style.zIndex = '50';\n",
        'App.tsx': 'export const a = <div className="z-[60]" />;\n',
        'components/Box.tsx': 'el.style.zIndex = 5;\n',
        'components/box.css': '.b { z-index: 40; }\n',
        'components/Ok.tsx': 'export const ok = <div className="z-content" style={{ zIndex: "var(--z)" }} />;\n',
        'lib/other.ts': 'export const ignored = { zIndex: 9 };\n', // outside the scanned set
      };
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), text);
      }
      const offenders = appZSources(root)
        .flatMap((f) => zLiterals(read(f), f).map((m) => `${relative(root, f).split('\\').join('/')}: ${m}`))
        .sort();
      expect(offenders).toEqual([
        'App.tsx: z-[60]',
        'components/Box.tsx: zIndex = 5',
        'components/box.css: z-index: 4',
        'hooks/useX.ts: zIndex: 50',
        "main.tsx: zIndex = '50'",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the z-literal scanner decides on the AST: every numeric spelling is flagged, tokens and look-alikes are not', () => {
    expect(
      zLiterals(
        [
          "const u = 'z-50 -z-10 z-[60]';",
          'const a = { zIndex: 50 };',
          "const b = { zIndex: '50' };",
          'const c = { "zIndex": 5 };',
          "const d = { 'zIndex': \"7\" };",
          'const e = { zIndex : -1 };',
          'const f = `position: fixed; z-index: 50;`;',
          "el.style['zIndex'] = '50';",
          "const g = { ['zIndex']: 50 };",
          'const h = { zIndex: +50 };',
          'el.style.zIndex = 5;',
          'const i = { zIndex: (50 as number) };',
          'const j = `fixed z-50 ${x}`;',
          'const k = `${a} z-index: 5;`;',
          'const l = { zIndex: open ? 50 : 10 };',
          'const m = { zIndex: n ?? 50 };',
          "el.style.setProperty('z-index', '5');",
        ].join('\n')
      )
    ).toEqual([
      'z-50',
      '-z-10',
      'z-[60]',
      'zIndex: 50',
      "zIndex: '50'",
      'zIndex: 5',
      'zIndex: "7"',
      'zIndex: -1',
      'z-index: 5',
      "zIndex = '50'",
      'zIndex: 50',
      'zIndex: +50',
      'zIndex = 5',
      'zIndex: (50 as number)',
      'z-50',
      'z-index: 5',
      'zIndex: open ? 50 : 10',
      'zIndex: n ?? 50',
      "setProperty('z-index', '5')",
    ]);
    expect(
      zLiterals(
        [
          "const a = { zIndex: 'var(--z-toast)' };",
          'const b = { zIndex: Z.toast };',
          "import { zIndex } from './tokens';",
          'const c = `z-index: var(--z-dialog);`;',
          'const d = <div className="z-content z-chrome z-control z-contained" />;',
          'const e = { zIndexScale: 3 };',
          'const $zIndex = 50;',
          'const zIndexScale = 3;',
          "el.style.zIndex = '';",
          "const f = { zIndex: '' };",
          '// zIndex: 50 and z-50 in a comment are not code',
        ].join('\n')
      )
    ).toEqual([]);
    expect(zLiterals('.a { z-index: 12; }\n/* z-index: 5 */\n.b { z-index: var(--z); }', 'x.css')).toEqual(['z-index: 1']);
  });

  it('each app layer uses its tier: header content, footer and visualizer chrome, record control, gate contained', () => {
    const app = read(join(SRC, 'App.tsx'));
    expect(app).toMatch(/className="p-4 z-content"/);
    expect(app.match(/\bz-chrome\b/g)?.length).toBe(2);
    expect(app).toMatch(/\bz-control\b/);
    expect(read(join(SRC, 'components/TrainingMode.tsx'))).toMatch(/\bz-content\b/);
    expect(read(join(SRC, 'components/LoadingScreen.tsx'))).toMatch(/\bz-contained\b/);
  });

  it('rendered: with the engine loading and Settings open, the gate is contained and Settings is a dialog-layer portal', async () => {
    useAppStore.setState({
      backendReady: false,
      backendStatus: { state: 'loading', message: 'Loading model' },
      settingsOpen: true,
    });
    render(<App />);
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    const gate = document.querySelector('.omsat-loading-scrim') as HTMLElement;
    expect(gate).not.toBeNull();
    expect(gate).toHaveClass('z-contained');

    const backdrop = dialog.closest('.ui-dialog__backdrop') as HTMLElement;
    expect(backdrop, 'Settings renders inside a Lumen dialog backdrop').not.toBeNull();
    expect(backdrop).not.toHaveClass('ui-dialog__backdrop--contained');
    expect(backdrop).not.toHaveClass('ui-dialog__backdrop--boot');
    // Portaled to <body>: no ancestor stacking context can bury the dialog or the toasts.
    expect(backdrop.parentElement).toBe(document.body);
    expect((document.querySelector('.ui-toast-viewport') as HTMLElement).parentElement).toBe(document.body);
  });
});
