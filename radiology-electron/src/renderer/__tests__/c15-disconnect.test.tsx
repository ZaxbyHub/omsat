/**
 * Acceptance check C15 (AC15) — trace 18-renderer-interaction-integrity.
 * Class: DISCRIMINATING (RED at base 1455042).
 *
 * Contract: a microphone track 'ended'/'mute' event (device unplugged /
 * hardware disconnect) must transition the app to idle (store isRecording
 * false) AND surface a visible "microphone disconnected"-style status —
 * not stay in the recording state silently.
 *
 * At base, useAudioRecorder.ts never registers any track listener
 * (no addEventListener('ended'/'mute'), no track.onended assignment), so
 * the registration assertion below fails first; the transition/status
 * assertions pin the rest of the contract for the fix.
 *
 * The full REAL App is mounted with the real recorder hook; the
 * MediaStream/AudioContext seams are stubbed (jsdom has neither) with a
 * track object whose addEventListener calls are recorded so the test can
 * fire the captured 'ended' listener, and whose onended is settable.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, act, screen, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';

let fakeTrack: Record<string, any>;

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

function installMediaDevices(): void {
  fakeTrack = {
    stop: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    onended: null,
    onmute: null,
    enabled: true,
    readyState: 'live',
  };
  const stream = {
    getTracks: () => [fakeTrack],
    getAudioTracks: () => [fakeTrack],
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

describe('C15 (AC15): microphone disconnect transitions to a visible idle state', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    installElectronAPI();
    installMediaDevices();
    installAudioContext();
  });

  it('test_disconnect_transitions_to_idle_visible', async () => {
    render(<App />);

    // Start recording through the real UI + real recorder hook.
    fireEvent.click(screen.getByRole('button', { name: 'Start Recording' }));
    await waitFor(() => {
      // Sanity (GREEN at base): recording actually started with the stubs.
      expect(useAppStore.getState().isRecording).toBe(true);
    });

    // The recorder must be listening for track ended/mute — either via
    // addEventListener('ended'|'mute', ...) or a track.onended assignment.
    const endedCall = (fakeTrack.addEventListener.mock.calls as unknown as Array<[string, (ev: unknown) => void]>).find(
      (call) => call[0] === 'ended' || call[0] === 'mute'
    );
    const onEndedFn = typeof fakeTrack.onended === 'function' ? (fakeTrack.onended as (ev: unknown) => void) : null;
    expect(
      Boolean(endedCall || onEndedFn),
      'C15: the recorder must register a microphone track ended/mute listener (track.addEventListener("ended"/"mute") or track.onended) — base registers none, so an unplugged microphone leaves the UI stuck in the recording state'
    ).toBe(true);

    // Simulate the hardware disconnect: fire whichever listener exists.
    if (endedCall) {
      await act(async () => {
        await endedCall[1]({});
      });
    } else if (onEndedFn) {
      await act(async () => {
        await onEndedFn({});
      });
    }
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(
      useAppStore.getState().isRecording,
      'C15: a microphone track ended/mute event must transition the app to idle (store isRecording false)'
    ).toBe(false);
    expect(
      document.body.textContent || '',
      'C15: a microphone disconnect must surface a visible status mentioning the disconnect (disconnect/unplugged/microphone lost)'
    ).toMatch(/disconnect|unplugged|microphone (was )?(lost|disconnected)/i);
  });
});
