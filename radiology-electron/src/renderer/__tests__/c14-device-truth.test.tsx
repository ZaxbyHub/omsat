/**
 * Acceptance check C14 (AC14) — trace 18-renderer-interaction-integrity.
 * Class: DISCRIMINATING (RED at base 1455042) — both tests.
 *
 * Contract (AC14): device truth in the settings UI.
 *   1. A persisted selectedDevice id that is no longer in the enumerated
 *      device list must be reconciled (the select shows a listed device)
 *      or surfaced with an explicit visible notice — base keeps the stale
 *      id in the store and the <select> silently falls back to ''.
 *   2. A device-enumeration failure must render visibly inside the
 *      SettingsPanel — base swallows the error inside useAudioDevices
 *      (setError is never rendered).
 *
 * The full REAL App is mounted (real ControlBar gear toggle, real
 * SettingsPanel, real useAudioDevices); only the browser/electron seams
 * are stubbed.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, act, screen } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';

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
    off: vi.fn(),
    setAlwaysOnTop: vi.fn(async () => undefined),
    restartBackend: vi.fn(async () => undefined),
  };
}

function installMediaDevices(overrides: Record<string, any> = {}): Record<string, any> {
  const track = {
    stop: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    onended: null,
    onmute: null,
    enabled: true,
    readyState: 'live',
  };
  const media: Record<string, any> = {
    getUserMedia: vi.fn(async () => ({ getTracks: () => [track], getAudioTracks: () => [track] })),
    enumerateDevices: vi.fn(async () => [{ deviceId: 'real-1', label: 'Mic', kind: 'audioinput' }]),
    addEventListener: () => () => undefined,
    removeEventListener: () => undefined,
    ...overrides,
  };
  (navigator as any).mediaDevices = media;
  return media;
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

describe('C14 (AC14): device truth — stale selectedDevice reconciliation and enumeration errors rendered', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    installElectronAPI();
    installMediaDevices();
    installAudioContext();
  });

  it('test_stale_selected_device_is_reconciled_or_surfaced', async () => {
    // A persisted device id that does NOT exist in the enumerated list.
    resetStore({ selectedDevice: 'ghost-id' });
    installMediaDevices({
      enumerateDevices: vi.fn(async () => [{ deviceId: 'real-1', label: 'Mic', kind: 'audioinput' }]),
    });

    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));

    const dialog = await screen.findByRole('dialog');
    // The enumerated device option is rendered (enumeration succeeded).
    await screen.findByText('Mic');

    const select = screen.getByLabelText('Audio device') as HTMLSelectElement;
    const reconciledToRealDevice = select.value === 'real-1';
    const visibleNotice = /unavailable|reconnect|no longer available/i.test(dialog.textContent || '');
    expect(
      reconciledToRealDevice || visibleNotice,
      `C14: a stale persisted selectedDevice ('ghost-id') must be reconciled to a device that exists in the enumerated list (select.value='real-1') or surfaced with a visible unavailable/reconnect notice — base keeps the stale id with select.value='${select.value}' and no notice`
    ).toBe(true);
  });

  it('test_device_enumeration_error_renders_in_settings', async () => {
    installMediaDevices({
      enumerateDevices: vi.fn(async () => {
        throw new Error('NotFoundError');
      }),
    });

    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    await screen.findByRole('dialog');

    // Let the enumeration rejection propagate through the async effect.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(
      screen.queryByText(/Unable to access audio devices|could not|failed/i),
      'C14: a device-enumeration failure must render a visible error inside the SettingsPanel (useAudioDevices catches it with setError, but SettingsPanel never renders the error at base)'
    ).not.toBeNull();
  });
});
