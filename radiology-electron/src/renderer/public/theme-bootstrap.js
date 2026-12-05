/*
 * Pre-paint theme bootstrap (issue #65).
 *
 * Loaded by a classic <script src="./theme-bootstrap.js"> in the <head> of index.html, before
 * the app bundle (a deferred module script), so it runs synchronously while the parser is
 * still in <head>: `data-theme` on <html> is final before the first paint, with no flash of
 * the wrong theme. It is an external same-origin file, never inline: the renderer CSP is
 * `script-src 'self'` with no 'unsafe-inline' and no nonce, and that will not change.
 *
 * Source of truth shared with src/lib/theme/ThemeContext.tsx (pinned by
 * __tests__/theme-bootstrap-resolution.test.ts, which runs this file):
 *   key       localStorage 'omsat.theme-preference'
 *   values    'light' | 'dark' | 'system'
 *   resolves  'light' -> light, 'dark' -> dark, 'system' -> prefers-color-scheme,
 *             anything else (nothing stored, an unknown value, storage unavailable) -> dark,
 *             the app's original look and the static data-theme in index.html.
 *
 * Plain ES5 with no imports: Vite copies src/renderer/public/ into out/renderer verbatim.
 */
(function () {
  var KEY = 'omsat.theme-preference';
  var theme = 'dark';
  var preference = null;
  try {
    preference = window.localStorage.getItem(KEY);
  } catch (e) {
    // Storage unavailable: keep the default.
  }
  if (preference === 'light' || preference === 'dark') {
    theme = preference;
  } else if (preference === 'system') {
    try {
      theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch (e) {
      // No matchMedia: keep the default.
    }
  }
  document.documentElement.setAttribute('data-theme', theme);
})();
