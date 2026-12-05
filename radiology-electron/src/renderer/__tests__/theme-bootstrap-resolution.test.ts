// @vitest-environment node
/**
 * AC2 (issue #65): the bootstrap ALONE resolves the persisted preference to `data-theme` before
 * the app bundle runs, defaulting to dark when nothing is stored.
 *
 * Each case loads the real src/renderer/index.html in jsdom with scripts enabled. The only
 * script that runs is the real src/renderer/public/theme-bootstrap.js, fetched through its
 * <script src> by a loader that serves the public directory; the app entry (a module script,
 * which jsdom never executes) is stubbed out by construction, so no app code takes part. The
 * theme is read at DOMContentLoaded: the point by which every deferred/module script, i.e. the
 * app bundle, would already have run, so a resolution that only the app performs cannot pass.
 * Storage and prefers-color-scheme are seeded per case (no shared state between cases).
 *
 * The expectations come from ThemeContext's exported key and resolveTheme(), so the bootstrap
 * and the React side cannot drift apart without this test failing.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JSDOM, requestInterceptor, VirtualConsole } from 'jsdom';
import { DEFAULT_THEME, resolveTheme, THEME_STORAGE_KEY, type ThemePreference } from '../src/lib/theme/ThemeContext';

const RENDERER = resolve(__dirname, '..');
const INDEX_HTML = readFileSync(join(RENDERER, 'index.html'), 'utf8');
const ORIGIN = 'http://127.0.0.1:4319';

/** Serves src/renderer/public/ at the page origin (as Vite does in dev and in out/renderer);
 * anything else gets an empty 404, so nothing but the bootstrap can run. */
function publicDirInterceptor(fetched: string[]) {
  return requestInterceptor((request) => {
    const u = new URL(request.url);
    fetched.push(u.origin === ORIGIN ? u.pathname : u.href);
    if (u.origin === ORIGIN && u.pathname === '/theme-bootstrap.js') {
      return new Response(readFileSync(join(RENDERER, 'public/theme-bootstrap.js')), {
        headers: { 'Content-Type': 'text/javascript' },
      });
    }
    return new Response('', { status: 404 });
  });
}

interface Case {
  stored?: string | null;
  osDark: boolean;
  storageThrows?: boolean;
  noMatchMedia?: boolean;
}

/** Loads index.html; resolves with data-theme as it stood at DOMContentLoaded. */
async function load(c: Case): Promise<{ theme: string | null; fetched: string[]; errors: string[] }> {
  const fetched: string[] = [];
  const errors: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push(String(e)));
  let themeAtDcl: string | null = null;
  const dom = new JSDOM(INDEX_HTML, {
    url: `${ORIGIN}/index.html`,
    runScripts: 'dangerously',
    resources: { interceptors: [publicDirInterceptor(fetched)] },
    virtualConsole,
    beforeParse(window) {
      if (c.storageThrows) {
        Object.defineProperty(window, 'localStorage', {
          configurable: true,
          get() {
            throw new DOMException('denied', 'SecurityError');
          },
        });
      } else if (c.stored != null) {
        window.localStorage.setItem(THEME_STORAGE_KEY, c.stored);
      }
      if (!c.noMatchMedia) {
        (window as unknown as { matchMedia: (q: string) => { matches: boolean; media: string } }).matchMedia = (q) => ({
          matches: q === '(prefers-color-scheme: dark)' ? c.osDark : false,
          media: q,
        });
      }
      window.document.addEventListener('DOMContentLoaded', () => {
        themeAtDcl = window.document.documentElement.getAttribute('data-theme');
      });
    },
  });
  await new Promise<void>((done) => dom.window.addEventListener('load', () => done()));
  dom.window.close();
  return { theme: themeAtDcl, fetched, errors };
}

describe('AC2: theme-bootstrap.js resolves data-theme before the app bundle', () => {
  const cases: Array<[ThemePreference, boolean]> = [
    ['light', false],
    ['light', true],
    ['dark', false],
    ['dark', true],
    ['system', false],
    ['system', true],
  ];
  for (const [stored, osDark] of cases) {
    it(`stored '${stored}', OS ${osDark ? 'dark' : 'light'} -> ${resolveTheme(stored, osDark)}`, async () => {
      const { theme, fetched, errors } = await load({ stored, osDark });
      expect(errors).toEqual([]);
      expect(fetched).toContain('/theme-bootstrap.js');
      expect(theme).toBe(resolveTheme(stored, osDark));
    });
  }

  it('the explicit choices override the static attribute and the OS: light shows light on a dark OS', async () => {
    expect((await load({ stored: 'light', osDark: true })).theme).toBe('light');
    expect((await load({ stored: 'system', osDark: false })).theme).toBe('light');
  });

  it(`nothing stored -> ${DEFAULT_THEME} on either OS setting (the original look)`, async () => {
    expect(DEFAULT_THEME).toBe('dark');
    expect((await load({ stored: null, osDark: false })).theme).toBe('dark');
    expect((await load({ stored: null, osDark: true })).theme).toBe('dark');
  });

  it('an unknown stored value -> dark', async () => {
    expect((await load({ stored: 'sepia', osDark: false })).theme).toBe('dark');
    expect((await load({ stored: 'LIGHT', osDark: false })).theme).toBe('dark');
  });

  it('storage that throws, or no matchMedia, still leaves a valid theme and no script error', async () => {
    const blocked = await load({ storageThrows: true, osDark: false });
    expect(blocked.errors).toEqual([]);
    expect(blocked.theme).toBe('dark');
    const noMq = await load({ stored: 'system', osDark: true, noMatchMedia: true });
    expect(noMq.errors).toEqual([]);
    expect(noMq.theme).toBe('dark');
  });

  it('index.html names the bootstrap with a root path the dev server and the build both serve', () => {
    const doc = new JSDOM(INDEX_HTML).window.document;
    const srcs = [...doc.head.querySelectorAll('script[src]')].map((s) => s.getAttribute('src'));
    expect(srcs).toContain('/theme-bootstrap.js');
  });
});
