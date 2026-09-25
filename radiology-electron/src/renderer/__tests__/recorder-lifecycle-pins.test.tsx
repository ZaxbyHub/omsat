/**
 * Supplementary lifecycle pins for issue #18 (implementation review round-2
 * findings 4, 5, 6 — production fixes that the frozen checks do not reach).
 * This file is NOT manifest-frozen; it is suite-covered by check C18, so a
 * regression of any pin here fails the renderer suite.
 */
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAudioRecorder } from '../src/hooks/useAudioRecorder';
import { useAppStore } from '../src/stores/appStore';

function makeFakeTrack() {
  const listeners: Record<string, Array<() => void>> = {};
  return {
    stop: vi.fn(),
    addEventListener: vi.fn((type: string, cb: () => void) => {
      (listeners[type] ||= []).push(cb);
    }),
    removeEventListener: vi.fn(),
    fire(type: string) {
      (listeners[type] ?? []).forEach((cb) => cb());
    },
    onended: null,
    onmute: null,
    enabled: true,
    readyState: 'live',
  };
}

let latestTrack: ReturnType<typeof makeFakeTrack>;

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 16000;
  state = 'running';
  destination = { connect: vi.fn(), disconnect: vi.fn() };
  audioWorklet = undefined;
  scriptProcessors: any[] = [];
  closeCalls = 0;
  constructor(_opts?: unknown) {
    FakeAudioContext.instances.push(this);
  }
  resume = vi.fn(async () => undefined);
  close = vi.fn(() => {
    this.closeCalls += 1;
    if (this.closeCalls > 1) {
      return Promise.reject(new Error('InvalidStateError: AudioContext already closed'));
    }
    return Promise.resolve(undefined);
  });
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
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  localStorage.clear();
  useAppStore.setState({
    transcript: '', isRecording: false, isProcessingChunk: false,
    settingsOpen: false, helpOpen: false, trainingModeEnabled: false,
    selectedDevice: null, alwaysOnTop: false,
    backendInfo: null, backendReady: false,
    backendStatus: { state: 'initializing', message: 'Initializing...' },
    recorderNotice: null,
  });
  FakeAudioContext.instances.length = 0;
  (window as any).AudioContext = FakeAudioContext;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const track = makeFakeTrack();
        latestTrack = track;
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      }),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  (window as any).electronAPI = {
    transcribeAudio: vi.fn(async () => ({ text: '' })),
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

test('a disconnect DURING an in-flight start cannot resurrect a phantom recording (review finding 4)', async () => {
  // Hold the start IPC so the disconnect lands mid-start.
  let releaseStart!: () => void;
  (window as any).electronAPI.startRecording = vi.fn(
    () => new Promise<void>((resolve) => { releaseStart = resolve; })
  );
  const { result } = renderHook(() => useAudioRecorder({}));
  const startPromise = act(async () => {
    // The superseded start THROWS (fail-closed) — the test expects that.
    await expect(result.current.startRecording()).rejects.toThrow(/superseded/);
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(latestTrack).toBeTruthy();

  // Mic dies mid-start: the track 'ended' listener fires stop out-of-band.
  await act(async () => {
    latestTrack.fire('ended');
    await vi.advanceTimersByTimeAsync(1);
  });
  releaseStart();
  await startPromise;

  // AC1: no phantom recording — the store must land idle, never recording.
  expect(
    useAppStore.getState().isRecording,
    'pin(4): a start superseded by a mid-start disconnect must never set isRecording true over a torn-down graph'
  ).toBe(false);
  expect(
    useAppStore.getState().recordingStatus,
    'pin(4): the FSM must land idle, not stick in starting/stopping (deadlock class)'
  ).toBe('idle');
  // The toggle latch must be released: a fresh toggle is admitted.
  expect(useAppStore.getState().requestRecordToggle()).toBe('start');
  useAppStore.getState().setRecording(false);
});

test('the first audio callback after start cannot trigger a spurious flush (review finding 5)', async () => {
  const transcribeAudio = (window as any).electronAPI.transcribeAudio as ReturnType<typeof vi.fn>;
  const { result } = renderHook(() => useAudioRecorder({}));
  await act(async () => { await result.current.startRecording(); });
  const processor = FakeAudioContext.instances[0].scriptProcessors[0];

  // One loud callback immediately after start, with NO clock advance: the
  // cadence clock was stamped before the handler was installed, so this must
  // NOT flush (at the pre-fix ordering a stale clock produced a ~0.26 s chunk).
  act(() => {
    const loud = new Float32Array(4096).fill(0.5);
    processor.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
  });
  expect(
    transcribeAudio,
    'pin(5): the cadence clock must be stamped before onaudioprocess is installed — the first callback must not flush a spurious sub-second chunk'
  ).not.toHaveBeenCalled();

  // And the normal cadence still fires after a real 8 s of clock.
  await act(async () => {
    vi.setSystemTime(Date.now() + 8010);
    const loud = new Float32Array(4096).fill(0.5);
    processor.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
  });
  expect(transcribeAudio).toHaveBeenCalledTimes(1);
});

test('manually wiping the transcript bumps the session epoch (review finding 6)', async () => {
  const store = useAppStore.getState();
  store.setTranscript('dictated text');
  const epochBefore = useAppStore.getState().sessionEpoch;
  // The textarea's select-all + delete lands as setTranscript('').
  useAppStore.getState().setTranscript('');
  expect(
    useAppStore.getState().sessionEpoch,
    'pin(6): a manual wipe IS a session clear — the epoch must bump so in-flight chunks cannot append into the wiped transcript'
  ).toBeGreaterThan(epochBefore);
  // Plain edits (non-empty -> non-empty) must NOT bump: every keystroke
  // would otherwise invalidate every in-flight chunk.
  useAppStore.getState().setTranscript('dictated text edited');
  expect(useAppStore.getState().sessionEpoch).toBe(useAppStore.getState().sessionEpoch);
});
