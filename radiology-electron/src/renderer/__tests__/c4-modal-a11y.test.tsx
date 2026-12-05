/**
 * Acceptance check C4 (AC4) — class DISCRIMINATING (RED at base 94d0576).
 *
 * Renders the REAL SettingsPanel and the REAL KeyboardHelp against the REAL
 * appStore (driven with useAppStore.setState). useAudioDevices is mocked.
 *
 * For EACH modal while open, asserts:
 *   - wrapper exposes role="dialog" and aria-modal="true"
 *   - Tab keydown from the last focusable wraps to the first (focus trap)
 *   - Escape keydown closes the modal (store flag -> false)
 *   - focus returns to the pre-open opener element after close
 * Every expect() failure message starts with the unique prefix `C4:`.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';

vi.mock('../src/hooks/useAudioDevices', () => ({
  useAudioDevices: () => ({
    devices: [],
    selectedDevice: null,
    handleDeviceChange: vi.fn(),
    error: null,
  }),
}));

import { SettingsPanel } from '../src/components/SettingsPanel';
import { KeyboardHelp } from '../src/components/KeyboardHelp';
import { ThemeProvider } from '../src/lib/theme';

function getDialog(): HTMLElement | null {
  return screen.queryByRole('dialog');
}

function focusablesIn(dialog: HTMLElement): HTMLElement[] {
  return Array.from(
    dialog.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => !(el as HTMLButtonElement).disabled);
}

/** Renders <opener + modal>, focuses the opener, then opens the modal via the store. */
async function renderOpen(
  modal: React.ReactElement,
  openFlag: 'settingsOpen' | 'helpOpen'
): Promise<HTMLElement> {
  const utils = render(
    <>
      <button type="button" data-testid="opener">
        Opener
      </button>
      {/* SettingsPanel's Appearance section reads the theme context (issue #65), which App provides. */}
      <ThemeProvider>{modal}</ThemeProvider>
    </>
  );
  const opener = utils.getByTestId('opener');
  act(() => {
    opener.focus();
  });
  await act(async () => {
    useAppStore.setState({ [openFlag]: true } as any);
  });
  return opener;
}

