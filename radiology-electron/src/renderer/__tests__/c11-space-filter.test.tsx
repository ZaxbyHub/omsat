/**
 * Acceptance check C11 (AC11) — trace 18-renderer-interaction-integrity.
 * Class: DISCRIMINATING (RED at base 1455042) for the focused-button test.
 *
 * Contract: the Space recording-toggle branch must return early when the
 * keydown event's target is (or is inside) a button — pressing Space while
 * a button is focused must activate THAT button, not start recording.
 * Space on a non-interactive target (a plain div/heading) must still
 * toggle recording.
 *
 * At base, useKeyboardShortcuts.ts:26-29 ignores the event target for the
 * Space branch, so a Space keyDown on the focused New Session button
 * bubbles to window and starts recording (store isRecording becomes true).
 *
 * The full REAL App is mounted (real recorder hook, real shortcuts hook);
 * only the browser/electron seams are stubbed (fake MediaStream + mocked
 * AudioContext, because jsdom has neither).
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, act, screen, waitFor } from '@testing-library/react';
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
    off: vi.fn(),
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

describe('C11 (AC11): Space branch ignores keydown events whose target is a button', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    installElectronAPI();
    installMediaDevices();
    installAudioContext();
  });

  it('test_space_on_focused_button_does_not_toggle', async () => {
    // Non-empty transcript so the New Session button is enabled/focusable.
    useAppStore.setState({ transcript: 'clinical note text' });
    render(<App />);

    const newSession = screen.getByRole('button', { name: /New Session/i });
    newSession.focus();

    // Space on the focused button, as the global window handler sees it:
    // the event target is the <button> and the event bubbles to window.
    await act(async () => {
      fireEvent.keyDown(newSession, { code: 'Space', key: ' ' });
    });
    // Let the (base: unwanted) async start-recording chain settle so the
    // assertion observes the final store state either way.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(
      useAppStore.getState().isRecording,
      'C11: Space pressed while a button is focused must NOT toggle recording — the Space branch must return early when the event target is/contains a button (base dispatches toggle-recording and the store flips to recording)'
    ).toBe(false);
  });

  it('guard: Space with a plain non-interactive target still toggles recording', async () => {
    render(<App />);

    // The ControlBar heading is a plain <h1> — a legitimate Space-toggle target.
    fireEvent.keyDown(screen.getByText('OMSAT-C'), { code: 'Space', key: ' ' });

    await waitFor(() => {
      expect(
        useAppStore.getState().isRecording,
        'C11 guard: Space on a non-interactive target must keep toggling recording (the button filter must not over-block)'
      ).toBe(true);
    });
  });
});
