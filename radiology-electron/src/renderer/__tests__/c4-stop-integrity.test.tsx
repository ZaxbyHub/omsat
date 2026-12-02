/**
 * Acceptance check C4 — trace 18-renderer-interaction-integrity (issue #18, F-056 stop TOCTOU + PRR-003).
 *
 * Contract (AC4):
 *  (1) stopRecording must close the AudioContext exactly once under racing
 *      stops (null the contextRef BEFORE awaiting close(), or latch the stop).
 *      RED at base: the ref is nulled only AFTER `await close()`, so a second
 *      stop that resumes while the first is awaiting close() still sees a
 *      non-null contextRef and calls close() a second time — on a real
 *      AudioContext the second close() rejects ("already closed"). The fake
 *      context here rejects on the second close exactly like the real spec,
 *      and the racing second stop's rejection is caught by the test (never
 *      unhandled) so the ONLY red fact is close-count === 2.
 *  (2) stopRecording must await ALL in-flight chunk transcription promises,
 *      which requires collecting them (Set/array), not overwriting a single
 *      `transcriptionPromiseRef.current = p;` (PRR-003). Verified as a source
 *      contract scan (behavioral drive of an in-flight chunk is covered by
 *      c9-session-epoch.test.tsx). RED at base: no collection exists.
 *  (3) GUARD (already GREEN at base, kept as a preserving sub-test): stopping
 *      when never started is an idempotent no-op (no IPC stop, no throw).
 */
import { test, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useAudioRecorder } from '../src/hooks/useAudioRecorder';
import { useAppStore } from '../src/stores/appStore';
import { feedFirstWindow, fullWindowCalls } from './windowFeed';

// Source-scan target: the recorder hook, resolved from THIS file's location
// so the check is independent of the vitest working directory (review PRR-016).
const RECORDER_SOURCE = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../src/hooks/useAudioRecorder.ts'),
  'utf-8'
);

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
  closeCalls = 0;
  constructor(_opts?: unknown) {
    FakeAudioContext.instances.push(this);
  }
  resume = vi.fn(async () => undefined);
  close = vi.fn(() => {
    this.closeCalls += 1;
    // Real AudioContext spec: closing an already-closed context rejects.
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
  (window as any).electronAPI = {
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({ ready: true })),
    on: vi.fn(() => () => undefined),
    off: vi.fn(),
  };
});

test('racing stops close the AudioContext exactly once, with no unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const { result } = renderHook(() => useAudioRecorder({}));
  await act(async () => {
    await result.current.startRecording();
  });
  expect(FakeAudioContext.instances.length).toBe(1);
  const context = FakeAudioContext.instances[0];

  const stopErrors: unknown[] = [];
  await act(async () => {
    // Two stopRecording calls race: the second enters while the first is
    // still awaiting inside the stop chain. Both rejections/errors are
    // captured here so nothing is left unhandled.
    const p1 = result.current.stopRecording().catch((e: unknown) => stopErrors.push(e));
    const p2 = result.current.stopRecording().catch((e: unknown) => stopErrors.push(e));
    await p1;
    await p2;
  });

  // LOAD-BEARING (RED at base: 2): close() must run exactly once. At base the
  // second racer still sees a non-null contextRef (nulled only after the
  // first close() resolves) and calls close() on an already-closed context.
  expect(
    context.close,
    'C4: racing stopRecording calls must close the AudioContext exactly ONCE — at base contextRef is nulled only after await close(), so the second racer double-closes (F-056 stop TOCTOU)'
  ).toHaveBeenCalledTimes(1);

  // The double-close rejection (present at base) must never escape as an
  // UNHANDLED rejection — the hook itself must settle both stop calls.
  expect(
    unhandled,
    'C4: a racing second stop must not produce an unhandled rejection from the already-closed AudioContext'
  ).toEqual([]);
  expect(stopErrors, 'C4: expected the base double-close rejection to be captured, not escaped').toEqual([]);
});