describe('C4 (AC4): modal dialog semantics — role, aria-modal, focus trap, Escape, focus restore', () => {
  beforeEach(() => {
    useAppStore.setState({
      settingsOpen: false,
      helpOpen: false,
      trainingModeEnabled: false,
      transcript: '',
      backendInfo: null,
      backendReady: false,
      backendStatus: { state: 'initializing', message: 'Initializing...' },
    });
    const api = window as any;
    api.electronAPI.getBackendInfo = vi.fn(async () => ({
      runtime: 'Electron/Node',
      device: 'CPU',
      model: 'MedASR CTC',
      ready: true,
      status: 'ready',
      message: 'Ready',
    }));
    api.electronAPI.setAlwaysOnTop = vi.fn(async () => undefined);
    api.electronAPI.restartBackend = vi.fn(async () => undefined);
    api.electronAPI.getVocabularyTerms = vi.fn(async () => ({ corrections: {} }));
    api.electronAPI.addVocabularyTerm = vi.fn(async () => undefined);
    api.electronAPI.deleteVocabularyTerm = vi.fn(async () => undefined);
  });

  // ---------- SettingsPanel ----------

  it('SettingsPanel exposes role=dialog with aria-modal while open', async () => {
    await renderOpen(<SettingsPanel />, 'settingsOpen');
    await waitFor(() => {
      expect(getDialog() !== null, 'C4: SettingsPanel must expose role=dialog while open').toBe(true);
    });
    const dialog = getDialog() as HTMLElement;
    expect(
      dialog.getAttribute('aria-modal'),
      'C4: SettingsPanel dialog must set aria-modal to true'
    ).toBe('true');
  });

  it('SettingsPanel traps Tab focus inside the dialog', async () => {
    await renderOpen(<SettingsPanel />, 'settingsOpen');
    await waitFor(() => {
      expect(
        getDialog() !== null,
        'C4: SettingsPanel must expose role=dialog while open (focus trap test)'
      ).toBe(true);
    });
    const dialog = getDialog() as HTMLElement;
    const focusables = focusablesIn(dialog);
    expect(
      focusables.length > 0,
      'C4: SettingsPanel dialog must contain focusable elements to trap'
    ).toBe(true);
    const last = focusables[focusables.length - 1];
    act(() => {
      last.focus();
    });
    fireEvent.keyDown(last, { key: 'Tab' });
    const active = document.activeElement as HTMLElement;
    expect(
      dialog.contains(active),
      'C4: Tab from the last focusable must keep focus inside the SettingsPanel dialog (focus trap)'
    ).toBe(true);
    expect(
      focusables.indexOf(active) <= 0,
      'C4: Tab from the last focusable must wrap focus to the first focusable in the SettingsPanel dialog'
    ).toBe(true);
  });

  it('SettingsPanel closes on Escape and restores focus to the opener', async () => {
    const opener = await renderOpen(<SettingsPanel />, 'settingsOpen');
    await waitFor(() => {
      expect(
        getDialog() !== null,
        'C4: SettingsPanel must expose role=dialog while open (Escape test)'
      ).toBe(true);
    });
    const dialog = getDialog() as HTMLElement;
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
    await waitFor(() => {
      expect(
        useAppStore.getState().settingsOpen,
        'C4: Escape must close the SettingsPanel (settingsOpen is still true)'
      ).toBe(false);
    });
    await waitFor(() => {
      expect(
        document.activeElement === opener || opener.contains(document.activeElement),
        'C4: focus must return to the opener element after the SettingsPanel closes'
      ).toBe(true);
    });
  });

  // ---------- KeyboardHelp ----------

  it('KeyboardHelp exposes role=dialog with aria-modal while open', async () => {
    await renderOpen(<KeyboardHelp />, 'helpOpen');
    await waitFor(() => {
      expect(getDialog() !== null, 'C4: KeyboardHelp must expose role=dialog while open').toBe(true);
    });
    const dialog = getDialog() as HTMLElement;
    expect(
      dialog.getAttribute('aria-modal'),
      'C4: KeyboardHelp dialog must set aria-modal to true'
    ).toBe('true');
  });

  it('KeyboardHelp traps Tab focus inside the dialog', async () => {
    await renderOpen(<KeyboardHelp />, 'helpOpen');
    await waitFor(() => {
      expect(
        getDialog() !== null,
        'C4: KeyboardHelp must expose role=dialog while open (focus trap test)'
      ).toBe(true);
    });
    const dialog = getDialog() as HTMLElement;
    const focusables = focusablesIn(dialog);
    expect(
      focusables.length > 0,
      'C4: KeyboardHelp dialog must contain focusable elements to trap'
    ).toBe(true);
    const last = focusables[focusables.length - 1];
    act(() => {
      last.focus();
    });
    fireEvent.keyDown(last, { key: 'Tab' });
    const active = document.activeElement as HTMLElement;
    expect(
      dialog.contains(active),
      'C4: Tab from the last focusable must keep focus inside the KeyboardHelp dialog (focus trap)'
    ).toBe(true);
    expect(
      focusables.indexOf(active) <= 0,
      'C4: Tab from the last focusable must wrap focus to the first focusable in the KeyboardHelp dialog'
    ).toBe(true);
  });

  it('KeyboardHelp closes on Escape and restores focus to the opener', async () => {
    const opener = await renderOpen(<KeyboardHelp />, 'helpOpen');
    await waitFor(() => {
      expect(
        getDialog() !== null,
        'C4: KeyboardHelp must expose role=dialog while open (Escape test)'
      ).toBe(true);
    });
    const dialog = getDialog() as HTMLElement;
    fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
    await waitFor(() => {
      expect(
        useAppStore.getState().helpOpen,
        'C4: Escape must close the KeyboardHelp (helpOpen is still true)'
      ).toBe(false);
    });
    await waitFor(() => {
      expect(
        document.activeElement === opener || opener.contains(document.activeElement),
        'C4: focus must return to the opener element after the KeyboardHelp closes'
      ).toBe(true);
    });
  });
});
