/**
 * Light / dark / system theming (issue #65). Ported from trainingapp@ce6b7c6
 * web_ui/src/lib/theme/ThemeContext.tsx, adapted to omsat:
 *  - every preference is persisted, 'system' included, and NOTHING stored means 'dark' (the
 *    app's original look), not "follow the OS": trainingapp stores only light/dark and treats
 *    an empty key as system;
 *  - the pre-paint resolution lives in src/renderer/public/theme-bootstrap.js (an external
 *    same-origin script; the renderer CSP forbids inline scripts), which must agree with
 *    resolveTheme() below. theme-bootstrap-resolution.test.ts runs that file against these
 *    exports, so the two cannot drift apart;
 *  - no theme-color meta to sync (an Electron window has no browser chrome to tint).
 *
 * The provider re-applies `data-theme` on <html> whenever the resolved theme changes. Its
 * first render reads the same storage key the bootstrap read, so it agrees with the
 * attribute already on the page: mounting causes no theme change and no flash. That includes a
 * stored 'system' where matchMedia is unavailable: both fall back to dark (DEFAULT_THEME), never light.
 * Theming rides the CSS variables only (lumen-tokens.css `:root` = light,
 * `[data-theme="dark"]` = dark); tailwind.config.js is untouched (AC5).
 */
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import {
  DARK_QUERY,
  DEFAULT_THEME,
  readStoredPreference,
  resolveTheme,
  THEME_STORAGE_KEY,
  type ThemeMode,
  type ThemePreference,
} from './preference';

export {
  DARK_QUERY,
  DEFAULT_THEME,
  isThemePreference,
  readStoredPreference,
  resolveTheme,
  THEME_PREFERENCES,
  THEME_STORAGE_KEY,
} from './preference';
export type { ThemeMode, ThemePreference } from './preference';

function darkQuery(): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(DARK_QUERY) : null;
}

interface ThemeContextValue {
  /** The applied theme (always concrete). */
  theme: ThemeMode;
  /** The user's choice; 'system' follows prefers-color-scheme. */
  preference: ThemePreference;
  /** Persist and apply a preference. */
  setPreference: (preference: ThemePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

export function ThemeProvider({ children }: { children: ReactNode }): JSX.Element {
  const [stored, setStored] = useState<ThemePreference | null>(readStoredPreference);
  const [systemDark, setSystemDark] = useState<boolean>(() => darkQuery()?.matches ?? DEFAULT_THEME === 'dark');

  // Follow the OS while the preference is 'system' (the listener always runs; resolveTheme
  // ignores it for an explicit light/dark).
  useLayoutEffect(() => {
    const mq = darkQuery();
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent): void => setSystemDark(e.matches);
    setSystemDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const theme = resolveTheme(stored, systemDark);

  // Layout effect: the attribute changes in the same frame as the control that changed it.
  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const setPreference = useCallback((next: ThemePreference) => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage unavailable: the choice still applies for this session.
    }
    setStored(next);
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, preference: stored ?? DEFAULT_THEME, setPreference }),
    [theme, stored, setPreference]
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (context === undefined) throw new Error('useTheme must be used within a ThemeProvider');
  return context;
}
