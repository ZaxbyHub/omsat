import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';

vi.mock('../src/hooks/useAudioRecorder', () => ({
  useAudioRecorder: () => ({
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    discardRecording: vi.fn(),
    audioLevel: 0,
    captureStatus: 'idle',
    error: null,
    clearError: vi.fn(),
  }),
}));
vi.mock('../src/hooks/useKeyboardShortcuts', () => ({ useKeyboardShortcuts: () => undefined }));
vi.mock('../src/hooks/useAudioDevices', () => ({
  useAudioDevices: () => ({
    devices: [], selectedDevice: null, handleDeviceChange: vi.fn(),
    error: null, deviceNotice: null,
  }),
}));
vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));

import App from '../src/App';

const baseInfo = {
  runtime: 'Electron/Node',
  device: 'CPU (sherpa-onnx)',
  model: 'MedASR CTC',
  ready: true,
  status: 'ready',
  message: 'Ready',
};

const firstStages = {
  vad: 'missing',
  abbreviations: 'disabled',
  spelling: 'disabled',
};

const nextStages = {
  vad: 'active',
  abbreviations: 'active',
  spelling: 'failed',
};

type Handler = (event: unknown, payload: { status: string; message: string }) => void;
let handlers: Handler[];
let info: Record<string, unknown>;
let getInfo: ReturnType<typeof vi.fn>;

function emitStatus(status: string, message = status) {
  act(() => {
    for (const handler of handlers) handler({}, { status, message });
  });
}

beforeEach(() => {
  handlers = [];
  info = { ...baseInfo, stages: firstStages };
  getInfo = vi.fn(async () => info);
  useAppStore.setState({
    transcript: 'Synthetic note to preserve.',
    draftText: '',
    isRecording: false,
    recordingStatus: 'idle',
    isProcessingChunk: false,
    settingsOpen: true,
    helpOpen: false,
    trainingModeEnabled: false,
    backendInfo: null,
    backendReady: false,
    backendStatus: { state: 'initializing', message: 'Initializing...' },
    backendProgress: null,
  });
  Object.assign(window.electronAPI, {
    getBackendInfo: getInfo,
    getVocabularyTerms: vi.fn(async () => ({ corrections: {} })),
    restartBackend: vi.fn(async () => ({ success: true })),
    on: vi.fn((channel: string, handler: Handler) => {
      if (channel === 'backend-status') handlers.push(handler);
      return () => {
        handlers = handlers.filter((registered) => registered !== handler);
      };
    }),
  });
});


describe('backend restart request ordering', () => {
  it.each(['loading', 'error'])('ignores an old ready snapshot after a newer %s event', async (state) => {
    let resolveOld!: (value: Record<string, unknown>) => void;
    getInfo.mockImplementation(() => new Promise((resolve) => { resolveOld = resolve; }));
    render(<App />);
    await waitFor(() => expect(getInfo).toHaveBeenCalledTimes(1));
    emitStatus(state, state === 'error' ? 'Synthetic failure' : 'Restarting');
    await act(async () => { resolveOld({ ...baseInfo, stages: firstStages }); });
    expect(useAppStore.getState().backendReady).toBe(false);
    expect(useAppStore.getState().backendStatus.state).toBe(state);
    expect(useAppStore.getState().backendInfo).toBeNull();
  });
  it('recovers readiness when a stage notification overtakes the mount snapshot', async () => {
    let resolveOld!: (value: Record<string, unknown>) => void;
    getInfo.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    getInfo.mockResolvedValueOnce({ ...baseInfo, stages: nextStages });
    render(<App />);
    await waitFor(() => expect(getInfo).toHaveBeenCalledTimes(1));
    act(() => {
      for (const handler of handlers) {
        handler({}, { status: 'ready', message: 'Ready', stagesChanged: true } as any);
      }
    });
    await waitFor(() => expect(useAppStore.getState().backendReady).toBe(true));
    expect(useAppStore.getState().backendInfo?.stages).toEqual(nextStages);
    await act(async () => { resolveOld({ ...baseInfo, ready: false, status: 'loading', stages: firstStages }); });
    expect(useAppStore.getState().backendReady).toBe(true);
    expect(useAppStore.getState().backendInfo?.stages).toEqual(nextStages);
  });

  it('explains recovery when spelling resources are missing', async () => {
    info = { ...baseInfo, stages: { vad: 'active', abbreviations: 'disabled', spelling: 'missing' } };
    render(<App />);
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/Clinical spelling\s*missing/i);
      expect(document.body.textContent).toContain('An optional text stage could not load.');
      expect(document.body.textContent).toContain('%APPDATA%\\OMSAT-C\\worker.log');
    });
  });

});
