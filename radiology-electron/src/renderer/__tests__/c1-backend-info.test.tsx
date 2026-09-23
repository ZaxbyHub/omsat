/**
 * Acceptance check C1 (AC1) — class DISCRIMINATING (RED at base 94d0576).
 *
 * Mounts the REAL App against the REAL appStore with the REAL StatusBar.
 * Only the audio hook, the shortcuts hook, and the non-StatusBar child
 * components are mocked (existing spec pattern). window.electronAPI
 * .getBackendInfo is stubbed to resolve a full BackendInfo payload.
 *
 * GREEN only when App wires getBackendInfo() into the store so StatusBar
 * renders the real runtime/model instead of the permanent "Unknown" fallbacks.
 * Every expect() failure message starts with the unique prefix `C1:`.
 */
import React from 'react';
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

// Heavy child components stay out of scope for this check; StatusBar is REAL.
vi.mock('../src/components/ControlBar', () => ({ ControlBar: () => null }));
vi.mock('../src/components/TranscriptionPanel', () => ({ TranscriptionPanel: () => null }));
vi.mock('../src/components/RecordButton', () => ({ RecordButton: () => null }));
vi.mock('../src/components/TrainingMode', () => ({ TrainingMode: () => null }));
vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));
vi.mock('../src/components/LoadingScreen', () => ({ LoadingScreen: () => null }));
vi.mock('../src/components/KeyboardHelp', () => ({ KeyboardHelp: () => null }));
vi.mock('../src/components/SettingsPanel', () => ({ SettingsPanel: () => null }));

// Safe to import App after the mocks are registered.
import App from '../src/App';

const BACKEND_INFO = {
  runtime: 'Electron/Node',
  device: 'CPU',
  model: 'MedASR CTC',
  ready: true,
  status: 'ready',
  message: 'Ready',
};

describe('C1 (AC1): App wires getBackendInfo into the store so StatusBar shows real runtime/model', () => {
  beforeEach(() => {
    mockRecorder = {
      startRecording: vi.fn(),
      stopRecording: vi.fn(),
      isRecording: false,
      audioLevel: 0,
      error: null,
      clearError: vi.fn(),
    };
    // Reset the REAL zustand store between tests.
    useAppStore.setState({
      backendInfo: null,
      backendReady: false,
      backendStatus: { state: 'initializing', message: 'Initializing...' },
    });
    (window as any).electronAPI.getBackendInfo = vi.fn(async () => ({ ...BACKEND_INFO }));
    (window as any).electronAPI.on = vi.fn(() => () => undefined);
    (window as any).electronAPI.off = vi.fn();
  });

  it('StatusBar renders the runtime returned by getBackendInfo', async () => {
    render(<App />);
    await waitFor(() => {
      expect(
        (document.body.textContent || '').includes('Electron/Node'),
        'C1: StatusBar must render the backend runtime Electron/Node returned by getBackendInfo (backendInfo is never written to the store at base)'
      ).toBe(true);
    });
  });

  it('StatusBar renders the model returned by getBackendInfo', async () => {
    render(<App />);
    await waitFor(() => {
      expect(
        (document.body.textContent || '').includes('MedASR CTC'),
        'C1: StatusBar must render the backend model MedASR CTC returned by getBackendInfo (store backendInfo stays null at base)'
      ).toBe(true);
    });
  });

  it('StatusBar drops the Unknown Runtime fallback once backend info is wired', async () => {
    render(<App />);
    await waitFor(() => {
      expect(
        !(document.body.textContent || '').includes('Unknown Runtime'),
        'C1: StatusBar must not fall back to Unknown Runtime after getBackendInfo resolves ready'
      ).toBe(true);
    });
  });
});
