/**
 * Acceptance check C8 (AC8) — class DISCRIMINATING (RED at base 94d0576).
 *
 * REAL appStore + REAL TrainingMode. electronAPI vocabulary stubs are added
 * on window.electronAPI in beforeEach; the store is reset between tests.
 *
 * Test 1 (prefix `C8: splice`): correction submit must re-locate the chosen
 *   word occurrence in the CURRENT transcript (mutation-safe splice).
 *   Scenario: transcript 'alpha beta gamma alpha', click the SECOND 'alpha'
 *   span (occurrence ordinal 2), mutate the transcript to
 *   'alpha gamma alpha delta' BEFORE submitting, submit 'ALPHA2'.
 *   Expected final transcript: 'alpha gamma ALPHA2 delta' — the word that
 *   still occupies the chosen occurrence (the 2nd alpha) is replaced.
 *   Base splices positionally at the click-time word index 3 and lands on
 *   'delta' instead, so exact-equality fails.
 * Test 2 (prefix `C8: alignment`): corrections empty state must not be
 *   vertically centered (no py-8 together with text-center).
 * Test 3 (prefix `C8: memo`): unrelated store updates must not re-split the
 *   transcript (split memoized on transcript identity).
 */
import React from 'react';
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

  it('C8: splice — submit re-locates the chosen occurrence in the current transcript', async () => {
    useAppStore.setState({ transcript: 'alpha beta gamma alpha', trainingModeEnabled: true });
    render(<TrainingMode />);

    // Click the SECOND 'alpha' word span (occurrence ordinal 2, click-time word index 3).
    const alphas = screen.getAllByText('alpha');
    expect(
      alphas.length === 2,
      'C8: splice setup — expected exactly two alpha word spans in the transcript'
    ).toBe(true);
    fireEvent.click(alphas[1]);

    // Interleaved transcript mutation BEFORE submitting the correction.
    act(() => {
      useAppStore.setState({ transcript: 'alpha gamma alpha delta' });
    });

    fireEvent.change(screen.getByPlaceholderText('Enter correct spelling...'), {
      target: { value: 'ALPHA2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(
        (window as any).electronAPI.addVocabularyTerm.mock.calls.length > 0,
        'C8: splice — submitting the correction must call addVocabularyTerm'
      ).toBe(true);
    });

    expect(
      useAppStore.getState().transcript,
      'C8: splice must re-locate the chosen occurrence and replace the second alpha (base positionally splices the click-time index and replaces the wrong token)'
    ).toBe('alpha gamma ALPHA2 delta');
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
