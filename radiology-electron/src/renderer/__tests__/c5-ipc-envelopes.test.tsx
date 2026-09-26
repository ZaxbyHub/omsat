/**
 * Acceptance check C5 — trace 18-renderer-interaction-integrity (issue #18, F-057/PRR-025).
 *
 * Contract (AC5): main resolves IPC ERRORS as normal payload values
 * ({error: ...}, bare false) — every vocabulary consumer must check the
 * envelope BEFORE touching local state.
 *
 * RED signatures at base 1455042:
 *  - addVocabularyTerm resolving {error} — TrainingMode ignores the result:
 *    unconditionally clears the form, splices the transcript, and adds the
 *    local correction entry (test_failed_vocab_save_does_not_update_local_list).
 *  - getVocabularyTerms resolving {error} — `(result as any).corrections || {}`
 *    coerces the failure to an empty list and renders "0 correction(s)"
 *    instead of an error indication.
 *  - deleteVocabularyTerm resolving {error} — result-blind: the entry is
 *    removed from the local list even though nothing was deleted.
 *
 * Harness: REAL TrainingMode + REAL appStore, direct render (TrainingMode
 * reads the store; no App needed).
 */
import React from 'react';
import { test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import { TrainingMode } from '../src/components/TrainingMode';

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({
    transcript: '',
    isRecording: false,
    isProcessingChunk: false,
    settingsOpen: false,
    helpOpen: false,
    trainingModeEnabled: false,
    selectedDevice: null,
    alwaysOnTop: false,
    backendInfo: null,
    backendReady: false,
    backendStatus: { state: 'initializing', message: 'Initializing...' },
  });
  (window as any).electronAPI = {
    getVocabularyTerms: vi.fn(async () => ({ corrections: {} })),
    addVocabularyTerm: vi.fn(async () => undefined),
    deleteVocabularyTerm: vi.fn(async () => undefined),
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({ ready: true })),
    on: vi.fn(() => () => undefined),
    off: vi.fn(),
  };
});

test('test_failed_vocab_save_does_not_update_local_list', async () => {
  useAppStore.setState({ transcript: 'alpha beta', trainingModeEnabled: true });
  const addVocabularyTerm = vi.fn(async () => ({ error: 'Failed to save vocabulary' }));
  (window as any).electronAPI.addVocabularyTerm = addVocabularyTerm;

  render(<TrainingMode />);
  await waitFor(() =>
    expect((window as any).electronAPI.getVocabularyTerms).toHaveBeenCalledTimes(1)
  );

  // Click a transcript word, enter a correction, submit.
  fireEvent.click(screen.getByText('alpha'));
  const input = screen.getByPlaceholderText('Enter correct spelling...');
  fireEvent.change(input, { target: { value: 'ALPHA' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await waitFor(() => expect(addVocabularyTerm).toHaveBeenCalledTimes(1));
  // Let the post-IPC continuation (clear form / splice) settle.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

  // CONTRACT: the failure must be OBSERVABLE. A correct fix either (a)
  // renders an error surface (role=alert or error text), or (b) leaves the
  // work-in-progress untouched: form still open with the typed value,
  // transcript NOT spliced, correction NOT added locally.
  const bodyText = document.body.textContent || '';
  const errorVisible =
    screen.queryAllByRole('alert').length > 0 ||
    /failed|error|unable|not saved|could not save/i.test(bodyText);

  const inputAfter = screen.queryByPlaceholderText('Enter correct spelling...');
  const formIntact =
    !!inputAfter &&
    (inputAfter as HTMLInputElement).value === 'ALPHA' &&
    useAppStore.getState().transcript === 'alpha beta' &&
    !screen.queryByText('→ ALPHA');

  expect(
    errorVisible || formIntact,
    'C5: a failed addVocabularyTerm ({error} envelope) must be surfaced or leave the form/transcript/local list untouched — at base the form is cleared, the transcript is spliced to "ALPHA beta", and the correction is added locally despite the save failing (PRR-025)'
  ).toBe(true);
});

test('failed vocabulary load renders an error indication, not a zero count', async () => {
  useAppStore.setState({ transcript: 'alpha beta', trainingModeEnabled: true });
  (window as any).electronAPI.getVocabularyTerms = vi.fn(async () => ({ error: 'boom' }));

  render(<TrainingMode />);
  await waitFor(() =>
    expect((window as any).electronAPI.getVocabularyTerms).toHaveBeenCalledTimes(1)
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

  const bodyText = document.body.textContent || '';
  const errorVisible =
    screen.queryAllByRole('alert').length > 0 ||
    /failed|error|unable|could not load/i.test(bodyText);
  const zeroCountShown = /0 correction/.test(bodyText);

  expect(
    errorVisible && !zeroCountShown,
    'C5: getVocabularyTerms resolving {error} must render an error indication INSTEAD OF the "0 correction(s)" empty-state — the && rejects both the base coercion (error absent, count shown) and a render-nothing regression (review PRR-010)'
  ).toBe(true);
});

test('failed deleteVocabularyTerm keeps the entry in the list', async () => {
  useAppStore.setState({ transcript: 'alpha beta', trainingModeEnabled: true });
  (window as any).electronAPI.getVocabularyTerms = vi.fn(async () => ({
    corrections: { hello: 'hullo' },
  }));
  const deleteVocabularyTerm = vi.fn(async () => ({ error: 'delete failed' }));
  (window as any).electronAPI.deleteVocabularyTerm = deleteVocabularyTerm;

  render(<TrainingMode />);
  // Wait for the loaded correction entry to appear.
  await waitFor(() => expect(screen.queryByText('hello')).not.toBeNull());

  fireEvent.click(screen.getByTitle('Delete correction'));

  await waitFor(() => expect(deleteVocabularyTerm).toHaveBeenCalledTimes(1));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });

  expect(
    screen.queryByText('hello'),
    'C5: deleteVocabularyTerm resolving {error} must keep the correction in the local list — at base the entry is removed even though the backend reports the delete failed (F-057 result-blind delete)'
  ).not.toBeNull();
});
