/**
 * Acceptance check C7 — trace 18-renderer-interaction-integrity (issue #18, F-058 / A-transcribe-012).
 *
 * Contract (AC7): a chunk the backend rejects with {error: 'BUSY_TRY_LATER'}
 * must not be silently lost — the renderer retries the chunk (bounded) and
 * gives visible feedback.
 *
 * RED signature at base 1455042: flushChunk surfaces the error string but
 * never retries — transcribeAudio is called exactly ONCE for the chunk.
 *
 * Mechanics (documented): renderHook(useAudioRecorder) with fake timers
 * (setTimeout/clearTimeout/setInterval/clearInterval/Date faked — NOT
 * queueMicrotask, so promise chains still drain). The flow is fully real up
 * to the IPC boundary:
 *   1. startRecording against a fake AudioContext graph (ScriptProcessor
 *      node captured via the fake class).
 *   2. vi.setSystemTime(+8010ms) then ONE onaudioprocess delivery of LOUD
 *      samples (rms >= 0.01 passes the VAD gate) — the timed 8 s branch
 *      flushes synchronously, invoking transcribeAudio exactly once.
 *   3. NO further audio is delivered; the clock is advanced 60 s (async
 *      advance flushes microtasks). Only a RETRY of the busy chunk can
 *      produce a second transcribeAudio call — at base the count stays 1.
 */
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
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

let transcribeAudio: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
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
  // First transcription is rejected BUSY; any retry succeeds.
  transcribeAudio = vi.fn(async () => ({ error: 'BUSY_TRY_LATER' }));
  (window as any).electronAPI = {
    transcribeAudio,
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({ ready: true })),
    on: vi.fn(() => () => undefined),
    off: vi.fn(),
  };
});

afterEach(() => {
  vi.useRealTimers();
});

async function drainMicrotasks(ticks = 10) {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

test('BUSY_TRY_LATER chunk is retried, not silently dropped', async () => {
  transcribeAudio.mockImplementationOnce(async () => ({ error: 'BUSY_TRY_LATER' }));
  transcribeAudio.mockImplementation(async () => ({ text: 'recovered' }));

  const onTranscription = vi.fn();
  const { result } = renderHook(() => useAudioRecorder({ onTranscription }));

  await act(async () => {
    await result.current.startRecording();
  });
  const context = FakeAudioContext.instances[0];
  const processor = context.scriptProcessors[0];
  expect(processor?.onaudioprocess, 'C7: setup — ScriptProcessor handler not installed').toBeTruthy();

  // Cross the 8 s chunk boundary and deliver ONE loud callback (rms 0.5).
  vi.setSystemTime(Date.now() + 8010);
  act(() => {
    const loud = new Float32Array(4096).fill(0.5);
    processor.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
  });
  // The timed flush calls transcribeAudio synchronously on this path.
  expect(transcribeAudio).toHaveBeenCalledTimes(1);

  // Drain so the BUSY error result is processed and any feedback state lands.
  await act(async () => { await drainMicrotasks(); });

  // No further audio. Give any bounded retry schedule 60 s of room.
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

  // LOAD-BEARING (RED at base: 1): the busy chunk must be RETRIED.
  expect(
    transcribeAudio.mock.calls.length,
    'C7: a BUSY_TRY_LATER chunk must be retried (bounded) instead of silently dropped — at base transcribeAudio is called exactly once and the chunk is lost (F-058 / A-transcribe-012)'
  ).toBeGreaterThanOrEqual(2);

  // Feedback guard (GREEN at base — the error string already mentions BUSY):
  // the BUSY condition must be observable via the hook surface or the store.
  const surfaces = `${JSON.stringify(result.current ?? {})} ${JSON.stringify(useAppStore.getState())} ${document.body.textContent || ''}`;
  expect(
    /busy/i.test(surfaces),
    'C7: BUSY_TRY_LATER must produce visible feedback (hook error/status or store status)'
  ).toBe(true);
});

test('the BUSY retry is BOUNDED: an always-busy backend terminates with a visible drop notice', async () => {
  // Behavioral pin (implementation review M12): only the retry LOWER bound
  // above is load-bearing otherwise — `attempt < MAX_BUSY_RETRIES` mutated to
  // `attempt < 1e6` (unbounded retry, FSM-freezing stop) kept every test
  // green. Every attempt here is BUSY; after the bound the recorder must stop
  // retrying and surface the terminal drop notice.
  transcribeAudio.mockImplementation(async () => ({ error: 'BUSY_TRY_LATER' }));

  const { result } = renderHook(() => useAudioRecorder({}));
  await act(async () => {
    await result.current.startRecording();
  });
  const processor = FakeAudioContext.instances[0].scriptProcessors[0];

  vi.setSystemTime(Date.now() + 8010);
  act(() => {
    const loud = new Float32Array(4096).fill(0.5);
    processor.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
  });
  await act(async () => { await drainMicrotasks(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

  // LOAD-BOUND (GREEN at base too — 1 call is within any bound; the M12
  // mutation is what fails here): 1 initial submit + at most 3 retries.
  expect(
    transcribeAudio.mock.calls.length,
    'C7: the BUSY retry must be BOUNDED — an unbounded retry loop (mutated bound) freezes stop on allSettled and spams the backend'
  ).toBeLessThanOrEqual(4);

  const surfaces = `${JSON.stringify(useAppStore.getState())} ${document.body.textContent || ''}`;
  expect(
    /stayed busy|dropped/i.test(surfaces),
    'C7: after the retry bound is exhausted the chunk drop must be visibly surfaced (terminal notice)'
  ).toBe(true);
});
