/**
 * PR-review PRR-008 (issue #39 AC2, "UI reports the ACTIVE backend"): after
 * a mid-session backend flip, the backend-status "ready" event must trigger
 * a getBackendInfo re-fetch so the StatusBar's model/device strings track
 * the ACTIVE backend instead of the mount-time original.
 *
 * RED at the PRR-008 tree (handleStatus ignored every payload): the stub's
 * getBackendInfo is called exactly once (mount only) and the model string
 * never changes to the flipped backend.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';

let mockRecorder: any = {
  startRecording: vi.fn(),
  stopRecording: vi.fn(),
  isRecording: false,
  audioLevel: 0,
  error: null,
  clearError: vi.fn(),
};

vi.mock('../src/hooks/useAudioRecorder', () => ({
  useAudioRecorder: () => mockRecorder,
}));

vi.mock('../src/hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: () => undefined,
}));

vi.mock('../src/components/ControlBar', () => ({ ControlBar: () => null }));
vi.mock('../src/components/TranscriptionPanel', () => ({ TranscriptionPanel: () => null }));
vi.mock('../src/components/RecordButton', () => ({ RecordButton: () => null }));
vi.mock('../src/components/TrainingMode', () => ({ TrainingMode: () => null }));
vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));
vi.mock('../src/components/LoadingScreen', () => ({ LoadingScreen: () => null }));
vi.mock('../src/components/KeyboardHelp', () => ({ KeyboardHelp: () => null }));
vi.mock('../src/components/SettingsPanel', () => ({ SettingsPanel: () => null }));

import App from '../src/App';

const SHERPA_INFO = {
  runtime: 'Electron/Node',
  device: 'CPU (sherpa-onnx)',
  model: 'MedASR CTC INT8 (sherpa-onnx)',
  ready: true,
  status: 'ready',
  message: 'Ready',
};

const OPENVINO_INFO = {
  runtime: 'Electron/Node',
  device: 'CPU (OpenVINO)',
  model: 'MedASR LASR-CTC FP32 (OpenVINO)',
  ready: true,
  status: 'ready',
  message: 'Ready',
};

describe('PRR-008: a ready backend-status re-fetches getBackendInfo so the UI tracks the ACTIVE backend', () => {
  let getInfo: any;
  let statusHandler: any;

  beforeEach(() => {
    mockRecorder = {
      startRecording: vi.fn(),
      stopRecording: vi.fn(),
      isRecording: false,
      audioLevel: 0,
      error: null,
      clearError: vi.fn(),
    };
    useAppStore.setState({
      backendInfo: null,
      backendReady: false,
      backendStatus: { state: 'initializing', message: 'Initializing...' },
    });
    getInfo = vi
      .fn()
      .mockResolvedValueOnce({ ...SHERPA_INFO }) // mount-time fetch: original backend
      .mockResolvedValueOnce({ ...OPENVINO_INFO }); // post-flip refetch: ACTIVE backend
    (window as any).electronAPI.getBackendInfo = getInfo;
    (window as any).electronAPI.on = vi.fn((channel: string, handler: any) => {
      if (channel === 'backend-status') statusHandler = handler;
      return () => undefined;
    });
    (window as any).electronAPI.off = vi.fn();
  });

  it('re-fetches backend info on ready and renders the flipped model string', async () => {
    render(<App />);
    // Mount-time fetch resolves the ORIGINAL backend.
    await waitFor(() => {
      expect((document.body.textContent || '').includes('MedASR CTC INT8 (sherpa-onnx)')).toBe(true);
    });
    expect(getInfo).toHaveBeenCalledTimes(1);

    // Simulate main's durable backend-changed → ready sequence for a flip.
    statusHandler({}, { status: 'loading', message: 'Inference backend changed: sherpa → openvino' });
    statusHandler({}, { status: 'ready', message: 'Ready' });

    // The refetch must happen and the store must adopt the ACTIVE backend.
    await waitFor(() => {
      expect(getInfo).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(
        (document.body.textContent || '').includes('MedASR LASR-CTC FP32 (OpenVINO)'),
        'PRR-008: after a ready status following a flip, StatusBar must render the ACTIVE backend model from the re-fetched getBackendInfo'
      ).toBe(true);
    });
  });
});
