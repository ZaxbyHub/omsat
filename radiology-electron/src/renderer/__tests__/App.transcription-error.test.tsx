/**
 * Regression test for issue #11 (F008): the renderer must surface transcription
 * backend errors (incl. PATH_OUTSIDE_SANDBOX) in an accessible alert that stays
 * until the user dismisses it.
 *
 * Mounts App.tsx with the heavy store/components/electronAPI surface mocked.
 * Since issue #64 the error is a persistent Lumen error toast, announced through
 * the always-mounted role="alert" aria-live="assertive" region. Verifies:
 *   - With no error, the assertive region announces nothing.
 *   - When the hook reports an error, the assertive region carries the error text.
 *   - The hook error is handed to the toast and cleared (clearError, once), so a
 *     recurrence shows again; the toast survives well past the auto-dismiss
 *     duration and leaves only through its dismiss control.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { TOAST_DURATION_MS, TOAST_EXIT_MS } from '../src/ui/Toast';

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
      // Like the real hook, clearing actually empties the error (the next render sees null).
      clearError: vi.fn(() => {
        mockHookReturn.error = null;
      }),
    };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('announces nothing assertive when the hook has no error', () => {
    render(<App />);
    // The toast's assertive region is always mounted (so the first message is announced);
    // with no error it must stay empty and nothing is dismissible.
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toBe('');
    expect(screen.queryByRole('button', { name: /dismiss/i })).toBeNull();
    expect(mockHookReturn.clearError).not.toHaveBeenCalled();
  });

  it('renders an accessible alert when the hook reports an error', () => {
    mockHookReturn.error = 'Transcription failed: PATH_OUTSIDE_SANDBOX - Audio path is outside the permitted sandbox: ...';
    render(<App />);
    const alert = screen.getByRole('alert');
    expect(alert).toBeInTheDocument();
    expect(alert).toHaveAttribute('aria-live', 'assertive');
    expect(alert.textContent).toContain('PATH_OUTSIDE_SANDBOX');
  });

  it('the error persists until dismissed, and is handed off with one clearError call', () => {
    vi.useFakeTimers();
    mockHookReturn.error = 'Transcription failed: PATH_OUTSIDE_SANDBOX - ...';
    const { rerender } = render(<App />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('PATH_OUTSIDE_SANDBOX');
    expect(mockHookReturn.clearError).toHaveBeenCalledTimes(1);
    expect(mockHookReturn.error).toBeNull();

    // Far past the auto-dismiss duration: an error is never timed out.
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS * 4);
    });
    expect(alert.textContent).toContain('PATH_OUTSIDE_SANDBOX');

    fireEvent.click(screen.getByRole('button', { name: /dismiss notification/i }));
    act(() => {
      vi.advanceTimersByTime(TOAST_EXIT_MS + 50);
    });
    expect(alert.textContent).not.toContain('PATH_OUTSIDE_SANDBOX');
    expect(mockHookReturn.clearError).toHaveBeenCalledTimes(1);

    // The same error recurring after a dismiss shows a second toast (the cleared error is
    // observed as null first, then the identical text is emitted again).
    rerender(<App />);
    expect(screen.queryByRole('button', { name: /dismiss notification/i })).toBeNull();
    mockHookReturn.error = 'Transcription failed: PATH_OUTSIDE_SANDBOX - ...';
    rerender(<App />);
    expect(screen.getByRole('alert').textContent).toContain('PATH_OUTSIDE_SANDBOX');
    expect(screen.getByRole('button', { name: /dismiss notification/i })).toBeInTheDocument();
    expect(mockHookReturn.clearError).toHaveBeenCalledTimes(2);
  });
});
