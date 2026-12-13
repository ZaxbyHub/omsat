import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import { TrainingMode } from '../src/components/TrainingMode';

const api = () => (window as any).electronAPI as {
  getVocabularyTerms: ReturnType<typeof vi.fn>;
  addVocabularyTerm: ReturnType<typeof vi.fn>;
};

function selectSmall() {
  const candidates = screen.getAllByRole('button', { name: /small/i });
  fireEvent.click(candidates[candidates.length - 1]);
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({
    transcript: 'small finding',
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

describe('OMSAT #92 AC3: correction state follows the active session', () => {
  it('clears unsaved input and error when Training is exited and reopened', async () => {
    api().addVocabularyTerm.mockResolvedValueOnce({ error: 'disk unavailable' });
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    selectSmall();
    fireEvent.change(screen.getByRole('textbox', { name: /correct/i }), { target: { value: 'tiny' } });
    fireEvent.click(screen.getByRole('button', { name: /^remember$/i }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/failed|unable|error/i));
    expect(screen.getByRole('textbox', { name: /correct/i })).toHaveValue('tiny');

    act(() => useAppStore.getState().setTrainingModeEnabled(false));
    expect(screen.queryByRole('textbox', { name: /correct/i })).not.toBeInTheDocument();
    act(() => useAppStore.getState().setTrainingModeEnabled(true));

    expect(await screen.findByRole('heading', { name: /training mode/i })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /correct/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(useAppStore.getState().transcript).toBe('small finding');
  });

  it('clears a selected correction after a new session starts with the same term', async () => {
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    selectSmall();
    fireEvent.change(screen.getByRole('textbox', { name: /correct/i }), { target: { value: 'tiny' } });
    act(() => {
      useAppStore.getState().clearSession();
      useAppStore.getState().setTranscript('small fracture');
    });

    expect(useAppStore.getState().sessionEpoch).toBe(1);
    expect(screen.queryByRole('textbox', { name: /correct/i })).not.toBeInTheDocument();
    selectSmall();
    expect(screen.getByRole('textbox', { name: /correct/i })).toHaveValue('');
  });

  it('does not apply a delayed Remember result to a new note after the form is left', async () => {
    let finishSave!: (value: unknown) => void;
    const saved: Record<string, string> = {};
    api().getVocabularyTerms.mockImplementation(async () => ({ corrections: { ...saved } }));
    api().addVocabularyTerm.mockImplementation((spoken, correct) => new Promise((resolve) => {
      finishSave = value => {
        saved[spoken] = correct;
        resolve(value);
      };
    }));
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    selectSmall();
    fireEvent.change(screen.getByRole('textbox', { name: /correct/i }), { target: { value: 'tiny' } });
    fireEvent.click(screen.getByRole('button', { name: /^remember$/i }));
    await waitFor(() => expect(api().addVocabularyTerm).toHaveBeenCalledTimes(1));

    act(() => useAppStore.getState().setTrainingModeEnabled(false));
    act(() => {
      useAppStore.getState().clearSession();
      useAppStore.getState().setTranscript('small fracture');
      useAppStore.getState().setTrainingModeEnabled(true);
    });
    await act(async () => { finishSave(undefined); });

    expect(useAppStore.getState().transcript).toBe('small fracture');
    expect(screen.queryByRole('textbox', { name: /correct/i })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Delete correction for small' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(saved).toEqual({ small: 'tiny' });
  });
});
