/**
 * Live draft between committed windows.
 *
 * Committed windows land every 18 s; between them the recorder asks for a
 * draft of the pending window about every 6 s of audio. Contract:
 *  - a draft is shown (store draftText) and never written into the transcript;
 *  - it is cleared when the window it previews commits;
 *  - a draft answered after its window committed is dropped;
 *  - drafts are not sent while a committed window is in flight, and never
 *    count toward the Processing indicator;
 *  - stop clears the draft.
 */
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAudioRecorder } from '../src/hooks/useAudioRecorder';
import { useAppStore } from '../src/stores/appStore';
import { feedAudio, fullWindowCalls, openEndedCalls, FIRST_WINDOW_CALLBACKS } from './windowFeed';

function makeFakeTrack() {
  return {
    stop: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(),
    onended: null, onmute: null, enabled: true, readyState: 'live',
  };
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 16000;
  state = 'running';
  destination = { connect: vi.fn(), disconnect: vi.fn() };
  scriptProcessors: any[] = [];
  constructor() { FakeAudioContext.instances.push(this); }
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => undefined);
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  createBiquadFilter = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), type: '', frequency: { value: 0 } }));
  createAnalyser = vi.fn(() => ({
    connect: vi.fn(), disconnect: vi.fn(), fftSize: 0, frequencyBinCount: 128,
    getByteFrequencyData: (arr: Uint8Array) => { arr.fill(10); },
  }));
  createScriptProcessor = vi.fn(() => {
    const node = { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null as null | ((e: unknown) => void) };
    this.scriptProcessors.push(node);
    return node;
  });
}

type Keep = { keepFromS: number; keepToS: number | null };
type Pending = { keep: Keep; resolve: (v: { text: string }) => void };
let pending: Pending[];
let transcribeAudio: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  useAppStore.setState({ transcript: '', draftText: '', isProcessingChunk: false, sessionEpoch: 0 });
  FakeAudioContext.instances.length = 0;
  (window as any).AudioContext = FakeAudioContext;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true, writable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const track = makeFakeTrack();
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      }),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    },
  });
  pending = [];
  // Every request is held until the test answers it.
  transcribeAudio = vi.fn((_wav: Uint8Array, keep: Keep) =>
    new Promise<{ text: string }>((resolve) => pending.push({ keep, resolve }))
  );
  (window as any).electronAPI = {
    transcribeAudio,
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
  };
});

afterEach(() => {
  vi.useRealTimers();
});

async function drain() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

/** Answer the oldest held request matching `open` (draft/final) or not. */
async function answer(openEnded: boolean, text: string) {
  const i = pending.findIndex((p) => (p.keep.keepToS === null) === openEnded);
  expect(i, `a held ${openEnded ? 'draft' : 'window'} request`).toBeGreaterThanOrEqual(0);
  const [p] = pending.splice(i, 1);
  await act(async () => { p.resolve({ text }); await drain(); });
}

async function start() {
  const onTranscription = vi.fn((t: string) => useAppStore.getState().appendTranscript(t));
  const hook = renderHook(() => useAudioRecorder({ onTranscription }));
  await act(async () => { await hook.result.current.startRecording(); });
  const processor = FakeAudioContext.instances[0].scriptProcessors[0];
  return { hook, processor };
}

const SIX_SECONDS = Math.ceil((6 * 16000) / 4096);

test('a draft is shown, kept out of the transcript, and cleared when its window commits', async () => {
  const { processor } = await start();
  await act(async () => { feedAudio(processor, SIX_SECONDS); await drain(); });
  expect(openEndedCalls(transcribeAudio)).toHaveLength(1);
  expect(openEndedCalls(transcribeAudio)[0][1]).toEqual({ keepFromS: 0, keepToS: null });
  expect(useAppStore.getState().isProcessingChunk, 'drafts never light Processing').toBe(false);

  await answer(true, 'no acute');
  expect(useAppStore.getState().draftText).toBe('no acute');
  expect(useAppStore.getState().transcript).toBe('');

  // Complete the window: it commits and, once answered, replaces the draft.
  await act(async () => { feedAudio(processor, FIRST_WINDOW_CALLBACKS - SIX_SECONDS); await drain(); });
  expect(fullWindowCalls(transcribeAudio)).toHaveLength(1);
  await answer(false, 'No acute fracture.');
  expect(useAppStore.getState().transcript).toBe('No acute fracture.');
  expect(useAppStore.getState().draftText).toBe('');
});

