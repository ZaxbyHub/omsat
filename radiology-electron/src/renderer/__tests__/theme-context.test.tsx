/**
 * AC3 (issue #65): Settings -> Appearance (the vendored SegmentedControl) persists the choice,
 * flips `data-theme`, and follows prefers-color-scheme changes while the choice is System.
 *
 * Renders the real <App /> (which provides ThemeProvider) with the real SettingsPanel and the
 * real appStore. Every test seeds its own persisted key and its own emulated OS colour scheme
 * (a controllable matchMedia), and the afterEach removes both and resets the attribute, so no
 * test inherits another's theme.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import { THEME_STORAGE_KEY, ThemeProvider, useTheme } from '../src/lib/theme';

vi.mock('../src/hooks/useAudioDevices', () => ({
  useAudioDevices: () => ({ devices: [], selectedDevice: null, handleDeviceChange: vi.fn(), error: null }),
}));

import App from '../src/App';

/** An emulated OS colour scheme: matchMedia('(prefers-color-scheme: dark)') with change events. */
function emulateColorScheme(initialDark: boolean) {
  let dark = initialDark;
  const listeners = new Set<(e: MediaQueryListEvent) => void>();
  const mql = {
    get matches() {
      return dark;
    },
    media: '(prefers-color-scheme: dark)',
    onchange: null,
    addEventListener: (_: string, l: (e: MediaQueryListEvent) => void) => listeners.add(l),
    removeEventListener: (_: string, l: (e: MediaQueryListEvent) => void) => listeners.delete(l),
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  };
  window.matchMedia = vi.fn((q: string) =>
    q === '(prefers-color-scheme: dark)' ? (mql as unknown as MediaQueryList) : ({ matches: false } as MediaQueryList)
  );
  return {
    set(next: boolean) {
      dark = next;
      act(() => {
        for (const l of [...listeners]) l({ matches: next, media: mql.media } as MediaQueryListEvent);
      });
    },
    listenerCount: () => listeners.size,
  };
}

const theme = (): string | null => document.documentElement.getAttribute('data-theme');

async function openAppearance(): Promise<HTMLElement> {
  render(<App />);
  await act(async () => {
    useAppStore.setState({ settingsOpen: true });
  });
  const dialog = await screen.findByRole('dialog', { name: 'Settings' });
  return within(dialog).getByRole('group', { name: 'Theme' });
}

beforeEach(() => {
  localStorage.removeItem(THEME_STORAGE_KEY);
  document.documentElement.setAttribute('data-theme', 'dark'); // index.html's static default
  useAppStore.setState({ settingsOpen: false, helpOpen: false, trainingModeEnabled: false });
});

afterEach(() => {
  localStorage.removeItem(THEME_STORAGE_KEY);
  document.documentElement.setAttribute('data-theme', 'dark');
  delete (window as Partial<Window>).matchMedia;
});

describe('AC3: the Appearance control drives ThemeContext', () => {
  it('nothing stored: Dark is selected and the page stays dark (no flip on mount)', async () => {
    emulateColorScheme(false);
    const group = await openAppearance();
    expect(within(group).getByRole('radio', { name: 'Dark' })).toBeChecked();
    expect(theme()).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it('choosing Light persists it and flips data-theme; Dark flips it back', async () => {
    emulateColorScheme(true);
    const group = await openAppearance();
    fireEvent.click(within(group).getByRole('radio', { name: 'Light' }));
    expect(theme()).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(within(group).getByRole('radio', { name: 'Light' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: 'Dark' }));
    expect(theme()).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('the persisted choice is what a fresh mount shows', async () => {
    emulateColorScheme(true);
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    const group = await openAppearance();
    expect(theme()).toBe('light');
    expect(within(group).getByRole('radio', { name: 'Light' })).toBeChecked();
  });

  it('System follows prefers-color-scheme, including changes while it is selected', async () => {
    const os = emulateColorScheme(false);
    const group = await openAppearance();
    fireEvent.click(within(group).getByRole('radio', { name: 'System' }));
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');
    expect(theme()).toBe('light');
    os.set(true);
    expect(theme()).toBe('dark');
    os.set(false);
    expect(theme()).toBe('light');
  });

  it('an explicit Light or Dark ignores OS changes', async () => {
    const os = emulateColorScheme(false);
    const group = await openAppearance();
    fireEvent.click(within(group).getByRole('radio', { name: 'Light' }));
    os.set(true);
    expect(theme()).toBe('light');
    fireEvent.click(within(group).getByRole('radio', { name: 'Dark' }));
    os.set(false);
    expect(theme()).toBe('dark');
  });

  it('stored System on a dark OS mounts dark, and the listener is removed on unmount', async () => {
    const os = emulateColorScheme(true);
    localStorage.setItem(THEME_STORAGE_KEY, 'system');
    const { unmount } = render(
      <ThemeProvider>
        <span />
      </ThemeProvider>
    );
    expect(theme()).toBe('dark');
    expect(os.listenerCount()).toBe(1);
    unmount();
    expect(os.listenerCount()).toBe(0);
  });

  it('works without matchMedia (System resolves to dark, like the bootstrap) and when storage throws', () => {
    delete (window as Partial<Window>).matchMedia;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    let api: ReturnType<typeof useTheme> | null = null;
    function Probe() {
      api = useTheme();
      return null;
    }
    try {
      render(
        <ThemeProvider>
          <Probe />
        </ThemeProvider>
      );
      act(() => api!.setPreference('light'));
      expect(theme()).toBe('light');
      act(() => api!.setPreference('system'));
      expect(theme()).toBe('dark');
    } finally {
      spy.mockRestore();
    }
  });

  it('stored System with no matchMedia mounts dark, agreeing with theme-bootstrap.js', () => {
    delete (window as Partial<Window>).matchMedia;
    localStorage.setItem(THEME_STORAGE_KEY, 'system');
    document.documentElement.setAttribute('data-theme', 'light'); // prove the provider sets it
    render(
      <ThemeProvider>
        <span />
      </ThemeProvider>
    );
    expect(theme()).toBe('dark');
  });

  it('stored System on a light OS mounts light and the System option is checked', async () => {
    emulateColorScheme(false);
    localStorage.setItem(THEME_STORAGE_KEY, 'system');
    const group = await openAppearance();
    expect(theme()).toBe('light');
    expect(within(group).getByRole('radio', { name: 'System' })).toBeChecked();
  });

  it('useTheme outside the provider fails loudly', () => {
    function Orphan() {
      useTheme();
      return null;
    }
    // React reports the render error through window 'error' and console.error: keep the log quiet.
    const quiet = (e: ErrorEvent): void => e.preventDefault();
    window.addEventListener('error', quiet);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<Orphan />)).toThrow('useTheme must be used within a ThemeProvider');
    err.mockRestore();
    window.removeEventListener('error', quiet);
  });
});
