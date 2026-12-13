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

describe('discard confirmation visibility and focus', () => {
  it('keeps covered controls and repeated Escape from clearing text in Training', async () => {
    render(<App />);
    await act(async () => { await Promise.resolve(); });
    act(() => useAppStore.getState().setTrainingModeEnabled(true));

    const covered = screen.queryByRole('button', { name: /new session/i });
    if (covered) {
      expect(covered.closest('[inert], [aria-hidden="true"]')).not.toBeNull();
    }
    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
    expect(useAppStore.getState().transcript).toBe('Do not clear.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('requires an explicit visible Discard choice and focuses Keep', async () => {
    render(<App />);
    await act(async () => { await Promise.resolve(); });
    const before = useAppStore.getState().sessionEpoch;
    const dialog = requestDiscard();
    const keep = within(dialog).getByRole('button', { name: /keep/i });
    const discard = within(dialog).getByRole('button', { name: /discard/i });
    expect(keep).toHaveFocus();
    fireEvent.keyDown(keep, { key: 'Enter', code: 'Enter', repeat: true });
    expect(useAppStore.getState().transcript).toBe('Do not clear.');
    fireEvent.click(keep);
    expect(useAppStore.getState().transcript).toBe('Do not clear.');
    expect(useAppStore.getState().sessionEpoch).toBe(before);

    const second = requestDiscard();
    fireEvent.click(within(second).getByRole('button', { name: /discard/i }));
    expect(useAppStore.getState().transcript).toBe('');
    expect(useAppStore.getState().sessionEpoch).toBe(before + 1);
    expect(discard).not.toBeInTheDocument();
  });
});
