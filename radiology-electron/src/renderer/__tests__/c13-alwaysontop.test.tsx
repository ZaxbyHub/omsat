/**
 * Acceptance check C13 (AC13) — trace 18-renderer-interaction-integrity.
 * Class: DISCRIMINATING (RED at base 1455042) — all three tests.
 *
 * Contract (AC13):
 *   1. window.electronAPI.setAlwaysOnTop(state.alwaysOnTop) is re-applied
 *      on mount when the persisted preference is on (base only calls it
 *      from the ControlBar pin toggle).
 *   2. Fire-and-forget setAlwaysOnTop invocations gain rejection handling —
 *      a rejecting setAlwaysOnTop must not produce an unhandled rejection
 *      (base calls it without awaiting/catching).
 *   3. The LoadingScreen Retry button gains an in-flight guard — clicking
 *      Retry twice rapidly calls restartBackend exactly once (base calls
 *      it once per click).
 *
 * The full REAL App is mounted (real ControlBar, real LoadingScreen); only
 * the browser/electron seams are stubbed.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, act, screen } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';

function installElectronAPI(overrides: Record<string, any> = {}): Record<string, any> {
  const api: Record<string, any> = {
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
    off: vi.fn(),
    setAlwaysOnTop: vi.fn(async () => undefined),
    restartBackend: vi.fn(async () => undefined),
    ...overrides,
  };
  (window as any).electronAPI = api;
  return api;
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
  (navigator as any).mediaDevices = {
    getUserMedia: vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] })),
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

describe('C13 (AC13): always-on-top reapply, rejection handling, and the Retry in-flight guard', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    installMediaDevices();
    installAudioContext();
  });

  it('test_alwaysontop_reapplied_on_mount', async () => {
    // Persisted preference: always-on-top is ON.
    resetStore({ alwaysOnTop: true });
    const api = installElectronAPI();

    render(<App />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    const callsWithTrue = (api.setAlwaysOnTop.mock.calls as unknown as Array<[boolean]>).filter(
      (call) => call[0] === true
    );
    expect(
      callsWithTrue.length >= 1,
      'C13: App must re-apply window.electronAPI.setAlwaysOnTop(true) on mount when the persisted alwaysOnTop preference is on (base only invokes it on a pin toggle, so a restarted window loses the pin)'
    ).toBe(true);
  });

  it('test_setalwaysontop_rejection_is_caught_not_unhandled', async () => {
    // NOTE: the rejecting stub must be a PLAIN function, not a vi.fn —
    // vitest's mock machinery attaches handlers to returned promises,
    // which would make the rejection "handled" and mask the defect.
    installElectronAPI({
      setAlwaysOnTop: () => Promise.reject(new Error('setAlwaysOnTop IPC failed')),
    });

    let unhandled = false;
    const onUnhandledRejection = (): void => {
      unhandled = true;
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      render(<App />);
      // Pin toggle — at base this is a fire-and-forget call whose rejection
      // is unhandled.
      fireEvent.click(screen.getByRole('button', { name: /Pin window on top/i }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }

    expect(
      unhandled,
      'C13: a rejecting window.electronAPI.setAlwaysOnTop call must be awaited/caught by the pin handler (and the mount re-apply) — the base fire-and-forget call leaves an unhandled rejection'
    ).toBe(false);
  });

  it('test_loading_retry_double_click_calls_restart_backend_once', async () => {
    // Error state so the LoadingScreen Retry button is rendered; a
    // never-resolving getBackendInfo keeps the store in that state.
    resetStore({ backendReady: false, backendStatus: { state: 'error', message: 'Backend crashed' } });
    const api = installElectronAPI({
      getBackendInfo: vi.fn(() => new Promise(() => undefined)),
      restartBackend: vi.fn(() => new Promise(() => undefined)), // slow/never-resolving restart
    });

    render(<App />);
    const retry = await screen.findByRole('button', { name: /Retry/i });

    // Two rapid clicks while the first restart is still in flight.
    fireEvent.click(retry);
    fireEvent.click(retry);
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      api.restartBackend.mock.calls.length,
      'C13: the LoadingScreen Retry button must guard against an in-flight restart — two rapid clicks must call restartBackend exactly once (base calls it once per click)'
    ).toBe(1);
  });
});
