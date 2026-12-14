import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TranscriptionPanel } from '../src/components/TranscriptionPanel';
import { ErrorBoundary } from '../src/components/common/ErrorBoundary';
import { useAppStore } from '../src/stores/appStore';

let writeText: ReturnType<typeof vi.fn>;
let originalClipboard: PropertyDescriptor | undefined;
let originalExecCommand: PropertyDescriptor | undefined;

beforeEach(() => {
  originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
  useAppStore.getState().clearSession();
  useAppStore.setState({ isRecording: false, recordingStatus: 'idle', isProcessingChunk: false });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
  if (originalExecCommand) Object.defineProperty(document, 'execCommand', originalExecCommand);
  else Reflect.deleteProperty(document, 'execCommand');
  useAppStore.getState().clearSession();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function installClipboard() {
  writeText = vi.fn();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

it('offers manual selection after a primary write stalls without starting a fallback write', async () => {
  vi.useFakeTimers();
  const pending = deferred<void>();
  installClipboard();
  writeText.mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
  const fallback = vi.fn(() => true);
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: fallback,
  });
  const note = '所見: 5 mm\n  No interval change. Ω';
  act(() => useAppStore.getState().setTranscript(note));
  render(<TranscriptionPanel />);

  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledWith(note);
  expect(screen.getByText(/copying/i)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(writeText).toHaveBeenCalledTimes(1);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });

  const selectAll = screen.getByRole('button', { name: /select all/i });
  expect(selectAll).toBeVisible();
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(fallback).not.toHaveBeenCalled();

  fireEvent.click(selectAll);
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });
  expect(editor.value).toBe(note);
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe(0);
  expect(editor.selectionEnd).toBe(note.length);
  expect(writeText).toHaveBeenCalledTimes(1);

  await act(async () => {
    pending.resolve(undefined);
    await pending.promise;
  });
});

it('reports when the latest queued copy becomes stale within the same session', async () => {
  const firstWrite = deferred<void>();
  installClipboard();
  writeText.mockImplementationOnce(() => firstWrite.promise).mockResolvedValue(undefined);
  act(() => useAppStore.getState().setTranscript('Revision A'));
  render(<TranscriptionPanel />);

  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenLastCalledWith('Revision A');

  act(() => useAppStore.getState().setTranscript('Revision B'));
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(writeText).toHaveBeenCalledTimes(1);

  const epoch = useAppStore.getState().sessionEpoch;
  act(() => useAppStore.getState().appendTranscript(' edited'));
  expect(useAppStore.getState().sessionEpoch).toBe(epoch);
  expect(screen.getByText(/note changed. copy again/i)).toBeVisible();

  await act(async () => {
    firstWrite.resolve(undefined);
    await firstWrite.promise;
  });

  expect(await screen.findByText(/note changed. copy again/i)).toBeVisible();
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/copied/i)).not.toBeInTheDocument();
});

it('blocks clipboard writes while an editor composition has an unresolved conflict', async () => {
  installClipboard();
  writeText.mockResolvedValue(undefined);
  act(() => useAppStore.getState().setTranscript('Opening finding.'));
  render(<TranscriptionPanel />);
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });

  fireEvent.compositionStart(editor);
  fireEvent.input(editor, {
    target: { value: 'Composed finding.' },
    data: 'Composed finding.',
    inputType: 'insertCompositionText',
    isComposing: true,
  });
  act(() => useAppStore.getState().setTranscript('Concurrent note update.'));
  await act(async () => {
    fireEvent.compositionEnd(editor, { data: 'Composed finding.' });
  });

  expect(screen.getByText(/note changed while you were composing/i)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(screen.getByText(/resolve.*composition|choose which version/i)).toBeVisible();
  expect(writeText).not.toHaveBeenCalled();
});

