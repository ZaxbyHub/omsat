/**
 * Acceptance check C1 — trace 18-renderer-interaction-integrity (issue #18, F-055).
 *
 * Contract (AC1): the recording lifecycle is a store-owned FSM; no code path
 * may leave the store claiming "recording" when no MediaStream was acquired.
 * A failed mic open (getUserMedia rejection) must leave the store idle.
 *
 * RED signature at base 1455042: useAudioRecorder.startRecording swallows the
 * getUserMedia failure (catch -> setError -> setIsRecording(false), no
 * rethrow), so App.handleRecordToggle's `await startRecording(...)` resolves
 * normally and App then runs setRecording(true) on the STORE unconditionally
 * -> `useAppStore.getState().isRecording === true` with zero live streams
 * (phantom recording). The load-bearing assertion below is
 * `isRecording === false`, which is RED (true) at base.
 *
 * The `recordingStatus` probe is written per the FSM contract shape
 * (idle|starting|recording|stopping) so a correct fix passes it while base
 * (field absent -> undefined -> 'idle') also passes — it is a guard, not the
 * discriminator.
 *
 * Harness: REAL App + REAL appStore + REAL useAudioRecorder. Only
 * AudioVisualizer (requestAnimationFrame is absent in jsdom) and
 * SettingsPanel (device enumeration noise) are stubbed out — neither is under
 * test here.
 */
import React from 'react';
import { test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';

vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));
vi.mock('../src/components/SettingsPanel', () => ({ SettingsPanel: () => null }));

import App from '../src/App';

function resetStore() {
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
    backendReady: false,
    backendStatus: { state: 'initializing', message: 'Initializing...' },
  });
}

beforeEach(() => {
  localStorage.clear();
  resetStore();
  (window as any).electronAPI = {
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({
      runtime: 'R', device: 'CPU', model: 'M', ready: true, status: 'ready', message: 'Ready',
    })),
    on: vi.fn(() => () => undefined),
    off: vi.fn(),
  };
  // Microphone open fails — the mic the FSM must not paper over.
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        throw new Error('No microphone available');
      }),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
});

test('test_failed_mic_open_leaves_store_idle', async () => {
  render(<App />);

  const startButton = await screen.findByRole('button', { name: 'Start Recording' });
  await waitFor(() => expect(startButton).not.toBeDisabled());

  // Click Start with getUserMedia rejecting, then let the async toggle chain settle.
  await act(async () => {
    fireEvent.click(startButton);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

  const state = useAppStore.getState();

  // LOAD-BEARING (RED at base): the store must NOT claim recording when the
  // mic open failed — at base App sets store isRecording=true after the
  // swallowed failure (phantom recording with no stream).
  expect(
    state.isRecording,
    'C1: failed mic open must leave the store idle — at base useAppStore.isRecording is true because startRecording swallows the getUserMedia rejection and App unconditionally runs setRecording(true) (F-055 phantom recording)'
  ).toBe(false);

  // FSM guard (passes at base with field absent; pins idle|starting for the fix).
  expect(['idle', 'starting', undefined]).toContain(
    (state as any).recordingStatus ?? 'idle'
  );

  // Sanity: the recorder hook must also not claim recording.
  expect(screen.queryByRole('button', { name: 'Stop Recording' })).toBeNull();
});
