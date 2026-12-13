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
import { feedAudio, feedFirstWindow, fullWindowCalls, FIRST_WINDOW_CALLBACKS } from './windowFeed';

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

test('the cadence clock is stamped BEFORE onaudioprocess can fire (review finding 5, discriminating)', async () => {
  // Discriminating shape (review round-3 F3): the start IPC is HELD so a loud
  // callback fires MID-START. Under the round-1 ordering (handler installed,
  // then IPC await, then stamp) the stale clock makes this mid-start callback
  // flush a spurious chunk -> RED. With the fixed ordering (stamp + reset
  // before install) nothing is submitted.
  const transcribeAudio = (window as any).electronAPI.transcribeAudio as ReturnType<typeof vi.fn>;
  let releaseStart!: () => void;
  (window as any).electronAPI.startRecording = vi.fn(
    () => new Promise<void>((resolve) => { releaseStart = resolve; })
  );
  const { result } = renderHook(() => useAudioRecorder({}));
  const startPromise = act(async () => { result.current.startRecording(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  const processor = FakeAudioContext.instances[0].scriptProcessors[0];
  expect(processor?.onaudioprocess, 'pin(5) setup: handler installed while start IPC is held').toBeTruthy();

  act(() => {
    const loud = new Float32Array(4096).fill(0.5);
    processor.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(
    transcribeAudio,
    'pin(5): a mid-start callback must not flush a spurious sub-second chunk — the cadence clock must be stamped before onaudioprocess is installed (round-1 ordering is RED here)'
  ).not.toHaveBeenCalled();

  releaseStart();
  await startPromise;
  // And the real window still commits once its 20 s of audio have arrived
  // (the mid-start callback above counts toward it).
  await act(async () => {
    feedAudio(processor, FIRST_WINDOW_CALLBACKS - 1);
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(fullWindowCalls(transcribeAudio)).toHaveLength(1);
});

test('each recording starts a fresh window schedule (no audio or state from the last one)', async () => {
  // The scheduler is finished by stop; reusing it would swallow every
  // sample of the next recording, and leftover audio would open it.
  const transcribeAudio = (window as any).electronAPI.transcribeAudio as ReturnType<typeof vi.fn>;
  const { result } = renderHook(() => useAudioRecorder({}));
  await act(async () => { await result.current.startRecording(); });
  const first = FakeAudioContext.instances[0].scriptProcessors[0];
  await act(async () => { feedAudio(first, 20); }); // ~5 s, no window yet
  await act(async () => { await result.current.stopRecording(); });
  const afterFirst = transcribeAudio.mock.calls.length;

  await act(async () => { await result.current.startRecording(); });
  const second = FakeAudioContext.instances[1].scriptProcessors[0];
  await act(async () => { feedFirstWindow(second); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  const windows = fullWindowCalls({ mock: { calls: transcribeAudio.mock.calls.slice(afterFirst) } });
  expect(windows, 'the second recording must commit its own first window').toHaveLength(1);
  // Its first window owns from its own start: keep range [0, 19).
  expect(windows[0][1]).toEqual({ keepFromS: 0, keepToS: 19 });
  await act(async () => { await result.current.stopRecording(); });
});

test('discardRecording retires a pending worker result without clearing the note', async () => {
  let releaseWorker!: (value: { text: string }) => void;
  (window as any).electronAPI.transcribeAudio = vi.fn(() => new Promise<{ text: string }>((resolve) => { releaseWorker = resolve; }));
  useAppStore.getState().setTranscript('existing note');
  const { result } = renderHook(() => useAudioRecorder({ onTranscription: (text) => useAppStore.getState().appendTranscript(text) }));
  await act(async () => { await result.current.startRecording(); });
  const processor = FakeAudioContext.instances[0].scriptProcessors[0];
  await act(async () => { feedFirstWindow(processor); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect((window as any).electronAPI.transcribeAudio).toHaveBeenCalled();
  const epochBefore = useAppStore.getState().sessionEpoch;
  act(() => { result.current.discardRecording(); });
  expect(latestTrack.stop).toHaveBeenCalledTimes(1);
  expect(useAppStore.getState().sessionEpoch).toBeGreaterThan(epochBefore);
  expect(useAppStore.getState().transcript).toBe('existing note');
  await act(async () => { releaseWorker({ text: 'late result' }); await Promise.resolve(); });
  expect(useAppStore.getState().transcript).toBe('existing note');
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
  // would otherwise invalidate every in-flight chunk. Capture the post-wipe
  // value FIRST so the assertion compares two distinct reads (review
  // round-3 F4: comparing the live value to itself is a tautology).
  const afterWipe = useAppStore.getState().sessionEpoch;
  useAppStore.getState().setTranscript('dictated text edited');
  expect(useAppStore.getState().sessionEpoch).toBe(afterWipe);
});

test('discard confirmation binds to transcript revision and expires', async () => {
  useAppStore.getState().setTranscript('clinical note');
  const epoch = useAppStore.getState().sessionEpoch;
  const revision = useAppStore.getState().transcriptRevision;
  const token = useAppStore.getState().requestDiscard();
  expect(token).not.toBeNull();
  expect(useAppStore.getState().isDiscardCurrent(token!)).toBe(true);
  useAppStore.getState().setTranscript('clinical note edited');
  expect(useAppStore.getState().transcriptRevision).toBe(revision + 1);
  expect(useAppStore.getState().isDiscardCurrent(token!)).toBe(false);
  expect(useAppStore.getState().confirmNewSession(token!)).toBe(false);
  expect(useAppStore.getState().transcript).toBe('clinical note edited');

  const nextToken = useAppStore.getState().requestDiscard();
  expect(nextToken).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
  expect(useAppStore.getState().isDiscardCurrent(nextToken!)).toBe(false);
  expect(useAppStore.getState().transcript).toBe('clinical note edited');
  expect(useAppStore.getState().sessionEpoch).toBe(epoch);
});


test('setHighpassHz clamps to the 50-500 window and rounds (review PRR-003)', () => {
  const cases: Array<[number, number]> = [
    [30, 50], [600, 500], [100.7, 101], [100, 100], [50, 50], [500, 500],
  ];
  for (const [input, expected] of cases) {
    useAppStore.getState().setHighpassHz(input);
    expect(
      useAppStore.getState().highpassHz,
      `pin(3): setHighpassHz(${input}) must be clamped/rounded to ${expected} (a removed clamp or round is RED here)`
    ).toBe(expected);
  }
});

test('requestRecordToggle writes the FSM status and overwrites a stale cross-write (review PRR-003)', async () => {
  // idle -> starting (latch taken), released by the terminal writer.
  expect(useAppStore.getState().requestRecordToggle()).toBe('start');
  expect(
    useAppStore.getState().recordingStatus,
    'pin(3): admitting a toggle must write recordingStatus=starting (a deleted status write is RED here)'
  ).toBe('starting');
  useAppStore.getState().setRecording(false);

  // Stale cross-write: a non-idle status with isRecording=false must be
  // overwritten, not left stuck.
  useAppStore.setState({ recordingStatus: 'stopping', isRecording: false });
  expect(useAppStore.getState().requestRecordToggle()).toBe('start');
  expect(useAppStore.getState().recordingStatus).toBe('starting');
  useAppStore.getState().setRecording(false);

  // recording -> stopping.
  useAppStore.setState({ isRecording: true, recordingStatus: 'recording' });
  expect(useAppStore.getState().requestRecordToggle()).toBe('stop');
  expect(useAppStore.getState().recordingStatus).toBe('stopping');
  useAppStore.getState().setRecording(false);
});
