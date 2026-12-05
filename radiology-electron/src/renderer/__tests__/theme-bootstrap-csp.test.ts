// @vitest-environment node
/**
 * AC1 (issue #65): the pre-paint theme bootstrap is an EXTERNAL same-origin script in <head>,
 * before the app bundle, shipped in out/renderer; the page has no inline <script> at all; the
 * CSP keeps `script-src 'self'`.
 *
 * Nothing here is inferred from the source text: the renderer is built for real (electron-vite's
 * own config resolution, then Vite's build of the renderer target, the same two steps
 * `npm run build` runs) into a temporary directory, and the emitted index.html is read with
 * jsdom's HTML parser (parse5), so the DOM below is the DOM a browser builds from that file.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';

const APP = resolve(__dirname, '../../..');
const PUBLIC_BOOTSTRAP = join(APP, 'src/renderer/public/theme-bootstrap.js');
/** Where the packaged app loads the page from (main/index.ts: loadFile(.../renderer/index.html)). */
const PAGE_URL = 'file:///C:/app/resources/app.asar/out/renderer/index.html';

let outDir = '';
let builtHtml = '';

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'omsat-renderer-build-'));
  const { resolveConfig } = await import('electron-vite');
  const { build } = await import('vite');
  const previous = process.env.NODE_ENV_ELECTRON_VITE;
  process.env.NODE_ENV_ELECTRON_VITE = 'production';
  try {
    const resolved = await resolveConfig(
      { root: APP, configFile: join(APP, 'electron.vite.config.ts'), logLevel: 'silent' },
      'build',
      'production'
    );
    const renderer = resolved.config?.renderer;
    if (!renderer) throw new Error('electron-vite resolved no renderer config');
    await build({
      ...renderer,
      logLevel: 'silent',
      build: { ...renderer.build, outDir, emptyOutDir: true, watch: null },
    });
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV_ELECTRON_VITE;
    else process.env.NODE_ENV_ELECTRON_VITE = previous;
  }
  builtHtml = readFileSync(join(outDir, 'index.html'), 'utf8');
}, 180_000);

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const parse = (html: string): Document => new JSDOM(html, { url: PAGE_URL }).window.document;
const sameOriginUrl = (src: string): string => new URL(src, PAGE_URL).href;

/** CSP directives of the page's meta policy, as name -> source list. */
function cspDirectives(doc: Document): Map<string, string[]> {
  const metas = [...doc.querySelectorAll('meta')].filter(
    (m) => (m.getAttribute('http-equiv') || '').toLowerCase() === 'content-security-policy'
  );
  expect(metas, 'exactly one CSP meta').toHaveLength(1);
  const out = new Map<string, string[]>();
  for (const part of (metas[0].getAttribute('content') || '').split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/).filter(Boolean);
    if (!name) continue;
    const key = name.toLowerCase();
    // Browsers honour the FIRST of a repeated directive and ignore the rest, so a later
    // `script-src 'self'` must not be able to vouch for an earlier, laxer one (or vice versa).
    if (out.has(key)) throw new Error(`duplicate CSP directive: ${key}`);
    out.set(key, sources);
  }
  return out;
}

describe('AC1: the built renderer loads the theme bootstrap as an external script before the app', () => {
  it('ships theme-bootstrap.js byte for byte in the build output', () => {
    const shipped = join(outDir, 'theme-bootstrap.js');
    expect(existsSync(shipped), 'out/renderer/theme-bootstrap.js').toBe(true);
    expect(readFileSync(shipped).equals(readFileSync(PUBLIC_BOOTSTRAP))).toBe(true);
  });

  it('references it from <head> as a classic, synchronous, same-origin script', () => {
    const doc = parse(builtHtml);
    const tags = [...doc.querySelectorAll('script')].filter(
      (s) => s.hasAttribute('src') && sameOriginUrl(s.getAttribute('src')!) === sameOriginUrl('./theme-bootstrap.js')
    );
    expect(tags, 'one <script src> naming theme-bootstrap.js').toHaveLength(1);
    const tag = tags[0];
    expect(tag.parentElement?.tagName).toBe('HEAD');
    // Classic and parser-blocking: a module, async or defer script would run after first paint.
    expect(tag.getAttribute('type')).toBeNull();
    expect(tag.hasAttribute('async')).toBe(false);
    expect(tag.hasAttribute('defer')).toBe(false);
    // Same origin as the page: the packaged file:// directory, not another host or the drive root.
    expect(new URL(tag.getAttribute('src')!, PAGE_URL).origin).toBe(new URL(PAGE_URL).origin);
    expect(sameOriginUrl(tag.getAttribute('src')!)).toBe(new URL('theme-bootstrap.js', PAGE_URL).href);
  });

  it('places it before the app bundle and before every other script', () => {
    const doc = parse(builtHtml);
    const scripts = [...doc.querySelectorAll('script')];
    const bundle = scripts.filter((s) => s.getAttribute('type') === 'module');
    expect(bundle.length, 'the app bundle is a module script').toBeGreaterThanOrEqual(1);
    expect(scripts[0].getAttribute('src') && sameOriginUrl(scripts[0].getAttribute('src')!)).toBe(
      sameOriginUrl('./theme-bootstrap.js')
    );
    for (const b of bundle) {
      expect(scripts[0].compareDocumentPosition(b) & 4 /* DOCUMENT_POSITION_FOLLOWING */).toBeTruthy();
    }
  });

  it('contains zero inline <script> elements and no inline event handlers', () => {
    const doc = parse(builtHtml);
    const scripts = [...doc.querySelectorAll('script')];
    expect(scripts.length).toBeGreaterThanOrEqual(2);
    for (const s of scripts) {
      expect(s.hasAttribute('src'), `inline script: ${s.outerHTML}`).toBe(true);
      expect(s.textContent?.trim(), `script with a body: ${s.outerHTML}`).toBe('');
    }
    const handlers = [...doc.querySelectorAll('*')].flatMap((el) =>
      [...el.attributes].filter((a) => /^on/i.test(a.name)).map((a) => `${el.tagName}[${a.name}]`)
    );
    expect(handlers).toEqual([]);
  });

  it("keeps the CSP: script-src is exactly 'self' (no unsafe-inline, nonce or hash)", () => {
    for (const doc of [parse(builtHtml), parse(readFileSync(join(APP, 'src/renderer/index.html'), 'utf8'))]) {
      const csp = cspDirectives(doc);
      expect(csp.get('script-src')).toEqual(["'self'"]);
      expect(csp.get('default-src')).toEqual(["'self'"]);
      expect(csp.has('script-src-elem')).toBe(false);
      expect(csp.has('script-src-attr')).toBe(false);
    }
  });

  it('the CSP parser rejects a duplicated directive (first wins in browsers)', () => {
    const page = (csp: string): Document =>
      parse(`<html><head><meta http-equiv="Content-Security-Policy" content="${csp}"></head></html>`);
    expect(cspDirectives(page("default-src 'self'; script-src 'self'")).get('script-src')).toEqual(["'self'"]);
    expect(() => cspDirectives(page("script-src 'unsafe-inline'; script-src 'self'"))).toThrow(/duplicate CSP directive: script-src/);
    expect(() => cspDirectives(page("script-src 'self'; SCRIPT-SRC 'unsafe-inline'"))).toThrow(/duplicate/);
  });

  it('keeps the static data-theme="dark" on <html> as the no-script default', () => {
    expect(parse(builtHtml).documentElement.getAttribute('data-theme')).toBe('dark');
  });
});
