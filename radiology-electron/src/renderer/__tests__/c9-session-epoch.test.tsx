/**
 * Acceptance check C9 — trace 18-renderer-interaction-integrity (issue #18, F-061).
 *
 * Contract (AC9): a session epoch guard — clearing the transcript bumps the
 * epoch and a transcription that was IN FLIGHT when the clear happened is
 * dropped (its text must not append into the fresh transcript).
 *
 * RED signature at base 1455042: appendTranscript concatenates
 * unconditionally — a chunk whose transcribeAudio IPC resolves after the
 * 'New Session' clear appends ' LATE TEXT' into the emptied transcript.
 *
 * Mechanics: REAL App + REAL store + REAL hook under fake timers
 * (setTimeout/setInterval/Date faked; microtasks untouched). Start a real
 * recording against the fake audio graph, deliver one full 20 s window of LOUD
 * audio so the window commits against a DEFERRED transcribeAudio promise
 * (drafts, open-ended keep range, resolve at once and are not under test), clear via 'New Session' (two clicks: arm + confirm), then resolve
 * the deferred with {text: 'LATE TEXT'} and settle.
 */
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import { feedFirstWindow, fullWindowCalls } from './windowFeed';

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

let resolveTranscription: ((value: { text: string }) => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  localStorage.clear();
  useAppStore.setState({
    transcript: 'PRIOR DICTATION',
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
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const track = makeFakeTrack();
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      }),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  // The chunk transcription stays pending until the test resolves it.
  resolveTranscription = null;
  (window as any).electronAPI = {
    transcribeAudio: vi.fn((_wav: Uint8Array, keep?: { keepToS: number | null }) =>
      keep?.keepToS === null
        ? Promise.resolve({ text: '' })
        : new Promise<{ text: string }>((resolve) => {
            resolveTranscription = resolve;
          })
    ),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({
      runtime: 'R', device: 'CPU', model: 'M', ready: true, status: 'ready', message: 'Ready',
    })),
    on: vi.fn(() => () => undefined),
    off: vi.fn(),
  };
});

afterEach(() => {
  vi.useRealTimers();
});

async function drainMicrotasks(ticks = 12) {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

test('test_late_result_after_clear_is_dropped', async () => {
  render(<App />);

  // Backend-ready flow enables the record button (microtask-only waits).
  await act(async () => { await drainMicrotasks(); });
  const startButton = screen.getByRole('button', { name: 'Start Recording' });
  expect(startButton, 'C9: setup — record button must be enabled once the backend is ready').not.toBeDisabled();

  await act(async () => {
    fireEvent.click(startButton);
    await drainMicrotasks();
  });
  expect(screen.queryByRole('button', { name: 'Stop Recording' }), 'C9: setup — recording must be running').not.toBeNull();

  const context = FakeAudioContext.instances[0];
  const processor = context?.scriptProcessors?.[0];
  expect(processor?.onaudioprocess, 'C9: setup — ScriptProcessor handler not installed').toBeTruthy();

  // One full loud window -> the window commits and its transcribeAudio
  // promise stays pending (deferred).
  act(() => {
    feedFirstWindow(processor);
  });
  await act(async () => { await drainMicrotasks(); });
  const transcribeAudio = (window as any).electronAPI.transcribeAudio as ReturnType<typeof vi.fn>;
  expect(fullWindowCalls(transcribeAudio), 'C9: setup — the loud window must have been sent').toHaveLength(1);

  // While the chunk is in flight, clear the session via the armed
  // 'New Session' button (arm click + confirm click within the 3 s window).
  fireEvent.click(screen.getByRole('button', { name: 'New Session' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clear?' }));
  expect(useAppStore.getState().transcript, 'C9: setup — transcript must be cleared before the late result lands').toBe('');

  // The late backend result arrives AFTER the clear.
  await act(async () => {
    resolveTranscription!({ text: 'LATE TEXT' });
    await drainMicrotasks();
  });

  // LOAD-BEARING (RED at base: transcript === ' LATE TEXT'): text from the
  // pre-clear session epoch must be dropped, not appended into the fresh
  // transcript.
  expect(
    useAppStore.getState().transcript,
    'C9: a transcription that resolves after the New Session clear must be dropped — at base appendTranscript concatenates unconditionally and the stale chunk appends " LATE TEXT" into the fresh transcript (F-061)'
  ).toBe('');

  // Optional mechanism probe (guard only, not load-bearing): if the fix adds
  // a session epoch store field it must be a counter (number).
  expect(['number', 'undefined']).toContain(
    typeof (useAppStore.getState() as any).sessionEpoch
  );
});
