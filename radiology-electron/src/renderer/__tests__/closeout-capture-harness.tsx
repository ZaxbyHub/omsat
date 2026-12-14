import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import { useAppStore } from '../src/stores/appStore';
import App from '../src/App';
import { SAMPLE_RATE, WINDOW_SECONDS } from '../src/lib/windowScheduler';
import type { ElectronAPI } from '../../preload/electronAPI';

export interface CaptureTrack {
  label: string;
  readyState: MediaStreamTrackState;
  stop: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  fire(type: 'ended' | 'mute'): void;
}

export interface CaptureProcessor {
  onaudioprocess: null | ((event: unknown) => void);
}

export class CaptureAudioContext {
  static instances: CaptureAudioContext[] = [];
  sampleRate = 16000;
  state = 'running';
  destination = { connect: vi.fn(), disconnect: vi.fn() };
  scriptProcessors: CaptureProcessor[] = [];
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => undefined);
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  createBiquadFilter = vi.fn(() => ({
    connect: vi.fn(), disconnect: vi.fn(), type: '', frequency: { value: 0 },
  }));
  createAnalyser = vi.fn(() => ({
    connect: vi.fn(), disconnect: vi.fn(), fftSize: 0, frequencyBinCount: 128,
    getByteFrequencyData: (data: Uint8Array) => data.fill(10),
  }));
  createScriptProcessor = vi.fn(() => {
    const processor: CaptureProcessor & { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> } = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      onaudioprocess: null,
    };
    this.scriptProcessors.push(processor);
    return processor;
  });

  constructor(_options?: unknown) {
    CaptureAudioContext.instances.push(this);
  }
}

export function makeCaptureTrack(label: string): CaptureTrack {
  const handlers = new Map<string, Array<() => void>>();
  const track: CaptureTrack = {
    label,
    readyState: 'live',
    stop: vi.fn(() => { track.readyState = 'ended'; }),
    addEventListener: vi.fn((type: string, callback: () => void) => {
      const listeners = handlers.get(type) ?? [];
      listeners.push(callback);
      handlers.set(type, listeners);
    }),
    removeEventListener: vi.fn((type: string, callback: () => void) => {
      handlers.set(type, (handlers.get(type) ?? []).filter((listener) => listener !== callback));
    }),
    fire(type) {
      for (const callback of handlers.get(type) ?? []) callback();
    },
  };
  return track;
}

export function mediaStream(track: CaptureTrack): MediaStream {
  return {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
}

export function installCaptureHarness(
  getUserMedia: (constraints?: MediaStreamConstraints) => Promise<MediaStream>,
  transcribeAudio: ElectronAPI['transcribeAudio'] = vi.fn(async () => ({ text: '' })),
): void {
  localStorage.clear();
  CaptureAudioContext.instances.length = 0;
  useAppStore.getState().clearSession();
  useAppStore.setState({
    transcript: '',
    draftText: '',
    isRecording: false,
    recordingStatus: 'idle',
    isProcessingChunk: false,
    settingsOpen: false,
    helpOpen: false,
    trainingModeEnabled: false,
    selectedDevice: null,
    backendReady: true,
    backendStatus: { state: 'ready', message: 'Ready' },
    recorderNotice: null,
  });
  (window as any).AudioContext = CaptureAudioContext;
  const settingsProbe = mediaStream(makeCaptureTrack('Synthetic settings probe'));
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia: (constraints?: MediaStreamConstraints) => constraints?.audio === true
        ? Promise.resolve(settingsProbe) : getUserMedia(constraints),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  (window as any).electronAPI = {
    transcribeAudio,
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({
      runtime: 'R', device: 'CPU', model: 'M', ready: true, status: 'ready', message: 'Ready',
    })),
    on: vi.fn(() => () => undefined),
    setAlwaysOnTop: vi.fn(async () => undefined),
    restartBackend: vi.fn(async () => undefined),
  };
}

export function renderCaptureApp() {
  return render(<App />);
}

export async function activate(label: 'Start Recording' | 'Stop Recording' | 'Retry microphone'): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: label }));
    await Promise.resolve();
  });
}

export function captureStatus(): HTMLElement {
  return screen.getByRole('status', { name: 'Microphone status' });
}

export function feedSamples(processor: CaptureProcessor, count: number, value: number): void {
  const callback = processor.onaudioprocess;
  if (!callback) throw new Error('capture processor is not active');
  for (let i = 0; i < count; i += 1) {
    const samples = new Float32Array(4096).fill(value);
    callback({ inputBuffer: { getChannelData: () => samples } });
  }
}

// The scheduler commits a complete window before it can preview a draft of that size.
export function isFullCaptureWindow(audio: Uint8Array): boolean {
  const wavHeaderBytes = 44;
  const bytesPerSample = 2;
  return audio.byteLength === wavHeaderBytes + WINDOW_SECONDS * SAMPLE_RATE * bytesPerSample;
}

export function processorForAttempt(index: number): CaptureProcessor {
  const processor = CaptureAudioContext.instances[index]?.scriptProcessors[0];
  if (!processor) throw new Error('attempt ' + (index + 1) + ' has no audio processor');
  return processor;
}

export function captureRegions(): { polite: HTMLElement; assertive: HTMLElement } {
  const viewport = document.querySelector('.ui-toast-viewport');
  if (!(viewport instanceof HTMLElement)) throw new Error('App toast viewport is not mounted');
  const polite = viewport.querySelector('[role="status"]');
  const assertive = viewport.querySelector('[role="alert"]');
  if (!(polite instanceof HTMLElement) || !(assertive instanceof HTMLElement)) {
    throw new Error('App toast live regions are missing');
  }
  return { polite, assertive };
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
});
