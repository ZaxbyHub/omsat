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
 *   2. 20 s of LOUD samples (rms >= 0.01 passes the VAD gate) are delivered
 *      through onaudioprocess: the window schedule is counted in samples, so
 *      this commits exactly one full window (keep range [0, 19)).
 *   3. NO further audio is delivered; the clock is advanced 60 s (async
 *      advance flushes microtasks). Only a RETRY of the busy window can
 *      produce a second full-window transcribeAudio call.
 * Drafts (open-ended keep range) are answered separately by the mock and
 * excluded from the counts: they are display-only and never retried.
 */
import { test, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAudioRecorder } from '../src/hooks/useAudioRecorder';
import { useEffect, type ReactNode } from 'react';
import { useAppStore } from '../src/stores/appStore';
import { ToastProvider, useToast } from '../src/ui/Toast';
import { noticeTone } from '../src/lib/noticeTone';
import { feedFirstWindow, fullWindowCalls } from './windowFeed';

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
// Responses for committed full windows; drafts always get an empty text.
let commitResponse: Mock<() => Promise<{ text?: string; error?: string }>>;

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
  commitResponse = vi.fn(async () => ({ error: 'BUSY_TRY_LATER' }));
  transcribeAudio = vi.fn(async (_wav: Uint8Array, keep?: { keepToS: number | null }) =>
    keep?.keepToS === null ? { text: '' } : commitResponse()
  );
  (window as any).electronAPI = {
    transcribeAudio,
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({ ready: true })),
    on: vi.fn(() => () => undefined),
  };
});

afterEach(() => {
  vi.useRealTimers();
});

async function drainMicrotasks(ticks = 10) {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

test('BUSY_TRY_LATER chunk is retried, not silently dropped', async () => {
  commitResponse.mockImplementationOnce(async () => ({ error: 'BUSY_TRY_LATER' }));
  commitResponse.mockImplementation(async () => ({ text: 'recovered' }));

  const onTranscription = vi.fn();
  const { result } = renderHook(() => useAudioRecorder({ onTranscription }));

  await act(async () => {
    await result.current.startRecording();
  });
  const context = FakeAudioContext.instances[0];
  const processor = context.scriptProcessors[0];
  expect(processor?.onaudioprocess, 'C7: setup — ScriptProcessor handler not installed').toBeTruthy();

  // Deliver one full window of loud audio (rms 0.5).
  act(() => {
    feedFirstWindow(processor);
  });
  // Drain so the queued window is submitted, the BUSY result is processed
  // and any feedback state lands.
  await act(async () => { await drainMicrotasks(); });
  expect(fullWindowCalls(transcribeAudio)).toHaveLength(1);

  // No further audio. Give any bounded retry schedule 60 s of room.
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

  // LOAD-BEARING (RED at base: 1): the busy chunk must be RETRIED.
  expect(
    fullWindowCalls(transcribeAudio).length,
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
  commitResponse.mockImplementation(async () => ({ error: 'BUSY_TRY_LATER' }));

  const { result } = renderHook(() => useAudioRecorder({}));
  await act(async () => {
    await result.current.startRecording();
  });
  const processor = FakeAudioContext.instances[0].scriptProcessors[0];

  act(() => {
    feedFirstWindow(processor);
  });
  await act(async () => { await drainMicrotasks(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

  // LOAD-BOUND (GREEN at base too — 1 call is within any bound; the M12
  // mutation is what fails here): 1 initial submit + at most 3 retries.
  expect(
    fullWindowCalls(transcribeAudio).length,
    'C7: the BUSY retry must be BOUNDED — an unbounded retry loop (mutated bound) freezes stop on allSettled and spams the backend'
  ).toBeLessThanOrEqual(4);

  const surfaces = `${JSON.stringify(useAppStore.getState())} ${document.body.textContent || ''}`;
  expect(
    /stayed busy|dropped/i.test(surfaces),
    'C7: after the retry bound is exhausted the chunk drop must be visibly surfaced (terminal notice)'
  ).toBe(true);
});

test('successive BUSY retries merge onto ONE visible busy toast (constant notice text)', async () => {
  // Review FB-13: the retry notice used to carry the attempt number, so every retry was a
  // new text and stacked a new toast. Every attempt here is BUSY.
  commitResponse.mockImplementation(async () => ({ error: 'BUSY_TRY_LATER' }));

  // Mirrors App.tsx's recorderNotice -> toast effect exactly (App.tsx:59-61): the tone comes
  // from noticeTone, and an error tone is persistent.
  function NoticeToasts(): null {
    const notice = useAppStore((st) => st.recorderNotice);
    const { showToast } = useToast();
    useEffect(() => {
      if (!notice) return;
      const tone = noticeTone(notice);
      showToast(notice.text, tone, { persistent: tone === 'error' });
    }, [notice, showToast]);
    return null;
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ToastProvider>
      <NoticeToasts />
      {children}
    </ToastProvider>
  );
  const busyTexts: string[] = [];
  const unsubscribe = useAppStore.subscribe((st, prev) => {
    if (st.recorderNotice !== prev.recorderNotice && st.recorderNotice?.kind === 'busy') {
      busyTexts.push(st.recorderNotice.text);
    }
  });

  const { result } = renderHook(() => useAudioRecorder({}), { wrapper });
  await act(async () => {
    await result.current.startRecording();
  });
  act(() => {
    feedFirstWindow(FakeAudioContext.instances[0].scriptProcessors[0]);
  });
  await act(async () => { await drainMicrotasks(); });

  const busyToastIds = new Set<string>();
  const busyToasts = () =>
    Array.from(document.querySelectorAll('[data-toast-id]')).filter((el) => /retrying chunk/i.test(el.textContent ?? ''));
  // Step through the retry schedule one BUSY_RETRY_DELAY_MS (1000 ms, useAudioRecorder.ts)
  // at a time, watching the viewport. Each step is well inside TOAST_DURATION_MS (5000 ms),
  // so a merged toast cannot expire between retries and legitimately reappear with a new id.
  // If either constant changes, revisit this step.
  for (let i = 0; i < 4; i++) {
    busyToasts().forEach((el) => busyToastIds.add(el.getAttribute('data-toast-id') as string));
    expect(busyToasts().length).toBeLessThanOrEqual(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  }
  unsubscribe();

  expect(busyTexts.length, 'the retry path issued several busy notices').toBeGreaterThanOrEqual(2);
  expect(new Set(busyTexts).size, `one constant busy text, got ${JSON.stringify(busyTexts)}`).toBe(1);
  expect(noticeTone({ kind: 'busy', text: busyTexts[0] } as Parameters<typeof noticeTone>[0]), 'busy is an info notice').toBe('info');
  expect(busyToastIds.size, 'repeats merge onto one toast').toBe(1);
});
