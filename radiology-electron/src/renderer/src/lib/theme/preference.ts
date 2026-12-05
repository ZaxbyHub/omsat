/**
 * Theme preference model (issue #65), shared by ThemeContext and the visual sweep, and pinned
 * against src/renderer/public/theme-bootstrap.js by theme-bootstrap-resolution.test.ts.
 * No React here, so the Playwright sweep can import it too.
 */
export type ThemeMode = 'light' | 'dark';
export type ThemePreference = 'light' | 'dark' | 'system';

export const THEME_STORAGE_KEY = 'omsat.theme-preference';
/** What the app shows when nothing (or nothing valid) is stored. */
export const DEFAULT_THEME: ThemeMode = 'dark';
export const THEME_PREFERENCES: readonly ThemePreference[] = ['light', 'dark', 'system'];
export const DARK_QUERY = '(prefers-color-scheme: dark)';

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark' || value === 'system';
}

/** The theme a preference shows, given whether the OS asks for dark. */
export function resolveTheme(preference: ThemePreference | null, systemDark: boolean): ThemeMode {
  if (preference === 'light' || preference === 'dark') return preference;
  if (preference === 'system') return systemDark ? 'dark' : 'light';
  return DEFAULT_THEME;
}

/** The stored preference, or null when nothing valid is stored or storage is unavailable. */
export function readStoredPreference(): ThemePreference | null {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(stored) ? stored : null;
  } catch {
    return null;
  }
}
