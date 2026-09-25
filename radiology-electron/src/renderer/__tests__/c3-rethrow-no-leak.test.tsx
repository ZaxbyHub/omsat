/**
 * Acceptance check C3 — trace 18-renderer-interaction-integrity (issue #18, F-055/PRR-022).
 *
 * Contract (AC3): startRecording RETHROWS after setError on failure so App's
 * catch can run (recordError banner, store stays idle); and any MediaStream
 * acquired BEFORE a post-acquisition failure is stopped (no leaked mic).
 *
 * RED signatures at base 1455042:
 *  - Test 1: startRecording's catch swallows the getUserMedia rejection —
 *    `caught` stays null (the promise resolves normally).
 *  - Test 2: getUserMedia succeeds but electronAPI.startRecording (IPC)
 *    rejects — the hook catches internally and NEVER stops the acquired
 *    tracks (fakeTrack.stop is never called) — the mic stays live.
 *
 * Harness: renderHook(useAudioRecorder) at hook level (no App needed).
 */
import { test, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAudioRecorder } from '../src/hooks/useAudioRecorder';
import { useAppStore } from '../src/stores/appStore';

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

beforeEach(() => {
  localStorage.clear();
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
  FakeAudioContext.instances.length = 0;
  (window as any).AudioContext = FakeAudioContext;
  (window as any).electronAPI = {
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({ ready: true })),
    on: vi.fn(() => () => undefined),
    off: vi.fn(),
  };
});

test('startRecording rethrows after setError when the mic open fails', async () => {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        throw new Error('Permission denied');
      }),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });

  const { result } = renderHook(() => useAudioRecorder({}));

  let caught: unknown = null;
  await act(async () => {
    try {
      await result.current.startRecording();
    } catch (e) {
      caught = e;
    }
  });

  // LOAD-BEARING (RED at base: caught === null): the failure must propagate
  // to the caller (App's handleRecordToggle catch) — at base the hook's
  // internal catch swallows it, so App believes the start succeeded.
  expect(
    caught,
    'C3: startRecording must rethrow after setError when getUserMedia rejects — at base the rejection is swallowed (caught === null) and App runs setRecording(true) anyway (F-055)'
  ).not.toBeNull();

  // Error surface guard: setError must also have run (rethrow must not
  // replace the user-visible error, only accompany it).
  expect(
    result.current.error,
    'C3: startRecording must setError before rethrowing so the failure is user-visible'
  ).not.toBeNull();
});

test('post-acquisition failure stops acquired tracks (no mic leak)', async () => {
  const fakeTrack = makeFakeTrack();
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia: vi.fn(async () => ({
        getTracks: () => [fakeTrack],
        getAudioTracks: () => [fakeTrack],
      })),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  // The IPC start fails AFTER the stream and AudioContext were acquired.
  (window as any).electronAPI.startRecording = vi.fn(async () => {
    throw new Error('IPC start failed');
  });

  const { result } = renderHook(() => useAudioRecorder({}));

  await act(async () => {
    try {
      await result.current.startRecording();
    } catch {
      /* the fix may rethrow here too — the load-bearing check is below */
    }
  });

  // LOAD-BEARING (RED at base: stop never called): every track of the
  // acquired stream must be stopped once the start fails downstream — at
  // base the stream sits in streamRef with live tracks (mic leak, PRR-022).
  expect(
    fakeTrack.stop,
    'C3: a post-acquisition failure (electronAPI.startRecording rejects) must stop the already-acquired stream tracks — at base the tracks are never stopped and the microphone stays live (PRR-022)'
  ).toHaveBeenCalled();
});
