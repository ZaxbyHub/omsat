/**
 * Issue #96 AC1: shortcut ownership and focus return.
 *
 * Mounts the real App, useKeyboardShortcuts, dialog overlay stack, and dialog
 * components. Only Electron and media-device APIs are stubbed. The checks keep
 * native text and button behavior intact, bind toggle shortcuts to the topmost
 * modal, and exercise the documented close and focus-return paths.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import App from '../src/App';
import { useAppStore } from '../src/stores/appStore';

function installElectronAPI(): void {
  (window as any).electronAPI = {
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({
      runtime: 'test', device: 'CPU', model: 'test', ready: true, status: 'ready', message: 'Ready',
    })),
    getVocabularyTerms: vi.fn(async () => ({ corrections: {} })),
    on: vi.fn(() => () => undefined),
    setAlwaysOnTop: vi.fn(async () => undefined),
    restartBackend: vi.fn(async () => undefined),
  };
}

function resetStore(): void {
  useAppStore.getState().clearSession();
  useAppStore.setState({
    transcript: 'clinical note text', draftText: '', isRecording: false,
    recordingStatus: 'idle', isProcessingChunk: false,
    settingsOpen: false, helpOpen: false, trainingModeEnabled: false,
    selectedDevice: null, alwaysOnTop: false, backendInfo: null,
    backendReady: true, backendStatus: { state: 'ready', message: 'Ready' },
    clearArmed: false, sessionEpoch: 0,
  });
}

async function key(target: Element | Window, init: KeyboardEventInit): Promise<void> {
  await act(async () => { fireEvent.keyDown(target, init); });
}

beforeEach(() => {
  localStorage.clear();
  resetStore();
  installElectronAPI();
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    getUserMedia: vi.fn(async () => ({ getTracks: () => [], getAudioTracks: () => [] })),
    enumerateDevices: vi.fn(async () => []),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } });
});

afterEach(() => {
  useAppStore.getState().cancelDiscard();
  vi.restoreAllMocks();
});

describe('issue #96 AC1: shortcut ownership follows the focused control and top dialog', () => {
  it('opens and closes Keyboard Help by ? from its Close button, then restores the opener focus', async () => {
    render(<App />);
    const opener = screen.getByRole('button', { name: 'Show keyboard shortcuts' });
    opener.focus();

    await key(opener, { key: '?', code: 'Slash', shiftKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'Keyboard Shortcuts' });
    const close = within(dialog).getByRole('button', { name: 'Close keyboard shortcuts' });
    expect(close).toHaveFocus();

    await key(close, { key: '?', code: 'Slash', shiftKey: true });
    expect(screen.queryByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeNull();
    expect(useAppStore.getState().helpOpen).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('opens and closes Settings by Ctrl+, from its focused Close button', async () => {
    render(<App />);
    const opener = screen.getByRole('button', { name: 'Open settings' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    const close = within(dialog).getByRole('button', { name: 'Close' });
    expect(close).toHaveFocus();

    await key(close, { key: ',', code: 'Comma', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(document.activeElement).toBe(opener);

    await key(document.body, { key: ',', code: 'Comma', ctrlKey: true });
    const reopened = await screen.findByRole('dialog', { name: 'Settings' });
    await key(within(reopened).getByRole('button', { name: 'Close' }), { key: 'Escape', code: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
  });

  it('keeps a shortcut from a focused transcript field from opening overlays or changing app state', async () => {
    render(<App />);
    const textarea = screen.getByRole('textbox', { name: 'Transcript' }) as HTMLTextAreaElement;
    textarea.focus();
    textarea.setSelectionRange(0, 8);

    await key(textarea, { key: '?', code: 'Slash', shiftKey: true });
    await key(textarea, { key: ',', code: 'Comma', ctrlKey: true });
    await key(textarea, { key: 'F2', code: 'F2' });
    await key(textarea, { key: ' ', code: 'Space' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().helpOpen).toBe(false);
    expect(useAppStore.getState().trainingModeEnabled).toBe(false);
    expect(textarea).toHaveValue('clinical note text');
    expect(textarea.selectionStart).toBe(0);
    expect(textarea.selectionEnd).toBe(8);
  });

  it('does not open a covered Keyboard Help dialog from a focused control in the top discard dialog', async () => {
    render(<App />);
    const note = screen.getByRole('textbox', { name: 'Transcript' });
    fireEvent.change(note, { target: { value: 'Synthetic note kept during dialog coverage.' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
    });
    const dialog = await screen.findByRole('dialog', { name: 'Start a new session?' });
    const keep = within(dialog).getByRole('button', { name: 'Keep' });
    expect(keep).toHaveFocus();

    // Native buttons retain their own Space activation, so use the dialog's focused
    // text content to probe whether a lower-layer app shortcut escapes the top modal.
    const description = within(dialog).getByText('This clears the current transcript and any uncommitted draft.');
    description.setAttribute('tabindex', '-1');
    description.focus();
    await key(description, { key: '?', code: 'Slash', shiftKey: true });

    expect(useAppStore.getState().helpOpen).toBe(false);
    expect(screen.getByRole('dialog', { name: 'Start a new session?' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeNull();
  });

  it('routes F2 from a focused button without treating auto-repeat as a fresh action', async () => {
    render(<App />);
    const opener = screen.getByRole('button', { name: 'Open settings' });
    opener.focus();
    await key(opener.querySelector('svg') ?? opener, { key: 'F2', code: 'F2' });
    expect(useAppStore.getState().trainingModeEnabled).toBe(true);
    await key(opener, { key: 'F2', code: 'F2', repeat: true });
    expect(useAppStore.getState().trainingModeEnabled).toBe(true);
  });

  it('keeps Space on a focused button from dispatching the recording shortcut', async () => {
    render(<App />);
    const toggle = vi.fn();
    window.addEventListener('toggle-recording', toggle);
    const button = screen.getByRole('button', { name: /new session/i });
    await key(button, { key: ' ', code: 'Space' });
    expect(toggle).not.toHaveBeenCalled();
    window.removeEventListener('toggle-recording', toggle);
  });

  it('keeps Escape owned by the top dialog and stops recording only after dialogs close', async () => {
    useAppStore.setState({ isRecording: true, recordingStatus: 'recording', helpOpen: true });
    render(<App />);
    const toggle = vi.fn();
    window.addEventListener('toggle-recording', toggle);
    const dialog = await screen.findByRole('dialog', { name: 'Keyboard Shortcuts' });

    await key(within(dialog).getByRole('button', { name: 'Close keyboard shortcuts' }), { key: 'Escape', code: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(toggle).not.toHaveBeenCalled();

    await key(document.body, { key: 'Escape', code: 'Escape' });
    expect(toggle).toHaveBeenCalledTimes(1);
    window.removeEventListener('toggle-recording', toggle);
  });
});
