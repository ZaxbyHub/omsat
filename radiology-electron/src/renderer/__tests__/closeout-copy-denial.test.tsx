import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TranscriptionPanel } from '../src/components/TranscriptionPanel';
import { useAppStore } from '../src/stores/appStore';

const note = '所見: 5 mm\n  No interval change. Ω';
const originalExec = Object.getOwnPropertyDescriptor(document, 'execCommand');

beforeEach(() => {
  useAppStore.getState().clearSession();
  useAppStore.setState({ isRecording: false, recordingStatus: 'idle', isProcessingChunk: false });
  useAppStore.getState().setTranscript(note);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (originalExec) Object.defineProperty(document, 'execCommand', originalExec);
  else Reflect.deleteProperty(document, 'execCommand');
});

it.each(['false', 'throw'] as const)('keeps the note and offers recovery when fallback returns %s', async (failure) => {
  const writeText = vi.fn().mockRejectedValue(new Error('synthetic denial'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: vi.fn(() => { if (failure === 'throw') throw new Error('synthetic fallback denial'); return false; }),
  });
  render(<TranscriptionPanel />);
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });
  editor.focus();
  editor.setSelectionRange(1, 4);
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));

  expect(await screen.findByText(/(?:could not|failed|unable to).*copy/i)).toBeVisible();
  expect(screen.queryByText(/copied/i)).not.toBeInTheDocument();
  expect(editor.value).toBe(note);
  expect(document.querySelectorAll('textarea')).toHaveLength(1);
  expect(document.activeElement).toBe(editor);
  const selectAll = screen.getByRole('button', { name: /select all/i });
  selectAll.focus();
  expect(document.activeElement).toBe(selectAll);
  fireEvent.click(selectAll);
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe(0);
  expect(editor.selectionEnd).toBe(note.length);

  const retry = screen.getByRole('button', { name: /retry/i });
  retry.focus();
  expect(document.activeElement).toBe(retry);
  writeText.mockResolvedValueOnce(undefined);
  fireEvent.click(retry);
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(note));
  expect(await screen.findByText(/copied/i)).toBeVisible();
  expect(editor.value).toBe(note);
});

it('reports fallback success only after the exact text is written and restores focus', async () => {
  const writeText = vi.fn().mockRejectedValue(new Error('synthetic denial'));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  let fallbackValue = '';
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    value: vi.fn(() => {
      fallbackValue = (document.activeElement as HTMLTextAreaElement).value;
      return true;
    }),
  });
  render(<TranscriptionPanel />);
  const editor = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });
  editor.focus();
  editor.setSelectionRange(1, 4);
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(await screen.findByText(/copied/i)).toBeVisible();
  expect(fallbackValue).toBe(note);
  expect(editor.value).toBe(note);
  expect(document.querySelectorAll('textarea')).toHaveLength(1);
  expect(document.activeElement).toBe(editor);
  expect(editor.selectionStart).toBe(1);
  expect(editor.selectionEnd).toBe(4);
});
