import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { TranscriptionPanel } from '../src/components/TranscriptionPanel';
import { useAppStore } from '../src/stores/appStore';

const state = useAppStore.getState;

beforeEach(() => state().clearSession());

function openNote(text: string) {
  state().setTranscript(text);
  render(<TranscriptionPanel />);
  return screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });
}

function compose(textarea: HTMLTextAreaElement, value: string, data: string) {
  fireEvent.input(textarea, { target: { value }, data, inputType: 'insertCompositionText', isComposing: true });
}

it('leaves the browser composition alone while speech arrives and commits the composed text once', async () => {
  const textarea = openNote('Opening finding.');
  textarea.focus();
  textarea.setSelectionRange(0, 7);
  fireEvent.compositionStart(textarea);
  compose(textarea, '所 finding.', '所');

  act(() => state().appendTranscript('Another line.'));
  expect(textarea.value).toBe('所 finding.');
  compose(textarea, '所見 finding.', '所見');
  await act(async () => { fireEvent.compositionEnd(textarea, { data: '所見' }); });

  expect(state().transcript).toBe('所見 finding. Another line.');
  expect(textarea.value).toBe(state().transcript);
  expect(document.activeElement).toBe(textarea);
});

it('retains composed text and the recorder punctuation across a seam', async () => {
  const textarea = openNote('Initial,');
  textarea.focus();
  textarea.setSelectionRange(7, 7);
  fireEvent.compositionStart(textarea);
  compose(textarea, 'Initial所見,', '所見');
  act(() => state().appendTranscript('. Final.'));
  await act(async () => { fireEvent.compositionEnd(textarea, { data: '所見' }); });

  expect(textarea.value).toBe('Initial所見. Final.');
  expect(state().transcript).toBe(textarea.value);
});

it('follows a collapsed caret already at the end, while an earlier caret stays in place', () => {
  const textarea = openNote('First observation.');
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  act(() => state().appendTranscript('Second observation.'));
  expect(textarea.selectionStart).toBe(textarea.value.length);
  expect(textarea.selectionEnd).toBe(textarea.value.length);

  textarea.setSelectionRange(5, 5);
  act(() => state().appendTranscript('Third observation.'));
  expect(textarea.selectionStart).toBe(5);
  expect(textarea.selectionEnd).toBe(5);
});

it('discards a previous note composition and its selection when the session changes', async () => {
  const previous = openNote('Old note.');
  previous.focus();
  previous.setSelectionRange(1, 3, 'backward');
  fireEvent.compositionStart(previous);
  compose(previous, 'O古 note.', '古');

  act(() => {
    state().clearSession();
    state().setTranscript('New note.');
  });
  await act(async () => { fireEvent.compositionEnd(previous, { data: '古' }); });

  const current = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Transcript' });
  expect(state().transcript).toBe('New note.');
  expect(current.value).toBe('New note.');
  expect(current.selectionDirection).not.toBe('backward');
  expect(current.selectionStart).toBe(current.selectionEnd);
});
