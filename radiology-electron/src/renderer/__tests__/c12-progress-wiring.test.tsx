/**
 * Acceptance check C12 (AC12) — trace 18-renderer-interaction-integrity.
 * Class: DISCRIMINATING (RED at base 1455042).
 *
 * Contract: App must subscribe to the `backend-progress` IPC channel
 * ({percent, message}) and drive the LoadingScreen percentage with it.
 *
 * At base, App.tsx only registers a `backend-status` listener (line 79);
 * `backend-progress` is never subscribed and no percentage is rendered
 * anywhere, so both tests below fail by assertion.
 *
 * Accepted display surface (documented contract): text containing the
 * percent (e.g. "42") OR role="progressbar" with aria-valuenow="42".
 *
 * The full REAL App is mounted; only the browser/electron seams are
 * stubbed. The `on` stub records listeners per channel so the test can
 * emit events exactly as the preload bridge would.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act, screen } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';

type IpcListener = (event: unknown, payload: any) => void;

interface InstalledApi {
  api: Record<string, any>;
  listeners: Record<string, IpcListener>;
}

function installElectronAPI(overrides: Record<string, any> = {}): InstalledApi {
  const listeners: Record<string, IpcListener> = {};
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
    on: vi.fn((channel: string, cb: IpcListener) => {
      listeners[channel] = cb;
      return () => {
        delete listeners[channel];
      };
    }),
    off: vi.fn(),
    setAlwaysOnTop: vi.fn(async () => undefined),
    restartBackend: vi.fn(async () => undefined),
    ...overrides,
  };
  (window as any).electronAPI = api;
  return { api, listeners };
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

describe('C12 (AC12): App subscribes backend-progress and drives the LoadingScreen percentage', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    installMediaDevices();
    installAudioContext();
  });

  it('test_backend_progress_listener_registered_on_mount', () => {
    const { api } = installElectronAPI();
    render(<App />);

    const registered = (api.on.mock.calls as unknown as Array<[string, IpcListener]>).some(
      (call) => call[0] === 'backend-progress'
    );
    expect(
      registered,
      'C12: App must register a backend-progress IPC listener on mount (base registers only backend-status)'
    ).toBe(true);
  });

  it('test_backend_progress_percent_surfaces_in_loading_screen', async () => {
    // Keep the LoadingScreen mounted: backendReady stays false because
    // getBackendInfo never resolves (status initializing).
    resetStore({ backendReady: false, backendStatus: { state: 'initializing', message: 'Initializing...' } });
    const { listeners } = installElectronAPI({
      getBackendInfo: vi.fn(() => new Promise(() => undefined)),
    });

    render(<App />);

    // Sanity (GREEN at base): the LoadingScreen is the mounted surface.
    expect(screen.getByText(/Starting OMSAT-C/)).toBeTruthy();

    const progressListener = listeners['backend-progress'];
    if (progressListener) {
      await act(async () => {
        progressListener({}, { percent: 42, message: 'Loading model' });
      });
    }

    const bar = document.querySelector('[role="progressbar"]');
    const viaBar = bar !== null && bar.getAttribute('aria-valuenow') === '42';
    const viaText = /42/.test(document.body.textContent || '');
    expect(
      viaBar || viaText,
      'C12: a backend-progress event {percent: 42, message: "Loading model"} must surface the percentage in the LoadingScreen (text "42" or role=progressbar aria-valuenow=42) — base renders no percent anywhere'
    ).toBe(true);
  });
});