test('stop awaits ALL in-flight chunk transcriptions (promise collection, PRR-003)', () => {
  // Source-contract scan, documented honestly:
  //  - `collectionAdd`:    the flush path adds each transcription promise to a
  //                       COLLECTION (Set.add(p) / array.push(p) on a
  //                       transcriptionPromise-named ref/var).
  //  - `collectionType`:  a Set<Promise<...>> / Array<Promise<...>> (or
  //                       Promise[][]) type declaration.
  //  - `collectionInit`:  a transcriptionPromise-named ref initialized to a
  //                       new Set / empty array.
  // Base has NONE of these — it only overwrites a single
  // `transcriptionPromiseRef.current = p;` (3 sites), so stop can await at
  // most the LATEST chunk; an earlier in-flight chunk is silently dropped
  // from the await (PRR-003).
  const collectionAdd = /transcriptionPromis\w*(?:\.current)?\.(?:add|push)\s*\(/.test(RECORDER_SOURCE);
  const collectionType = /(?:Set|Array)\s*<\s*Promise\s*</.test(RECORDER_SOURCE);
  const collectionInit = /transcriptionPromis\w*\.current\s*=\s*(?:new\s+Set|\[\s*\])/.test(RECORDER_SOURCE);

  expect(
    collectionAdd || collectionType || collectionInit,
    'C4: useAudioRecorder must collect EVERY in-flight transcription promise in a collection (Set/array) so stopRecording can await ALL of them — at base only a single transcriptionPromiseRef.current = p overwrite exists and stop awaits just the latest chunk (PRR-003)'
  ).toBe(true);

  // The collection is useless unless stop awaits it. The behavioral test
  // below cannot isolate this await (the commit queue also gates stop), so
  // pin it here: inside stopRecording, after the final window is queued and
  // the refusal latch is set, the whole collection is awaited.
  const stopBody = RECORDER_SOURCE.slice(
    RECORDER_SOURCE.indexOf('const stopRecording = useCallback('),
    RECORDER_SOURCE.indexOf('stopRecordingRef.current = stopRecording')
  );
  const finalAt = stopBody.indexOf('await flushFinal()');
  const latchAt = stopBody.indexOf('stopRequestedRef.current = true');
  const awaitAllAt = stopBody.search(/await Promise\.allSettled\(\[\.\.\.transcriptionPromisesRef\.current\]\)/);
  expect(finalAt, 'C4: stopRecording must await the final window').toBeGreaterThan(-1);
  expect(latchAt, 'C4: stopRecording must set the refusal latch after the final window').toBeGreaterThan(finalAt);
  expect(awaitAllAt, 'C4: stopRecording must await every tracked transcription after the latch').toBeGreaterThan(latchAt);
});

test('stopRecording does not resolve while an in-flight chunk transcription is pending (behavioral, PRR-003)', async () => {
  // Behavioral pin (implementation review M10/M10b, round 2 F1): stop must
  // not settle while a committed window's transcription is in flight.
  // Windowed decoding queues every committed window behind the previous one
  // and stop's final window joins that queue, so stop is now gated twice: by
  // the queue (await flushFinal) and by the await-all over
  // transcriptionPromisesRef. Deleting the await-all alone (the old M10
  // mutation) therefore no longer turns this red; deleting both does. The
  // await-all stays as defence in depth for any tracked promise outside the
  // queue.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const resolvers: Array<(value: { text: string }) => void> = [];
  let released = false;
  const transcribeAudio = vi.fn(() =>
    released
      ? Promise.resolve({ text: '' })
      : new Promise<{ text: string }>((resolve) => {
          resolvers.push(resolve);
        })
  );
  (window as any).electronAPI.transcribeAudio = transcribeAudio;
  const onTranscription = vi.fn();
  const { result } = renderHook(() => useAudioRecorder({ onTranscription }));

  await act(async () => {
    await result.current.startRecording();
  });
  const processor = FakeAudioContext.instances[0].scriptProcessors[0];

  // One full loud window: the window commits and its transcription is held.
  await act(async () => {
    feedFirstWindow(processor);
  });
  expect(fullWindowCalls(transcribeAudio), 'C4 setup: the full window must have been submitted').toHaveLength(1);

  const stopSettled = { value: false };
  const ipcStop = (window as any).electronAPI.stopRecording as ReturnType<typeof vi.fn>;
  await act(async () => {
    const stop = result.current.stopRecording().then(() => {
      stopSettled.value = true;
    });
    // Real beat on the faked clock: with the await-all in place, stop cannot
    // settle (it sits behind the held chunk promise), so advancing the clock
    // 60 s resolves the race as 'pending'. Under the M10 mutation stop
    // settles on its own microtasks and the race yields 'settled' — RED.
    const raced = await Promise.race([
      stop.then(() => 'settled' as const),
      vi.advanceTimersByTimeAsync(60_000).then(() => 'pending' as const),
    ]);
    expect(
      raced,
      'C4: stopRecording must NOT resolve while an in-flight chunk transcription is pending — an early-settling stop lets a late chunk append after stop (PRR-003; the M10 mutation must fail here)'
    ).toBe('pending');
    expect(
      ipcStop,
      'C4: stop must not have reached the stop IPC while a chunk is still in flight (the await-all gates the whole stop chain)'
    ).not.toHaveBeenCalled();
    // From here the stop-time final window and any draft answer as soon as
    // they are sent; the held chunks answer below.
    released = true;
    resolvers.forEach((resolve) => resolve({ text: 'late chunk' }));
    await stop;
  });

  expect(stopSettled.value, 'C4: stop settles once every in-flight chunk resolves').toBe(true);
  expect(
    onTranscription,
    'C4: the awaited chunk text must have been applied before stop settled'
  ).toHaveBeenCalledWith('late chunk');
  vi.useRealTimers();
});

test('stop when never started is an idempotent no-op (guard)', async () => {
  const ipcStop = (window as any).electronAPI.stopRecording as ReturnType<typeof vi.fn>;
  const { result } = renderHook(() => useAudioRecorder({}));

  let threw: unknown = null;
  await act(async () => {
    try {
      await result.current.stopRecording();
    } catch (e) {
      threw = e;
    }
  });

  // GUARD (GREEN at base — pins the idempotency half of the contract).
  expect(threw, 'C4: stopRecording when idle must resolve, not throw').toBeNull();
  expect(ipcStop, 'C4: stopRecording when idle must not fire the IPC stop').not.toHaveBeenCalled();
  expect((window as any).AudioContext ? FakeAudioContext.instances.length : 0).toBe(0);
});
