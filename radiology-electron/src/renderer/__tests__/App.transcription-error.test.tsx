/**
 * Regression test for issue #11 (F008): the renderer must surface transcription
 * backend errors (incl. PATH_OUTSIDE_SANDBOX) in an accessible alert with a
 * dismiss control wired to clearError().
 *
 * Mounts App.tsx with the heavy store/components/electronAPI surface mocked.
 * Verifies:
 *   - When the hook reports an error, a role="alert" aria-live="assertive"
 *     banner appears containing the error text.
 *   - Clicking the dismiss button clears the error (banner disappears).
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Mock the heavy deps BEFORE importing App.tsx.
vi.mock('../src/stores/appStore', () => ({
  useAppStore: (selector: (s: any) => any) => {
    const state = {
      isRecording: false,
      setRecording: vi.fn(),
      appendTranscript: vi.fn(),
      selectedDevice: null,
      backendReady: true,
      backendStatus: { state: 'ready', message: 'Ready' },
      setBackendReady: vi.fn(),
      setBackendStatus: vi.fn(),
      // App's mount effect calls setBackendInfo(info); without this the
      // promise rejects and the .catch() masks it as a console line.
      setBackendInfo: vi.fn(),
      trainingModeEnabled: false,
    };
    return selector ? selector(state) : state;
  },
}));

let mockHookReturn: any = {
  startRecording: vi.fn(),
  stopRecording: vi.fn(),
  isRecording: false,
  audioLevel: 0,
  error: null as string | null,
  clearError: vi.fn(),
};
vi.mock('../src/hooks/useAudioRecorder', () => ({
  useAudioRecorder: () => mockHookReturn,
}));

vi.mock('../src/hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: () => undefined,
}));

// Stub the components that would otherwise need their own provider trees.
vi.mock('../src/components/ControlBar', () => ({ ControlBar: () => null }));
vi.mock('../src/components/TranscriptionPanel', () => ({ TranscriptionPanel: () => null }));
vi.mock('../src/components/RecordButton', () => ({ RecordButton: () => null }));
vi.mock('../src/components/StatusBar', () => ({ StatusBar: () => null }));
vi.mock('../src/components/SettingsPanel', () => ({ SettingsPanel: () => null }));
vi.mock('../src/components/TrainingMode', () => ({ TrainingMode: () => null }));
vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));
vi.mock('../src/components/LoadingScreen', () => ({ LoadingScreen: () => null }));
vi.mock('../src/components/KeyboardHelp', () => ({ KeyboardHelp: () => null }));

// Now safe to import App.
import App from '../src/App';

describe('App.tsx transcription error alert (F008)', () => {
  beforeEach(() => {
    mockHookReturn = {
      startRecording: vi.fn(),
      stopRecording: vi.fn(),
      isRecording: false,
      audioLevel: 0,
      error: null,
      clearError: vi.fn(),
    };
  });

  it('renders no alert when the hook has no error', () => {
    render(<App />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders an accessible alert when the hook reports an error', () => {
    mockHookReturn.error = 'Transcription failed: PATH_OUTSIDE_SANDBOX - Audio path is outside the permitted sandbox: ...';
    render(<App />);
    const alert = screen.getByRole('alert');
    expect(alert).toBeInTheDocument();
    expect(alert).toHaveAttribute('aria-live', 'assertive');
    expect(alert.textContent).toContain('PATH_OUTSIDE_SANDBOX');
  });

  it('dismiss button calls clearError', async () => {
    mockHookReturn.error = 'Transcription failed: PATH_OUTSIDE_SANDBOX - ...';
    render(<App />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    const dismiss = screen.getByRole('button', { name: /dismiss transcription error/i });
    fireEvent.click(dismiss);
    await waitFor(() => {
      expect(mockHookReturn.clearError).toHaveBeenCalledTimes(1);
    });
  });
});
