/**
 * Acceptance check C8 — trace 18-renderer-interaction-integrity (issue #18, F-059 / A-transcribe-013).
 *
 * Contract (AC8): a VAD-silent chunk (rms < 0.01) must produce VISIBLE user
 * feedback instead of silently vanishing.
 *
 * RED signature at base 1455042: flushChunk's silence branch returns
 * Promise.resolve() — no state is written anywhere (no hook status, no store
 * field, no DOM node), so the chunk disappears without a trace.
 *
 * Observable-surface contract (any ONE of these satisfies the check; the fix
 * is expected to provide at least one):
 *   - a DOM node whose text mentions silence/quiet/no speech,
 *   - a store field whose string value (or object JSON) mentions it, or a
 *     numeric store field keyed vad/silence/quiet that is > 0.
 *
 * Mechanics: REAL App + REAL store + REAL hook under fake timers
 * (setTimeout/setInterval/Date faked; microtasks untouched). One silent
 * (all-zero) onaudioprocess delivery is made after crossing the 8 s chunk
 * boundary; the clock is then advanced 2 s so a debounced status can land.
 * AudioVisualizer/SettingsPanel are stubbed (not under test; rAF absent in
 * jsdom / enumeration noise).
 */
import React from 'react';
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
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
  transcribeAudio = vi.fn(async () => ({ text: 'should not be sent for silence' }));
  (window as any).electronAPI = {
    transcribeAudio,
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

async function drainMicrotasks(ticks = 10) {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

test('vad-silent chunk produces visible feedback (not a silent vanish)', async () => {
  render(<App />);

  // Wait (microtask-only; waitFor is unsafe under fake timers) for the
  // backend-ready flow to enable the record button.
  await act(async () => { await drainMicrotasks(); });
  const startButton = screen.getByRole('button', { name: 'Start Recording' });
  expect(startButton, 'C8: setup — record button must be enabled once the backend is ready').not.toBeDisabled();

  await act(async () => {
    fireEvent.click(startButton);
    await drainMicrotasks();
  });
  const context = FakeAudioContext.instances[0];
  const processor = context?.scriptProcessors?.[0];
  expect(processor?.onaudioprocess, 'C8: setup — ScriptProcessor handler not installed').toBeTruthy();

  // Cross the 8 s chunk boundary and deliver ONE SILENT callback (all zeros).
  vi.setSystemTime(Date.now() + 8010);
  act(() => {
    const silent = new Float32Array(4096); // rms 0 < 0.01 -> VAD-silent
    processor.onaudioprocess!({ inputBuffer: { getChannelData: () => silent } });
  });

  // Guard (GREEN at base, pins half of the contract): a silent chunk must
  // not be sent to the transcription backend.
  expect(
    transcribeAudio,
    'C8: a VAD-silent chunk must not be sent to transcribeAudio'
  ).not.toHaveBeenCalled();

  // Allow a debounced/deferred feedback surface to land.
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

  // CONTRACT probe: at least one observable surface mentions silence.
  const state: any = useAppStore.getState();
  let storeHit = false;
  for (const [key, value] of Object.entries(state)) {
    if (typeof value === 'string' && /silenc|quiet|no speech/i.test(value)) storeHit = true;
    if (typeof value === 'number' && value > 0 && /vad|silenc|quiet/i.test(key)) storeHit = true;
    if (value && typeof value === 'object' && /silenc|quiet|no speech/i.test(JSON.stringify(value))) storeHit = true;
  }
  const domHit = /silenc|quiet|no speech/i.test(document.body.textContent || '');

  expect(
    storeHit || domHit,
    'C8: a VAD-silent chunk must leave visible feedback (DOM status text, store status string, or a vad/silence counter) — at base the silence branch resolves silently and NOTHING anywhere records the skipped chunk (F-059 / A-transcribe-013)'
  ).toBe(true);
});