it('clears success after native copy following a settled app copy', async () => {
  installClipboard();
  writeText.mockResolvedValue(undefined);
  act(() => useAppStore.getState().setTranscript('Synthetic note with selected text.'));
  render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  expect(await screen.findByText(/copied to clipboard/i)).toBeVisible();

  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });
  editor.setSelectionRange(0, 9);
  expect(fireEvent.copy(editor)).toBe(true);
  expect(screen.queryByText(/copied to clipboard/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/pending.*replace/i)).not.toBeInTheDocument();
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledWith('Synthetic note with selected text.');
});

it('keeps a diagnostic copy behind a note write even after the note panel unmounts', async () => {
  const firstWrite = deferred<void>();
  let sink = '';
  installClipboard();
  writeText.mockImplementationOnce(async (text: string) => {
    await firstWrite.promise;
    sink = text;
  }).mockImplementation(async (text: string) => { sink = text; });

  const SyntheticFailure = () => { throw new Error('Synthetic diagnostic'); };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  act(() => useAppStore.getState().setTranscript('Earlier note'));
  const page = render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledWith('Earlier note');

  page.rerender(<ErrorBoundary><SyntheticFailure /></ErrorBoundary>);
  const initialStatus = screen.queryByRole('status')?.textContent;
  const copyError = screen.getByRole('button', { name: 'Copy Error' });
  fireEvent.click(copyError);
  fireEvent.click(copyError);
  const pendingStatus = screen.queryByRole('status')?.textContent;
  const writesWhilePending = writeText.mock.calls.length;
  const sinkWhilePending = sink;

  await act(async () => { firstWrite.resolve(undefined); });
  expect(initialStatus).toMatch(/pending app write can replace/i);
  expect(pendingStatus).toMatch(/copying error/i);
  expect(writesWhilePending).toBe(1);
  expect(sinkWhilePending).toBe('');
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(writeText).toHaveBeenLastCalledWith('Error: Synthetic diagnostic');
  expect(sink).toBe('Error: Synthetic diagnostic');
  expect(screen.getByRole('status')).toHaveTextContent(/error copied/i);
  expect(screen.getByRole('status')).not.toHaveTextContent(/pending app write|copying error/i);
});

it('reports when a diagnostic copy rejects and supports retry', async () => {
  installClipboard();
  writeText.mockRejectedValueOnce(new Error('Synthetic clipboard denial')).mockResolvedValue(undefined);
  const SyntheticFailure = () => { throw new Error('Synthetic diagnostic'); };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  render(<ErrorBoundary><SyntheticFailure /></ErrorBoundary>);
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  const copyError = screen.getByRole('button', { name: 'Copy Error' });
  fireEvent.click(copyError);
  expect(await screen.findByText(/could not copy the error/i)).toBeVisible();
  expect(screen.getByText('Error: Synthetic diagnostic')).toBeVisible();
  expect(screen.getByRole('status')).not.toHaveTextContent(/error copied|pending app write/i);
  fireEvent.click(copyError);
  expect(await screen.findByText('Error copied.')).toBeVisible();
  expect(writeText).toHaveBeenCalledTimes(2);
});

it('invalidates diagnostic confirmation on native copy', async () => {
  installClipboard();
  writeText.mockResolvedValue(undefined);
  const SyntheticFailure = () => { throw new Error('Synthetic diagnostic'); };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  render(<ErrorBoundary><SyntheticFailure /></ErrorBoundary>);
  fireEvent.click(screen.getByRole('button', { name: 'Copy Error' }));
  expect(await screen.findByText('Error copied.')).toBeVisible();

  // Static diagnostic text can route the native Copy event through the body.
  expect(fireEvent.copy(document.body)).toBe(true);
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  expect(writeText).toHaveBeenCalledTimes(1);
});

