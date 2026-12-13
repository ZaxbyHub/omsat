import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import { TrainingMode } from '../src/components/TrainingMode';

const api = () => (window as any).electronAPI as {
  getVocabularyTerms: ReturnType<typeof vi.fn>;
  addVocabularyTerm: ReturnType<typeof vi.fn>;
  deleteVocabularyTerm: ReturnType<typeof vi.fn>;
};

function tokenButtons(): HTMLButtonElement[] {
  return screen.getAllByRole('button').filter((button) => button.hasAttribute('aria-pressed')) as HTMLButtonElement[];
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({
    transcript: 'Mass, then mass.',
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

describe('OMSAT #92 AC2: keyboard correction and future rule scope', () => {
  it('selects a token from the single keyboard stop, supports cancel and Apply once without saving', async () => {
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    const tokens = tokenButtons();
    expect(tokens).toHaveLength(3);
    expect(tokens.filter((token) => token.tabIndex === 0)).toHaveLength(1);

    tokens[0].focus();
    fireEvent.keyDown(tokens[0], { key: 'End' });
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    const field = screen.getByRole('textbox', { name: /correct/i });
    expect(field).toBeInTheDocument();
    expect(document.activeElement).toBe(field);

    fireEvent.change(field, { target: { value: 'tiny' } });
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('textbox', { name: /correct/i })).not.toBeInTheDocument();
    expect(api().addVocabularyTerm).not.toHaveBeenCalled();
    expect(tokenButtons().filter((token) => token.tabIndex === 0)).toHaveLength(1);
    expect(document.activeElement).toBe(tokens[tokens.length - 1]);

    const lastToken = tokenButtons()[tokenButtons().length - 1];
    lastToken.focus();
    fireEvent.keyDown(lastToken, { key: 'Enter' });
    fireEvent.change(screen.getByRole('textbox', { name: /correct/i }), { target: { value: 'tiny' } });
    fireEvent.click(screen.getByRole('button', { name: /^apply once$/i }));

    await waitFor(() => expect(useAppStore.getState().transcript).toBe('Mass, then tiny.'));
    expect(api().addVocabularyTerm).not.toHaveBeenCalled();
  });

  it('previews the normalized future-note rule before Remember and retains it until deletion', async () => {
    const saved: Record<string, string> = {};
    api().getVocabularyTerms.mockImplementation(async () => ({ corrections: { ...saved } }));
    api().addVocabularyTerm.mockImplementation(async (spoken: string, correct: string) => {
      saved[spoken] = correct;
      return undefined;
    });
    api().deleteVocabularyTerm.mockImplementation(async (spoken: string) => {
      delete saved[spoken];
      return true;
    });
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    const tokens = tokenButtons();
    tokens[tokens.length - 1].focus();
    fireEvent.keyDown(tokens[tokens.length - 1], { key: 'Enter' });
    fireEvent.change(screen.getByRole('textbox', { name: /correct/i }), { target: { value: 'nodule' } });

    const preview = screen.getByRole('region', { name: 'Future rule preview' });
    expect(preview).toHaveTextContent(/mass.*nodule.*future notes/i);
    expect(api().addVocabularyTerm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^remember$/i }));
    await waitFor(() => expect(api().addVocabularyTerm).toHaveBeenCalledWith('mass', 'nodule'));
    await waitFor(() => expect(screen.getByText('→ nodule')).toBeInTheDocument());
    expect(saved).toEqual({ mass: 'nodule' });

    fireEvent.click(screen.getByRole('button', { name: /delete correction for mass/i }));
    await waitFor(() => expect(api().deleteVocabularyTerm).toHaveBeenCalledWith('mass'));
    expect(saved).toEqual({});
    expect(screen.queryByText('→ nodule')).not.toBeInTheDocument();
  });

  it('keeps the entered mapping after a failed Remember so the user can retry', async () => {
    api().addVocabularyTerm
      .mockImplementationOnce(async () => ({ error: 'disk unavailable' }))
      .mockImplementationOnce(async () => undefined);
    render(<TrainingMode />);
    await waitFor(() => expect(api().getVocabularyTerms).toHaveBeenCalledTimes(1));

    const tokens = tokenButtons();
    tokens[tokens.length - 1].focus();
    fireEvent.keyDown(tokens[tokens.length - 1], { key: 'Enter' });
    fireEvent.change(screen.getByRole('textbox', { name: /correct/i }), { target: { value: 'nodule' } });
    fireEvent.click(screen.getByRole('button', { name: /^remember$/i }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/failed|unable|error/i));
    expect(screen.getByRole('textbox', { name: /correct/i })).toHaveValue('nodule');
    expect(useAppStore.getState().transcript).toBe('Mass, then mass.');
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: /correct/i }));

    fireEvent.click(screen.getByRole('button', { name: /^remember$/i }));
    await waitFor(() => expect(api().addVocabularyTerm).toHaveBeenCalledTimes(2));
    expect(api().addVocabularyTerm).toHaveBeenLastCalledWith('mass', 'nodule');
  });
});
