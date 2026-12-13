import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import { TrainingMode } from '../src/components/TrainingMode';

const api = () => (window as any).electronAPI as {
  getVocabularyTerms: ReturnType<typeof vi.fn>;
  addVocabularyTerm: ReturnType<typeof vi.fn>;
};

function selectSecondSmall() {
  const matches = screen.getAllByRole('button', { name: /small/i });
  expect(matches.length).toBeGreaterThanOrEqual(2);
  fireEvent.click(matches[matches.length - 1]);
}

function enterCorrection(value: string) {
  fireEvent.change(screen.getByRole('textbox', { name: /correct/i }), {
    target: { value },
  });
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({
    transcript: 'Apex: small. Base: small.',
    sessionEpoch: 0,
    transcriptRevision: 0,
    trainingModeEnabled: true,
    isProcessingChunk: false,
    isRecording: false,
    recordingStatus: 'idle',
  });
  (window as any).electronAPI.getVocabularyTerms = vi.fn(async () => ({ corrections: {} }));
  (window as any).electronAPI.addVocabularyTerm = vi.fn(async () => undefined);
  (window as any).electronAPI.deleteVocabularyTerm = vi.fn(async () => true);
});

describe('OMSAT #92 AC1: correction conflict protection', () => {
  it('requires reselection before writing when an earlier duplicate is inserted before submit', async () => {
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    selectSecondSmall();
    enterCorrection('tiny');
    const remember = screen.getByRole('button', { name: /^remember$/i });
    act(() => {
      useAppStore.getState().setTranscript('Apex: small. Scar: small. Base: small.');
      remember.click();
    });

    expect(screen.getByRole('alert')).toHaveTextContent(/changed|conflict|select again|reselect/i);
    expect(api().addVocabularyTerm).not.toHaveBeenCalled();
    expect(useAppStore.getState().transcript).toBe('Apex: small. Scar: small. Base: small.');
  });

  it('does not splice an earlier duplicate when a pending Remember finishes after the transcript changes', async () => {
    let finishSave!: (value: unknown) => void;
    api().addVocabularyTerm.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    selectSecondSmall();
    enterCorrection('tiny');
    fireEvent.click(screen.getByRole('button', { name: /^remember$/i }));
    await waitFor(() => expect(api().addVocabularyTerm).toHaveBeenCalledTimes(1));
    expect(api().addVocabularyTerm).toHaveBeenCalledWith('small', 'tiny');

    act(() => useAppStore.getState().setTranscript('Apex: small. Scar: small. Base: small.'));
    await act(async () => { finishSave(undefined); });

    expect(useAppStore.getState().transcript).toBe('Apex: small. Scar: small. Base: small.');
    expect(screen.getByRole('alert')).toHaveTextContent(/saved.*future notes/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/select.*again/i);
    expect(screen.getByRole('button', { name: 'Delete correction for small' })).toBeInTheDocument();
  });

  it('reports a rejected save honestly when the note also changed', async () => {
    let rejectSave!: (reason: Error) => void;
    api().addVocabularyTerm.mockImplementation(() => new Promise((_, reject) => { rejectSave = reject; }));
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    selectSecondSmall();
    enterCorrection('tiny');
    fireEvent.click(screen.getByRole('button', { name: /^remember$/i }));
    await waitFor(() => expect(api().addVocabularyTerm).toHaveBeenCalledTimes(1));
    act(() => useAppStore.getState().setTranscript('Apex: small. Scar: small. Base: small.'));
    await act(async () => { rejectSave(new Error('disk unavailable')); });

    expect(useAppStore.getState().transcript).toBe('Apex: small. Scar: small. Base: small.');
    expect(screen.getByRole('alert')).toHaveTextContent(/failed to save/i);
    expect(screen.queryByRole('button', { name: 'Delete correction for small' })).not.toBeInTheDocument();
  });

  it('replaces only the chosen duplicate when its revision remains current', async () => {
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    selectSecondSmall();
    enterCorrection('tiny');
    fireEvent.click(screen.getByRole('button', { name: /^apply once$/i }));

    await waitFor(() => expect(useAppStore.getState().transcript).toBe('Apex: small. Base: tiny.'));
    expect(api().addVocabularyTerm).not.toHaveBeenCalled();
  });
});
