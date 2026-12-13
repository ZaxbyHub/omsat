/**
 * C8 regression coverage after Workstream S2 (#92).
 * A revision change requires reselection even if the same ordinal still
 * exists. Empty-list alignment and memoized splitting remain coverage floors.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import { TrainingMode } from '../src/components/TrainingMode';

describe('C8 (AC8): TrainingMode mutation-safe splice, empty-state alignment, memoized split', () => {
  beforeEach(() => {
    useAppStore.setState({
      transcript: '',
      trainingModeEnabled: false,
      isProcessingChunk: false,
      isRecording: false,
      settingsOpen: false,
      helpOpen: false,
      selectedDevice: null,
    });
    (window as any).electronAPI.getVocabularyTerms = vi.fn(async () => ({ corrections: {} }));
    (window as any).electronAPI.addVocabularyTerm = vi.fn(async () => undefined);
    (window as any).electronAPI.deleteVocabularyTerm = vi.fn(async () => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('C8: splice — an intervening revision requires reselection before Apply once', async () => {
    useAppStore.setState({ transcript: 'alpha beta gamma alpha', trainingModeEnabled: true });
    render(<TrainingMode />);
    await waitFor(() =>
      expect((window as any).electronAPI.getVocabularyTerms).toHaveBeenCalledTimes(1)
    );

    // Click the SECOND 'alpha' word span (occurrence ordinal 2).
    const alphas = screen.getAllByText('alpha');
    expect(alphas).toHaveLength(2);
    fireEvent.click(alphas[1]);

    // The selected occurrence still exists, but it now belongs to a new revision.
    act(() => {
      useAppStore.getState().setTranscript('alpha gamma alpha delta');
    });

    fireEvent.change(screen.getByPlaceholderText('Enter correct spelling...'), {
      target: { value: 'ALPHA2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply once' }));

    expect(
      useAppStore.getState().transcript,
      'C8: applying to an earlier revision must not retarget an ordinal occurrence'
    ).toBe('alpha gamma alpha delta');
    expect(
      (window as any).electronAPI.addVocabularyTerm,
      'C8: Apply once must not persist a vocabulary mapping'
    ).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/changed|conflict|select again|reselect/i);
  });

  it('keeps Training open until the manual editor composition conflict is resolved', async () => {
    useAppStore.getState().setTranscript('Initial');
    useAppStore.getState().setTrainingModeEnabled(true);
    render(<TrainingMode />);
    const manual = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Manual Edit (Full Transcript)' });
    manual.focus();
    fireEvent.compositionStart(manual);
    fireEvent.input(manual, {
      target: { value: 'Composition' }, data: 'Composition', inputType: 'insertCompositionText', isComposing: true,
    });
    act(() => useAppStore.getState().setTranscript('Competing update'));
    await act(async () => { fireEvent.compositionEnd(manual, { data: 'Composition' }); });
    expect(screen.getByRole('alert')).toHaveTextContent(/changed while.*composing/i);

    fireEvent.click(screen.getByRole('button', { name: 'Exit Training Mode' }));
    expect(useAppStore.getState().trainingModeEnabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Keep composed text' }));
    expect(useAppStore.getState().transcript).toBe('Composition');
    fireEvent.click(screen.getByRole('button', { name: 'Exit Training Mode' }));
    expect(useAppStore.getState().trainingModeEnabled).toBe(false);
  });

  it('edits the effective clean rule when an older punctuated rule also exists', async () => {
    useAppStore.getState().setTranscript('small mass');
    useAppStore.getState().setTrainingModeEnabled(true);
    (window as any).electronAPI.getVocabularyTerms = vi.fn(async () => ({
      corrections: { 'mass.': 'legacy', mass: 'current' },
    }));
    render(<TrainingMode />);
    await screen.findByText('2 correction(s)');

    fireEvent.click(screen.getByRole('button', { name: 'mass' }));
    const input = screen.getByPlaceholderText('Enter correct spelling...');
    expect(input).toHaveValue('current');
    fireEvent.change(input, { target: { value: 'nodule' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remember' }));
    await waitFor(() => expect(window.electronAPI.addVocabularyTerm).toHaveBeenCalledWith('mass', 'nodule'));
  });

  it('C8: alignment — corrections empty state is top-aligned like the populated list', async () => {
    useAppStore.setState({ transcript: '', trainingModeEnabled: true });
    render(<TrainingMode />);
    await act(async () => {
      await Promise.resolve();
    });
    const empty = screen.getByText(/No corrections yet/);
    const cls = empty.className || '';
    expect(
      !(cls.includes('py-8') && cls.includes('text-center')),
      'C8: alignment — the corrections empty state must not be vertically centered (py-8 + text-center) so the panel content origin does not jump when the first correction is added'
    ).toBe(true);
  });

  it('C8: memo — unrelated store updates do not re-split the transcript', async () => {
    const TRANSCRIPT = 'one two three four';
    const originalSplit = String.prototype.split;
    let transcriptSplits = 0;
    vi.spyOn(String.prototype as any, 'split').mockImplementation(function (
      this: any,
      separator: any,
      limit?: any
    ) {
      if (this === TRANSCRIPT) transcriptSplits += 1;
      return originalSplit.call(this, separator, limit);
    } as any);

    useAppStore.setState({ transcript: TRANSCRIPT, trainingModeEnabled: true });
    render(<TrainingMode />);
    await act(async () => {
      await Promise.resolve();
    });

    const before = transcriptSplits;
    expect(before > 0, 'C8: memo — sanity: the initial render must split the transcript at least once').toBe(true);

    act(() => {
      useAppStore.setState({ isProcessingChunk: true });
    });
    const after = transcriptSplits;
    expect(
      after <= before,
      `C8: memo — an unrelated store update re-split the transcript (${before} to ${after} split calls); the word split must be memoized on transcript identity`
    ).toBe(true);
  });
});
