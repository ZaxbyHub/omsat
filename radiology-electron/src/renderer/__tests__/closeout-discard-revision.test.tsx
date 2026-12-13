import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import App from '../src/App';
import { useAppStore } from '../src/stores/appStore';

vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));

beforeEach(() => {
  useAppStore.setState({
    transcript: 'Do not clear.', draftText: '', isRecording: false,
    recordingStatus: 'idle', isProcessingChunk: false, settingsOpen: false,
    helpOpen: false, trainingModeEnabled: false, sessionEpoch: 0,
    backendReady: true, backendStatus: { state: 'ready', message: 'Ready' },
    clearArmed: false,
  });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    enumerateDevices: vi.fn(async () => []), addEventListener: vi.fn(), removeEventListener: vi.fn(),
  } });
  Object.assign(window.electronAPI, {
    getBackendInfo: vi.fn(async () => ({ runtime: 'test', device: 'CPU', model: 'test', ready: true })),
    getVocabularyTerms: vi.fn(async () => ({ corrections: {} })),
    on: vi.fn(() => () => undefined),
  });
});

function requestDiscard() {
  fireEvent.click(screen.getByRole('button', { name: /new session/i }));
  return screen.getByRole('dialog');
}

describe('discard requests follow the current note revision', () => {
  const mutations = [
    ['edit', () => useAppStore.getState().setTranscript('Do not clear. New details.')],
    ['speech append', () => useAppStore.getState().appendTranscript('New speech.')],
    ['capture start', () => useAppStore.getState().setRecording(true)],
    ['capture transition', () => useAppStore.getState().setRecordingStatus('starting')],
    ['mode change', () => useAppStore.getState().setTrainingModeEnabled(true)],
    ['new session with identical text', () => {
      useAppStore.getState().clearSession();
      useAppStore.getState().setTranscript('Do not clear.');
    }],
  ] as const;

  it.each(mutations)('revokes a pending discard after %s', async (_name, mutate) => {
    render(<App />);
    await act(async () => { await Promise.resolve(); });
    const dialog = requestDiscard();
    const staleDiscard = within(dialog).getByRole('button', { name: /discard/i });
    act(mutate);
    const current = useAppStore.getState().transcript;
    const epoch = useAppStore.getState().sessionEpoch;
    fireEvent.click(staleDiscard);
    expect(useAppStore.getState().transcript).toBe(current);
    expect(useAppStore.getState().sessionEpoch).toBe(epoch);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('ignores a detached previous confirmation after a newer request', async () => {
    render(<App />);
    await act(async () => { await Promise.resolve(); });
    const oldDialog = requestDiscard();
    const oldDiscard = within(oldDialog).getByRole('button', { name: /discard/i });
    fireEvent.click(within(oldDialog).getByRole('button', { name: /keep/i }));
    requestDiscard();
    fireEvent.click(oldDiscard);
    expect(useAppStore.getState().transcript).toBe('Do not clear.');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /discard/i }));
    expect(useAppStore.getState().transcript).toBe('');
  });
});
