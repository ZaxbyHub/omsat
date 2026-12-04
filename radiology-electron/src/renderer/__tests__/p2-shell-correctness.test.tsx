/**
 * Issue #74 (Workstream P, PR 2): shell correctness.
 *
 * Mounts the REAL App with the REAL store, shortcuts hook and SettingsPanel.
 * Only the recorder hook (a browser-media seam) and window.electronAPI are
 * stubbed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, act, screen, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';

const mockRecorder = {
  startRecording: vi.fn(async () => undefined),
  stopRecording: vi.fn(async () => undefined),
  isRecording: false,
  audioLevel: 0,
  error: null,
  clearError: vi.fn(),
};

vi.mock('../src/hooks/useAudioRecorder', () => ({
  useAudioRecorder: () => mockRecorder,
}));

import App from '../src/App';

type Listener = (event: unknown, ...args: unknown[]) => void;

const READY_INFO = { runtime: 'R', device: 'CPU', model: 'M', ready: true, status: 'ready', message: 'Ready' };
const LOADING_INFO = { runtime: 'R', device: 'CPU', model: 'M', ready: false, status: 'loading', message: 'Loading' };

/**
 * electronAPI whose `on` behaves like a contextBridge-proxied function: every
 * call wraps the callback in a FRESH wrapper registered on a fake emitter,
 * and returns an unsubscribe removing exactly that wrapper. `off` removes by
 * callback identity, which never matches a wrapper (the old preload off()).
 */
function installElectronAPI(overrides: Record<string, unknown> = {}) {
  const emitter = new Map<string, Set<Listener>>();
  const count = () => [...emitter.values()].reduce((n, set) => n + set.size, 0);
  const emit = (channel: string, payload: unknown) => {
    for (const wrapper of [...(emitter.get(channel) ?? [])]) wrapper({}, payload);
  };
  const api = {
    getBackendInfo: vi.fn(async () => LOADING_INFO),
    on: vi.fn((channel: string, callback: Listener) => {
      const wrapper: Listener = (...args) => callback(...args);
      if (!emitter.has(channel)) emitter.set(channel, new Set());
      emitter.get(channel)!.add(wrapper);
      return () => {
        emitter.get(channel)?.delete(wrapper);
      };
    }),
    off: vi.fn((channel: string, callback: Listener) => {
      emitter.get(channel)?.delete(callback);
    }),
    restartBackend: vi.fn(async () => ({ success: true })),
    setAlwaysOnTop: vi.fn(async () => ({ success: true })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => ({ success: true })),
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    getVocabularyTerms: vi.fn(async () => ({ corrections: {} })),
    ...overrides,
  };
  (window as any).electronAPI = api;
  return { api, emit, count };
}

