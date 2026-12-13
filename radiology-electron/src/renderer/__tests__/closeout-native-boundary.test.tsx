import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import App from '../src/App';
import { useAppStore } from '../src/stores/appStore';

vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));

it('keeps a pending finalization and rejects its stale native confirmation', async () => {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { enumerateDevices: vi.fn(async () => []), addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
  let request!: (id: number) => void;
  const reply = vi.fn(async () => ({ success: true }));
  Object.assign(window.electronAPI, {
    onWindowCloseRequested: (handler: (id: number) => void) => { request = handler; return vi.fn(); },
    completeWindowClose: reply,
    getBackendInfo: vi.fn(async () => ({ runtime: 'test', device: 'CPU', model: 'test', ready: true })),
    on: vi.fn(() => vi.fn()),
  });
  useAppStore.setState({
    transcript: 'Original note',
    draftText: '',
    backendReady: true,
    recordingStatus: 'stopping',
    isProcessingChunk: true,
    isRecording: true,
  });
  render(<App />);
  await act(async () => { await Promise.resolve(); });
  act(() => request(21));
  fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
  expect(reply).toHaveBeenCalledWith(21, false);
  expect(useAppStore.getState().recordingStatus).toBe('stopping');
  expect(useAppStore.getState().transcript).toBe('Original note');

  act(() => request(22));
  const oldConfirmation = screen.getByRole('button', { name: 'Discard' });
  act(() => useAppStore.getState().appendTranscript('Final window'));
  fireEvent.click(oldConfirmation);
  expect(reply.mock.calls).toEqual([[21, false], [22, false]]);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(useAppStore.getState().transcript).toBe('Original note Final window');
});

it('requires native close confirmation for visible composition in an otherwise empty note', async () => {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { enumerateDevices: vi.fn(async () => []), addEventListener: vi.fn(), removeEventListener: vi.fn() },
  });
  let request!: (id: number) => void;
  const reply = vi.fn(async () => ({ success: true }));
  Object.assign(window.electronAPI, {
    onWindowCloseRequested: (handler: (id: number) => void) => { request = handler; return vi.fn(); },
    completeWindowClose: reply,
    getBackendInfo: vi.fn(async () => ({ runtime: 'test', device: 'CPU', model: 'test', ready: true })),
    on: vi.fn(() => vi.fn()),
  });
  const store = useAppStore.getState();
  store.setRecording(false);
  store.setProcessingChunk(false);
  store.setTrainingModeEnabled(false);
  store.clearSession();
  render(<App />);
  await act(async () => { await Promise.resolve(); });
  const note = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });
  note.focus();
  fireEvent.compositionStart(note);
  fireEvent.input(note, {
    target: { value: '所見' }, data: '所見', inputType: 'insertCompositionText', isComposing: true,
  });

  expect(useAppStore.getState().transcript).toBe('');
  act(() => request(24));
  expect(reply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
  expect(reply).toHaveBeenCalledWith(24, false);
  expect(note.value).toBe('所見');
  expect(useAppStore.getState().transcript).toBe('所見');
});