test('a draft answered after its window committed is dropped', async () => {
  const { processor } = await start();
  await act(async () => { feedAudio(processor, SIX_SECONDS); await drain(); });
  // The window commits and lands while the draft is still held.
  await act(async () => { feedAudio(processor, FIRST_WINDOW_CALLBACKS - SIX_SECONDS); await drain(); });
  await answer(false, 'No acute fracture.');
  await answer(true, 'no acute');
  expect(useAppStore.getState().draftText, 'a stale draft must not reappear').toBe('');
  expect(useAppStore.getState().transcript).toBe('No acute fracture.');
});

test('no draft is sent while a committed window is in flight', async () => {
  const { processor } = await start();
  await act(async () => { feedAudio(processor, SIX_SECONDS); await drain(); });
  await answer(true, 'draft one');
  await act(async () => { feedAudio(processor, FIRST_WINDOW_CALLBACKS - SIX_SECONDS); await drain(); });
  const draftsBefore = openEndedCalls(transcribeAudio).length;
  // The committed window is held; about 12 s more audio would make drafts due.
  await act(async () => { feedAudio(processor, 2 * SIX_SECONDS); await drain(); });
  expect(openEndedCalls(transcribeAudio)).toHaveLength(draftsBefore);
  expect(useAppStore.getState().isProcessingChunk).toBe(true);
  // A second draft of window 0 went out at about 12 s, before the window
  // committed; it is still held. Once the window lands, that stale draft is dropped...
  await answer(false, 'Window one.');
  await answer(true, 'stale draft of window one');
  expect(useAppStore.getState().draftText).toBe('');
  // ...and the next due draft is sent for the NEXT window.
  await act(async () => { feedAudio(processor, 1); await drain(); });
  const drafts = openEndedCalls(transcribeAudio);
  expect(drafts).toHaveLength(draftsBefore + 1);
  expect(drafts[drafts.length - 1][1]).toEqual({ keepFromS: 1, keepToS: null });
});

test('stop clears the draft', async () => {
  const { hook, processor } = await start();
  await act(async () => { feedAudio(processor, SIX_SECONDS); await drain(); });
  await answer(true, 'no acute');
  expect(useAppStore.getState().draftText).toBe('no acute');
  let stopped = false;
  await act(async () => {
    const stop = hook.result.current.stopRecording().then(() => { stopped = true; });
    await drain();
    // The final window (owning everything so far) is the only request left.
    const finals = pending.filter((p) => p.keep.keepToS === null && p.keep.keepFromS === 0);
    finals.forEach((p) => p.resolve({ text: 'No acute.' }));
    await stop;
  });
  expect(stopped).toBe(true);
  expect(useAppStore.getState().transcript).toBe('No acute.');
  expect(useAppStore.getState().draftText).toBe('');
});

test('New Session mid-window: the next window owns only audio after the clear', async () => {
  const { processor } = await start();
  // 10 s of the previous dictation, then the session is cleared.
  await act(async () => { feedAudio(processor, 40); await drain(); });
  pending.splice(0).forEach((p) => p.resolve({ text: '' })); // settle any draft
  await act(async () => { await drain(); });
  act(() => { useAppStore.getState().clearSession(); });
  // Complete the window with speech after the clear.
  await act(async () => { feedAudio(processor, FIRST_WINDOW_CALLBACKS - 40); await drain(); });
  const windows = fullWindowCalls(transcribeAudio);
  expect(windows).toHaveLength(1);
  const keep = windows[0][1] as Keep;
  expect(keep.keepFromS, 'the window must not own audio from before the clear').toBeGreaterThanOrEqual(
    (40 * 4096) / 16000 - 1e-6
  );
  expect(keep.keepToS).toBe(19);
});

test("the previous window's tail goes with the next window, converted to its time", async () => {
  const { processor } = await start();
  const respond = async () => {
    // Answer drafts empty; answer the held window with a tail at 18.96 s.
    for (const p of pending.splice(0)) {
      p.resolve(p.keep.keepToS === null ? { text: '' } : ({ text: 'Window one.', tail: { text: 'normocephalic', start_s: 18.96 } } as any));
    }
    await act(async () => { await drain(); });
  };
  await act(async () => { feedAudio(processor, FIRST_WINDOW_CALLBACKS); await drain(); });
  await respond();
  // Second window: 18 s more audio completes it.
  await act(async () => { feedAudio(processor, Math.ceil((18 * 16000) / 4096)); await drain(); });
  const windows = fullWindowCalls(transcribeAudio);
  expect(windows).toHaveLength(2);
  expect(windows[0][1]).toEqual({ keepFromS: 0, keepToS: 19 });
  const second = windows[1][1] as Keep & { prevTail?: { text: string; startS: number } };
  expect(second.keepFromS).toBe(1);
  expect(second.prevTail?.text).toBe('normocephalic');
  expect(second.prevTail?.startS).toBeCloseTo(0.96, 5);
});