function installMediaDevices(): void {
  (navigator as any).mediaDevices = {
    getUserMedia: vi.fn(async () => ({ getTracks: () => [] })),
    enumerateDevices: vi.fn(async () => []),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

function resetStore(overrides: Record<string, unknown> = {}): void {
  useAppStore.setState({
    transcript: '',
    isRecording: false,
    settingsOpen: false,
    helpOpen: false,
    trainingModeEnabled: false,
    selectedDevice: null,
    backendInfo: null,
    backendReady: true,
    backendStatus: { state: 'ready', message: 'Ready' },
    backendProgress: null,
    ...overrides,
  });
}

const pressSpace = async () => {
  await act(async () => {
    fireEvent.keyDown(document.body, { code: 'Space', key: ' ' });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

describe('Issue #74: shell correctness', () => {
  beforeEach(() => {
    localStorage.clear();
    mockRecorder.startRecording.mockClear();
    mockRecorder.stopRecording.mockClear();
    resetStore();
    installMediaDevices();
  });

  it('space cannot start a recording the button refuses', async () => {
    // Case 1: engine not ready.
    installElectronAPI({ getBackendInfo: vi.fn(async () => LOADING_INFO) });
    resetStore({ backendReady: false, backendStatus: { state: 'loading', message: 'Loading' } });
    const first = render(<App />);
    await pressSpace();
    expect(mockRecorder.startRecording).not.toHaveBeenCalled();
    expect(useAppStore.getState().isRecording).toBe(false);
    expect(useAppStore.getState().recordingStatus).toBe('idle');
    first.unmount();

    // Case 2: engine ready but Training Mode is on.
    installElectronAPI({ getBackendInfo: vi.fn(async () => READY_INFO) });
    resetStore({ backendReady: true, trainingModeEnabled: true });
    render(<App />);
    await pressSpace();
    expect(mockRecorder.startRecording).not.toHaveBeenCalled();
    expect(useAppStore.getState().isRecording).toBe(false);
    expect(useAppStore.getState().recordingStatus).toBe('idle');
  });

  it('space still stops an active recording', async () => {
    installElectronAPI({ getBackendInfo: vi.fn(async () => READY_INFO) });
    resetStore({ backendReady: true });
    render(<App />);
    act(() => {
      useAppStore.getState().setRecording(true);
    });
    // Training Mode is turned on, and the engine drops, while recording.
    act(() => {
      useAppStore.getState().setTrainingModeEnabled(true);
      useAppStore.getState().setBackendReady(false);
    });

    await pressSpace();
    expect(mockRecorder.stopRecording).toHaveBeenCalledTimes(1);
    expect(mockRecorder.startRecording).not.toHaveBeenCalled();
  });

  it('app subscriptions are released on unmount', async () => {
    const { emit, count } = installElectronAPI();
    resetStore({ backendReady: false, backendStatus: { state: 'initializing', message: 'Initializing...' } });
    const view = render(<App />);
    await act(async () => {
      await Promise.resolve();
    });

    // Sanity: while mounted both App subscriptions are live and reach the store.
    expect(count()).toBe(2);
    act(() => emit('backend-progress', { percent: 10, message: 'mounted' }));
    expect(useAppStore.getState().backendProgress).toEqual({ percent: 10, message: 'mounted' });

    view.unmount();
    expect(count()).toBe(0);

    const before = useAppStore.getState();
    act(() => {
      emit('backend-status', { status: 'ready', message: 'late' });
      emit('backend-progress', { percent: 99, message: 'late' });
    });
    const after = useAppStore.getState();
    expect(after.backendReady).toBe(before.backendReady);
    expect(after.backendReady).toBe(false);
    expect(after.backendStatus).toEqual(before.backendStatus);
    expect(after.backendProgress).toEqual({ percent: 10, message: 'mounted' });
  });

  it('settings offers restart engine while ready', async () => {
    let finish: (value: unknown) => void = () => undefined;
    const restartBackend = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    installElectronAPI({ restartBackend, getBackendInfo: vi.fn(async () => READY_INFO) });
    resetStore({ backendReady: true, settingsOpen: true });
    render(<App />);

    expect(screen.getByRole('heading', { level: 3, name: 'Engine' })).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Restart engine' });
    expect(button).not.toBeDisabled();

    fireEvent.click(button);
    expect(restartBackend).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(button).toBeDisabled());
    fireEvent.click(button); // ignored while in flight
    expect(restartBackend).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish({ success: true });
    });
    await waitFor(() => expect(button).not.toBeDisabled());
    const outcome = screen.getAllByRole('status').find((el) => /Engine restart/.test(el.textContent ?? ''));
    expect(outcome?.textContent).toMatch(/Engine restart started/);
  });

  it('restart engine is disabled while recording', async () => {
    installElectronAPI({ getBackendInfo: vi.fn(async () => READY_INFO) });
    resetStore({ backendReady: true, settingsOpen: true });
    render(<App />);
    const button = screen.getByRole('button', { name: 'Restart engine' });
    expect(button).not.toBeDisabled();
    expect(screen.queryByText(/Stop the recording to restart the engine/)).not.toBeInTheDocument();

    for (const state of [
      { isRecording: true, recordingStatus: 'recording' },
      { isRecording: false, recordingStatus: 'starting' },
      { isRecording: true, recordingStatus: 'stopping' },
    ]) {
      act(() => useAppStore.setState(state as Record<string, unknown>));
      expect(button).toBeDisabled();
      expect(screen.getByText(/Stop the recording to restart the engine/)).toBeInTheDocument();
    }

    act(() => useAppStore.setState({ isRecording: false, recordingStatus: 'idle' }));
    expect(button).not.toBeDisabled();

    // The recovery control stays available while the engine is loading or failed.
    act(() => useAppStore.setState({ backendReady: false, backendStatus: { state: 'error', message: 'boom' } }));
    expect(button).not.toBeDisabled();
  });

  it('restart engine closes the start gate until the engine is ready again', async () => {
    let finish: (value: unknown) => void = () => undefined;
    const restartBackend = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { emit } = installElectronAPI({ restartBackend, getBackendInfo: vi.fn(async () => READY_INFO) });
    resetStore({ backendReady: true, settingsOpen: true });
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(useAppStore.getState().backendReady).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Restart engine' }));
    // Closed immediately, before main emits 'loading'.
    expect(useAppStore.getState().backendReady).toBe(false);
    expect(useAppStore.getState().backendStatus).toEqual({ state: 'loading', message: 'Restarting engine...' });

    await pressSpace();
    expect(mockRecorder.startRecording).not.toHaveBeenCalled();
    expect(useAppStore.getState().isRecording).toBe(false);

    await act(async () => {
      finish({ success: true });
    });
    // Resolving the invoke does not reopen the gate; only a ready event does.
    expect(useAppStore.getState().backendReady).toBe(false);
    await pressSpace();
    expect(mockRecorder.startRecording).not.toHaveBeenCalled();

    act(() => emit('backend-status', { status: 'ready', message: 'Ready' }));
    expect(useAppStore.getState().backendReady).toBe(true);
  });

  it('a failed restart restores the engine state from getBackendInfo', async () => {
    const restartBackend = vi.fn(async () => ({ success: false, error: 'RESTART_FAILED', message: 'nope' }));
    installElectronAPI({ restartBackend, getBackendInfo: vi.fn(async () => READY_INFO) });
    resetStore({ backendReady: true, settingsOpen: true });
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restart engine' }));
    await waitFor(() => expect(screen.getByText(/Engine restart failed: nope/)).toBeInTheDocument());
    await waitFor(() => expect(useAppStore.getState().backendReady).toBe(true));
    expect(useAppStore.getState().backendStatus).toEqual({ state: 'ready', message: 'Ready' });
  });

  it('a failed restart with the engine not ready shows the error state, not a spinner', async () => {
    const getBackendInfo = vi
      .fn()
      .mockResolvedValueOnce(READY_INFO)
      .mockResolvedValue(LOADING_INFO);
    const restartBackend = vi.fn(async () => ({ success: false, error: 'RESTART_FAILED', message: 'spawn failed' }));
    installElectronAPI({ restartBackend, getBackendInfo });
    resetStore({ backendReady: true, settingsOpen: true });
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restart engine' }));
    await waitFor(() => expect(useAppStore.getState().backendStatus.state).toBe('error'));
    expect(useAppStore.getState().backendReady).toBe(false);
    expect(useAppStore.getState().backendStatus.message).toBe('Engine restart failed: Loading');
    // The loading screen's error state offers Retry.
    expect(screen.getByRole('button', { name: 'Retry starting backend service' })).toBeInTheDocument();
  });

  it('a failed restart whose engine-info reply is itself an IPC failure shows the error state', async () => {
    const getBackendInfo = vi
      .fn()
      .mockResolvedValueOnce(READY_INFO)
      // A failure envelope never counts as ready, even if it carried the flag,
      // and its message is not presented as engine detail.
      .mockResolvedValue({ error: 'IPC_X', code: 'IPC_X', message: 'envelope detail', ready: true });
    const restartBackend = vi.fn(async () => ({ success: false, error: 'RESTART_FAILED', message: 'spawn failed' }));
    installElectronAPI({ restartBackend, getBackendInfo });
    resetStore({ backendReady: true, settingsOpen: true });
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restart engine' }));
    await waitFor(() => expect(useAppStore.getState().backendStatus.state).toBe('error'));
    expect(useAppStore.getState().backendReady).toBe(false);
    expect(useAppStore.getState().backendStatus.message).toBe('Engine restart failed');
  });

  it('a restart that fails with unreadable engine info leaves the engine not ready', async () => {
    const getBackendInfo = vi
      .fn()
      .mockResolvedValueOnce(READY_INFO)
      .mockRejectedValue(new Error('ipc down'));
    installElectronAPI({ restartBackend: vi.fn(async () => { throw new Error('boom'); }), getBackendInfo });
    resetStore({ backendReady: true, settingsOpen: true });
    render(<App />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restart engine' }));
    await waitFor(() => expect(screen.getByText(/Engine restart failed: boom/)).toBeInTheDocument());
    await waitFor(() => expect(useAppStore.getState().backendStatus.state).toBe('error'));
    expect(useAppStore.getState().backendReady).toBe(false);
  });
});
