import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

function stageText(label: string, state: string) {
  const text = (document.body.textContent ?? '').replace(/\s+/g, ' ');
  expect(text).toMatch(new RegExp(label + '.{0,60}' + state, 'i'));
}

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

describe('effective backend stages and restart recovery', () => {
  it('shows the reported stages, then refreshes an open Settings panel on restart', async () => {
    render(<App />);
    await waitFor(() => stageText('Silero VAD', 'missing'));
    stageText('Abbreviation expansion', 'disabled');
    stageText('Clinical spelling', 'disabled');

    emitStatus('loading');
    info = { ...baseInfo, stages: nextStages };
    emitStatus('ready');

    await waitFor(() => {
      stageText('Silero VAD', 'active');
      stageText('Abbreviation expansion', 'active');
      stageText('Clinical spelling', 'failed');
    });
    expect(useAppStore.getState().transcript).toBe('Synthetic note to preserve.');
  });

  it('shows unknown for legacy worker payloads without stage evidence', async () => {
    info = { ...baseInfo };
    render(<App />);
    await waitFor(() => stageText('Silero VAD', 'unknown'));
    stageText('Abbreviation expansion', 'unknown');
    stageText('Clinical spelling', 'unknown');
  });

  it('does not restore an old snapshot when an earlier request resolves after a restart', async () => {
    render(<App />);
    await waitFor(() => stageText('Silero VAD', 'missing'));

    let resolveOld!: (value: Record<string, unknown>) => void;
    const oldResponse = new Promise<Record<string, unknown>>((resolve) => { resolveOld = resolve; });
    getInfo.mockImplementation(() => oldResponse);
    const previousCalls = getInfo.mock.calls.length;
    emitStatus('ready');
    await waitFor(() => expect(getInfo.mock.calls.length).toBeGreaterThan(previousCalls));

    getInfo.mockImplementation(async () => ({ ...baseInfo, stages: nextStages }));
    emitStatus('loading');
    emitStatus('ready');
    await waitFor(() => stageText('Clinical spelling', 'failed'));

    await act(async () => { resolveOld({ ...baseInfo, stages: firstStages }); });
    stageText('Silero VAD', 'active');
    stageText('Clinical spelling', 'failed');
  });

  it('keeps the note and displays the missing-weights remedy when retry fails again', async () => {
    const message = 'INFERENCE_BACKEND=openvino was requested but openvino_model.bin is not bundled. Unset INFERENCE_BACKEND to use sherpa-onnx.';
    info = { ...baseInfo, ready: false, status: 'error', message };
    useAppStore.setState({ settingsOpen: false });
    (window.electronAPI.restartBackend as ReturnType<typeof vi.fn>).mockResolvedValue({ success: true });
    render(<App />);

    await screen.findByText(/unset INFERENCE_BACKEND/i);
    fireEvent.click(screen.getByRole('button', { name: /retry starting backend/i }));
    emitStatus('loading');
    emitStatus('error', message);
    await waitFor(() => expect(window.electronAPI.restartBackend).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().transcript).toBe('Synthetic note to preserve.');
    expect(document.body.textContent).toMatch(/unset INFERENCE_BACKEND/i);
  });
});
