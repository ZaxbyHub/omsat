/**
 * Acceptance check AC3 (issue #64) — class NEW-SURFACE.
 *
 * Contract: Settings and Keyboard Help are ui/Dialogs (adopted together). While
 * either is open, Escape closes it and never reaches the app's Escape shortcut:
 * the transcript clear is not armed (clearArmed stays false) and a recording is
 * not toggled. Once every dialog is closed, Escape arms the clear (or stops the
 * recording) exactly as before. The vendored overlay stack owns Escape in the
 * capture phase, before the bubble-phase window listener in useKeyboardShortcuts.
 *
 * The full REAL App is mounted (real useKeyboardShortcuts, real dialogs, real
 * overlay stack); only the browser/electron seams are stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act, screen } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';

function installElectronAPI(): void {
  (window as any).electronAPI = {
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({
      runtime: 'R', device: 'CPU', model: 'M', ready: true, status: 'ready', message: 'Ready',
    })),
    on: vi.fn((_channel: string, _cb: unknown) => () => undefined),
    setAlwaysOnTop: vi.fn(async () => undefined),
    restartBackend: vi.fn(async () => undefined),
  };
}

function installMediaDevices(): void {
  (navigator as any).mediaDevices = {
    getUserMedia: vi.fn(async () => ({ getTracks: () => [], getAudioTracks: () => [] })),
    enumerateDevices: vi.fn(async () => [{ deviceId: 'real-1', label: 'Mic', kind: 'audioinput' }]),
    addEventListener: () => () => undefined,
    removeEventListener: () => undefined,
  };
}

function resetStore(overrides: Record<string, unknown> = {}): void {
  useAppStore.setState({
    transcript: 'clinical note text',
    isRecording: false,
    isProcessingChunk: false,
    settingsOpen: false,
    helpOpen: false,
    trainingModeEnabled: false,
    selectedDevice: null,
    alwaysOnTop: false,
    backendInfo: null,
    backendReady: true,
    backendStatus: { state: 'ready', message: 'Ready' },
    clearArmed: false,
    ...overrides,
  });
}

/** Escape pressed where the user's focus is (inside the dialog, on its Close button). */
async function pressEscape(): Promise<void> {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' });
  });
}

let toggles = 0;
const countToggle = (): void => {
  toggles += 1;
};

describe('AC3 (issue #64): Escape closes the Settings / Keyboard Help dialogs and never arms the clear', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    installElectronAPI();
    installMediaDevices();
    toggles = 0;
    window.addEventListener('toggle-recording', countToggle, true);
  });
  afterEach(() => {
    window.removeEventListener('toggle-recording', countToggle, true);
  });

  it('Settings (opened with Ctrl+,): Escape closes it, clearArmed stays false; the next Escape arms as before', async () => {
    render(<App />);
    await act(async () => {
      fireEvent.keyDown(window, { key: ',', code: 'Comma', ctrlKey: true });
    });
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog.contains(document.activeElement), 'AC3: focus moves into the Settings dialog').toBe(true);

    await pressEscape();
    expect(screen.queryByRole('dialog'), 'AC3: Escape must close Settings').toBeNull();
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().clearArmed, 'AC3: the Escape that closed Settings must not arm the clear').toBe(false);
    expect(screen.queryByText('Confirm clear?')).toBeNull();
    expect(useAppStore.getState().transcript).toBe('clinical note text');

    await pressEscape();
    expect(useAppStore.getState().clearArmed, 'AC3: with no dialog open, Escape arms the clear exactly as before').toBe(true);
    expect(useAppStore.getState().transcript).toBe('clinical note text');
  });

  it('Keyboard Help (opened with ?): Escape closes it, clearArmed stays false; the next Escape arms as before', async () => {
    render(<App />);
    await act(async () => {
      fireEvent.keyDown(window, { key: '?', code: 'Slash', shiftKey: true });
    });
    const dialog = await screen.findByRole('dialog', { name: 'Keyboard Shortcuts' });
    expect(dialog.contains(document.activeElement), 'AC3: focus moves into the help dialog').toBe(true);

    await pressEscape();
    expect(screen.queryByRole('dialog'), 'AC3: Escape must close Keyboard Help').toBeNull();
    expect(useAppStore.getState().helpOpen).toBe(false);
    expect(useAppStore.getState().clearArmed, 'AC3: the Escape that closed Help must not arm the clear').toBe(false);

    await pressEscape();
    expect(useAppStore.getState().clearArmed).toBe(true);
  });

  it('Escape with focus left on the page body still belongs to the open dialog', async () => {
    resetStore({ settingsOpen: true });
    render(<App />);
    await screen.findByRole('dialog', { name: 'Settings' });
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useAppStore.getState().clearArmed).toBe(false);
  });

  it('both dialogs open: each Escape closes one dialog, and only the third Escape reaches the app', async () => {
    resetStore({ settingsOpen: true, helpOpen: true });
    render(<App />);
    expect(await screen.findAllByRole('dialog')).toHaveLength(2);

    await pressEscape();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(useAppStore.getState().clearArmed).toBe(false);

    await pressEscape();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useAppStore.getState().clearArmed).toBe(false);

    await pressEscape();
    expect(useAppStore.getState().clearArmed).toBe(true);
  });

  it('while recording: Escape in an open dialog closes it without stopping the recording', async () => {
    resetStore({ settingsOpen: true, isRecording: true });
    render(<App />);
    await screen.findByRole('dialog', { name: 'Settings' });

    await pressEscape();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toggles, 'AC3: the Escape that closed Settings must not toggle the recording').toBe(0);

    await pressEscape();
    expect(toggles, 'AC3: with no dialog open, Escape stops the recording exactly as before').toBe(1);
  });
});