test('a draft answered after its recording stopped never shows in the next recording', async () => {
  const { hook, processor } = await start();
  await act(async () => { feedAudio(processor, SIX_SECONDS); await drain(); });
  const staleDraft = pending.find((p) => p.keep.keepToS === null)!;
  pending.splice(pending.indexOf(staleDraft), 1);
  // Stop: the final window answers; the draft is still held.
  await act(async () => {
    const stop = hook.result.current.stopRecording();
    await drain();
    pending.splice(0).forEach((p) => p.resolve({ text: '' }));
    await stop;
  });
  // A new recording starts, then the old draft finally answers.
  await act(async () => { await hook.result.current.startRecording(); });
  await act(async () => { staleDraft.resolve({ text: 'old patient words' }); await drain(); });
  expect(useAppStore.getState().draftText).toBe('');
});

test('a draft still pending from the last recording does not block drafts in the next one', async () => {
  const { hook, processor } = await start();
  await act(async () => { feedAudio(processor, SIX_SECONDS); await drain(); });
  const staleDraft = pending.find((p) => p.keep.keepToS === null)!;
  pending.splice(pending.indexOf(staleDraft), 1);
  await act(async () => {
    const stop = hook.result.current.stopRecording();
    await drain();
    pending.splice(0).forEach((p) => p.resolve({ text: '' }));
    await stop;
  });
  await act(async () => { await hook.result.current.startRecording(); });
  const next = FakeAudioContext.instances[1].scriptProcessors[0];
  const before = openEndedCalls(transcribeAudio).length;
  await act(async () => { feedAudio(next, SIX_SECONDS); await drain(); });
  expect(openEndedCalls(transcribeAudio), 'the new recording must get its own draft').toHaveLength(before + 1);
  // The old draft settling later must not clear the new recording's flag.
  await act(async () => { staleDraft.resolve({ text: 'old' }); await drain(); });
  await act(async () => { feedAudio(next, SIX_SECONDS); await drain(); });
  expect(openEndedCalls(transcribeAudio), 'still one draft in flight at a time').toHaveLength(before + 1);
  expect(useAppStore.getState().draftText).toBe('');
});

test('a draft answered after New Session never shows in the new session', async () => {
  const { processor } = await start();
  await act(async () => { feedAudio(processor, SIX_SECONDS); await drain(); });
  const draft = pending.find((p) => p.keep.keepToS === null)!;
  pending.splice(pending.indexOf(draft), 1);
  act(() => { useAppStore.getState().clearSession(); });
  // Same recording, same window, not yet committed: only the session epoch
  // tells this answer apart from a current draft.
  await act(async () => { draft.resolve({ text: 'previous patient words' }); await drain(); });
  expect(useAppStore.getState().draftText).toBe('');
});

/** Answer every held request: drafts empty, windows with `window(index)`. */
async function answerAll(window: (keep: Keep) => object) {
  for (const p of pending.splice(0)) {
    p.resolve(p.keep.keepToS === null ? { text: '' } : (window(p.keep) as { text: string }));
  }
  await act(async () => { await drain(); });
}

const EIGHTEEN_SECONDS = Math.ceil((18 * 16000) / 4096);
type KeepWithTail = Keep & { prevTail?: { text: string; startS: number } };

test('New Session forgets the seam tail', async () => {
  const { processor } = await start();
  await act(async () => { feedAudio(processor, FIRST_WINDOW_CALLBACKS); await drain(); });
  await answerAll(() => ({ text: 'Window one.', tail: { text: 'normocephalic', start_s: 18.96 } }));
  act(() => { useAppStore.getState().clearSession(); });
  await act(async () => { feedAudio(processor, EIGHTEEN_SECONDS); await drain(); });
  const windows = fullWindowCalls(transcribeAudio);
  expect(windows).toHaveLength(2);
  expect((windows[1][1] as KeepWithTail).prevTail, 'a tail from before the clear').toBeUndefined();
});

test('a tail goes only with the window right after the one that returned it', async () => {
  const { processor } = await start();
  await act(async () => { feedAudio(processor, FIRST_WINDOW_CALLBACKS); await drain(); });
  await answerAll(() => ({ text: 'Window one.', tail: { text: 'normocephalic', start_s: 18.96 } }));
  // The second window returns no tail (nothing it kept had a key).
  await act(async () => { feedAudio(processor, EIGHTEEN_SECONDS); await drain(); });
  await answerAll(() => ({ text: '' }));
  await act(async () => { feedAudio(processor, EIGHTEEN_SECONDS); await drain(); });
  const windows = fullWindowCalls(transcribeAudio);
  expect(windows).toHaveLength(3);
  expect((windows[1][1] as KeepWithTail).prevTail?.text).toBe('normocephalic');
  expect((windows[2][1] as KeepWithTail).prevTail, "window 0's tail is not at window 2's seam").toBeUndefined();
});
