/**
 * Acceptance check C10 (AC10) — trace 18-renderer-interaction-integrity.
 * Class: DISCRIMINATING (RED at base 1455042).
 *
 * Contract: a single Escape keyDown must NOT wipe the transcript — it must
 * route through the same arm-confirm ("Confirm clear?") flow as the New
 * Session button — and an Escape keyDown with repeat:true must be ignored
 * entirely (`!e.repeat` guard).
 *
 * At base, useKeyboardShortcuts.ts:32-39 calls setTranscript('') on the
 * FIRST Escape press and never checks e.repeat, so both tests below fail
 * by assertion (transcript is wiped).
 *
 * The full REAL App is mounted (real useKeyboardShortcuts, real
 * useAudioRecorder, real TranscriptionPanel); only the browser/electron
 * seams are stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, act, screen } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';

// ---- Stubs (browser/electron seams only; no production module is mocked) ----

function installElectronAPI(): void {
  (window as any).electronAPI = {
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({
      runtime: 'R',
      device: 'CPU',
      model: 'M',
      ready: true,
      status: 'ready',
      message: 'Ready',
    })),
    on: vi.fn((_channel: string, _cb: unknown) => () => undefined),
    setAlwaysOnTop: vi.fn(async () => undefined),
    restartBackend: vi.fn(async () => undefined),
  };
}

function installMediaDevices(): void {
  const track = {
    stop: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    onended: null,
    onmute: null,
    enabled: true,
    readyState: 'live',
  };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  };
  (navigator as any).mediaDevices = {
    getUserMedia: vi.fn(async () => stream),
    enumerateDevices: vi.fn(async () => [{ deviceId: 'real-1', label: 'Mic', kind: 'audioinput' }]),
    addEventListener: () => () => undefined,
    removeEventListener: () => undefined,
  };
}

function installAudioContext(): void {
  const chainNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  class MockAudioContext {
    sampleRate = 16000;
    state = 'running';
    destination = {};
    audioWorklet = undefined;
    resume = vi.fn(async () => undefined);
    close = vi.fn(async () => undefined);
    createMediaStreamSource = vi.fn(() => chainNode());
    createBiquadFilter = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), type: '', frequency: { value: 0 } }));
    createAnalyser = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      fftSize: 0,
      frequencyBinCount: 128,
      getByteFrequencyData: vi.fn(),
    }));
    createScriptProcessor = vi.fn(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      onaudioprocess: null,
      inputBuffer: { getChannelData: () => new Float32Array(4096) },
    }));
  }
  (window as any).AudioContext = MockAudioContext;
  (window as any).webkitAudioContext = MockAudioContext;
}

function resetStore(overrides: Record<string, unknown> = {}): void {
  useAppStore.setState({
    transcript: '',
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
    ...overrides,
  });
}

describe('C10 (AC10): Escape guard — single and repeated Escape must not wipe the transcript', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    installElectronAPI();
    installMediaDevices();
    installAudioContext();
  });

  it('test_single_escape_is_inert_and_preserves_transcript', async () => {
    useAppStore.setState({ transcript: 'clinical note text' });
    render(<App />);
    // Sanity (GREEN at base): the seeded transcript is live before the keypress.
    expect(useAppStore.getState().transcript).toBe('clinical note text');

    await act(async () => {
      fireEvent.keyDown(window, { code: 'Escape', key: 'Escape' });
    });

    expect(
      useAppStore.getState().transcript,
      'C10: a single Escape press must NOT clear the transcript (base wipes the transcript on the first keystroke)'
    ).toBe('clinical note text');
  });

  it('idle Escape never opens a discard prompt', async () => {
    useAppStore.setState({ transcript: 'clinical note text' });
    render(<App />);
    await act(async () => {
      fireEvent.keyDown(window, { code: 'Escape', key: 'Escape' });
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useAppStore.getState().transcript).toBe('clinical note text');

    fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
    const dialog = screen.getByRole('dialog', { name: 'Start a new session?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByRole('button', { name: 'Keep' })).toHaveFocus();
  });

  it('test_repeat_escape_is_ignored_entirely', async () => {
    useAppStore.setState({ transcript: 'clinical note text' });
    render(<App />);

    await act(async () => {
      fireEvent.keyDown(window, { code: 'Escape', key: 'Escape', repeat: true });
    });

    expect(
      useAppStore.getState().transcript,
      'C10: an Escape keyDown with repeat:true must be ignored entirely (!e.repeat guard) — base treats a held-key auto-repeat press as a fresh Escape and wipes the transcript'
    ).toBe('clinical note text');
    // Guard sub-assertion (GREEN at base): a repeat press must not even arm
    // the clear confirmation.
    expect(
      screen.queryByRole('dialog'),
      'C10: a repeat Escape must not arm the clear confirmation either'
    ).toBeNull();
  });
});