it('discards a queued diagnostic on native copy while keeping the pending warning', async () => {
  const noteWrite = deferred<void>();
  installClipboard();
  writeText.mockReturnValueOnce(noteWrite.promise).mockResolvedValue(undefined);
  act(() => useAppStore.getState().setTranscript('Synthetic note'));
  const page = render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const SyntheticFailure = () => { throw new Error('Synthetic diagnostic'); };
  page.rerender(<ErrorBoundary><SyntheticFailure /></ErrorBoundary>);
  fireEvent.click(screen.getByRole('button', { name: 'Copy Error' }));
  const wasAllowed = fireEvent.copy(document.body);
  const pendingStatus = screen.getByRole('status').textContent;

  await act(async () => { noteWrite.resolve(undefined); });
  expect(wasAllowed).toBe(true);
  expect(pendingStatus).toMatch(/pending app write can replace/i);
  expect(pendingStatus).not.toMatch(/copying error/i);
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
});

it.each(['edit', 'same-text new session'] as const)('warns that a delayed app write can replace manual text after %s', async (kind) => {
  vi.useFakeTimers();
  const oldWrite = deferred<void>();
  installClipboard();
  writeText.mockReturnValue(oldWrite.promise);
  act(() => useAppStore.getState().setTranscript('Original text'));
  render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  expect(writeText).toHaveBeenCalledWith('Original text');

  act(() => {
    if (kind === 'same-text new session') useAppStore.getState().clearSession();
    useAppStore.getState().setTranscript(kind === 'edit' ? 'Current text' : 'Original text');
  });
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  const warning = /pending.*replace.*copy manually/i;
  expect(screen.getByText(warning)).toBeVisible();
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });
  fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
  expect(editor.selectionEnd).toBe(editor.value.length);
  expect(fireEvent.copy(editor)).toBe(true);
  expect(screen.getByText(warning)).toBeVisible();
  expect(writeText).toHaveBeenCalledTimes(1);

  await act(async () => { oldWrite.resolve(undefined); });
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  expect(screen.queryByText(/copied to clipboard/i)).not.toBeInTheDocument();
});

it('warns on ordinary native copy without blocking it while an app write is pending', async () => {
  const pending = deferred<void>();
  installClipboard();
  writeText.mockReturnValue(pending.promise);
  act(() => useAppStore.getState().setTranscript('Original text'));
  render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  const editor = screen.getByRole('textbox', { name: 'Transcript' });
  expect(screen.queryByText(/replace.*copy manually/i)).not.toBeInTheDocument();
  expect(fireEvent.copy(editor)).toBe(true);
  expect(screen.getByText(/replace.*copy manually/i)).toBeVisible();
  await act(async () => { pending.resolve(undefined); });
  expect(screen.queryByText(/replace.*copy manually/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/copied to clipboard/i)).not.toBeInTheDocument();
});

it('invalidates a pending write when visible IME editing starts before the store revision changes', async () => {
  const pending = deferred<void>();
  installClipboard();
  writeText.mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
  act(() => useAppStore.getState().setTranscript('Original text'));
  render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
  const editor = screen.getByRole('textbox', { name: 'Transcript' });
  const originalRevision = useAppStore.getState().transcriptRevision;
  fireEvent.compositionStart(editor);
  fireEvent.input(editor, {
    target: { value: 'Composed text' },
    inputType: 'insertCompositionText',
    isComposing: true,
  });
  expect(editor).toHaveValue('Composed text');
  expect(useAppStore.getState().transcriptRevision).toBe(originalRevision);

  await act(async () => { pending.resolve(undefined); });
  expect(screen.queryByText(/copied to clipboard/i)).not.toBeInTheDocument();
  expect(writeText).toHaveBeenCalledTimes(1);

  await act(async () => { fireEvent.compositionEnd(editor, { data: 'Composed text' }); });
  expect(useAppStore.getState().transcript).toBe('Composed text');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })); });
  expect(writeText).toHaveBeenLastCalledWith('Composed text');
  expect(screen.getByText(/copied to clipboard/i)).toBeVisible();
});
