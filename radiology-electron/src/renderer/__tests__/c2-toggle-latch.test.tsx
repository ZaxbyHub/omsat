/**
 * Acceptance check C2 — trace 18-renderer-interaction-integrity (issue #18, F-056/PRR-004).
 *
 * Contract (AC2): toggle re-entry is rejected while a start/stop is in flight.
 *  - Test 1 `test_concurrent_toggle_spawns_one_context`: two rapid Start
 *    clicks (second lands before the first's getUserMedia resolves) must
 *    acquire exactly ONE MediaStream and construct ONE AudioContext.
 *    RED at base: no in-flight latch — both toggles see isRecording=false,
 *    both call startRecording, getUserMedia runs twice, two AudioContexts are
 *    built and the first MediaStream is orphaned.
 *  - Test 2: two rapid Stop clicks must drive exactly ONE IPC stopRecording.
 *    RED at base: stopRecording gates on hook-local isRecording which is
 *    still true for both callers, so both run to completion and
 *    electronAPI.stopRecording fires twice.
 *
 * Harness: REAL App + REAL appStore + REAL useAudioRecorder with a fake
 * AudioContext class whose instances are counted. AudioVisualizer (no rAF in
 * jsdom) and SettingsPanel (device noise) are stubbed.
 */
import React from 'react';
import { test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';

vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));
vi.mock('../src/components/SettingsPanel', () => ({ SettingsPanel: () => null }));

import App from '../src/App';

function makeFakeTrack() {
  return {
    stop: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    onended: null,
    onmute: null,
    enabled: true,
    readyState: 'live',
  };
}

function makeFakeStream(track = makeFakeTrack()) {
  return { getTracks: () => [track], getAudioTracks: () => [track] };
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 16000;
  state = 'running';
  destination = { connect: vi.fn(), disconnect: vi.fn() };
  audioWorklet = undefined;
  scriptProcessors: any[] = [];
  constructor(_opts?: unknown) {
    FakeAudioContext.instances.push(this);
  }
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => undefined);
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  createBiquadFilter = vi.fn(() => ({
    connect: vi.fn(), disconnect: vi.fn(), type: '', frequency: { value: 0 },
  }));
  createAnalyser = vi.fn(() => ({
    connect: vi.fn(), disconnect: vi.fn(), fftSize: 0, frequencyBinCount: 128,
    getByteFrequencyData: (arr: Uint8Array) => { arr.fill(10); },
  }));
  createScriptProcessor = vi.fn(() => {
    const node = {
      connect: vi.fn(), disconnect: vi.fn(),
      onaudioprocess: null as null | ((e: unknown) => void),
    };
    this.scriptProcessors.push(node);
    return node;
  });
}

let getUserMedia: ReturnType<typeof vi.fn>;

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
  FakeAudioContext.instances.length = 0;
  (window as any).AudioContext = FakeAudioContext;
  getUserMedia = vi.fn(async () => makeFakeStream());
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia,
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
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
});

test('test_concurrent_toggle_spawns_one_context', async () => {
  render(<App />);

  const startButton = await screen.findByRole('button', { name: 'Start Recording' });
  await waitFor(() => expect(startButton).not.toBeDisabled());

  // TWO rapid clicks — the second is dispatched BEFORE the first toggle's
  // awaited getUserMedia promise resolves (no await between the clicks).
  await act(async () => {
    fireEvent.click(startButton);
    fireEvent.click(startButton);
    // Let both async start chains fully settle.
    await new Promise((r) => setTimeout(r, 20));
  });

  // LOAD-BEARING (RED at base: 2): exactly one MediaStream may be acquired —
  // the second concurrent toggle must be rejected while the first is starting.
  expect(
    getUserMedia,
    'C2: concurrent Start toggles must acquire exactly ONE MediaStream — at base both toggles pass the isRecording=false check and both call getUserMedia (F-056/PRR-004 double-start)'
  ).toHaveBeenCalledTimes(1);

  // LOAD-BEARING (RED at base: 2): exactly one AudioContext may be built.
  expect(
    FakeAudioContext.instances.length,
    'C2: concurrent Start toggles must construct exactly ONE AudioContext — at base each startRecording call builds its own context and orphans the first stream'
  ).toBe(1);
});

test('concurrent double-stop calls electronAPI.stopRecording exactly once', async () => {
  render(<App />);

  // Clean single start first.
  const startButton = await screen.findByRole('button', { name: 'Start Recording' });
  await waitFor(() => expect(startButton).not.toBeDisabled());
  await act(async () => {
    fireEvent.click(startButton);
    await new Promise((r) => setTimeout(r, 20));
  });
  const stopButton = await screen.findByRole('button', { name: 'Stop Recording' });
  expect(useAppStore.getState().isRecording).toBe(true);

  // Two rapid Stop clicks — both land before the first stop chain resolves.
  const ipcStop = (window as any).electronAPI.stopRecording as ReturnType<typeof vi.fn>;
  await act(async () => {
    fireEvent.click(stopButton);
    fireEvent.click(stopButton);
    await new Promise((r) => setTimeout(r, 20));
  });

  // LOAD-BEARING (RED at base: 2): the second concurrent stop must be a
  // no-op — at base both stopRecording invocations pass the hook-local
  // isRecording gate and both reach the IPC stop call.
  expect(
    ipcStop,
    'C2: concurrent Stop toggles must issue exactly ONE electronAPI.stopRecording IPC call — at base both invocations run to completion (stop TOCTOU, F-056)'
  ).toHaveBeenCalledTimes(1);
});
