import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAppStore } from '../stores/appStore';
import { isIpcFailure } from '../lib/ipcResult';
import { spokenKey, splitEdgePunctuation } from '../lib/vocabKey';
import { Banner, Button, TextInput } from '../ui';

interface VocabularyCorrection {
  spoken: string;
  correct: string;
}

/** A correction target identified by word text + occurrence ordinal, NOT by a
 * positional index — transcript mutations between click and submit cannot
 * redirect the splice (issue #17, D-TRN-001). */
interface ActiveWord {
  text: string;
  occurrence: number;
}

export function TrainingMode() {
  const { trainingModeEnabled, setTrainingModeEnabled, transcript, setTranscript } = useAppStore();
  const [corrections, setCorrections] = useState<VocabularyCorrection[]>([]);
  const [activeWord, setActiveWord] = useState<ActiveWord | null>(null);
  const [correctionInput, setCorrectionInput] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Vocabulary IPC failures surface here instead of masquerading as success
  // (issue #18, F-057/PRR-025): main resolves errors as payloads, so a
  // `catch` cannot see them — every result passes through isIpcFailure.
  const [vocabError, setVocabError] = useState<string | null>(null);
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;

  useEffect(() => {
    if (trainingModeEnabled) {
      loadCorrections();
    }
  }, [trainingModeEnabled]);

  const loadCorrections = async () => {
    try {
      const result = await window.electronAPI.getVocabularyTerms();
      // Failure paths, in order: the hard IpcFailure envelope (registrar /
      // error boundary), then the success shape's own soft `error` field.
      // Failed get renders the error, never a silent "0 correction(s)"
      // (issue #18, F-057c).
      if (isIpcFailure(result)) {
        setVocabError(`Failed to load vocabulary: ${result.error}`);
        setCorrections([]);
        return;
      }
      if (result.error) {
        setVocabError(`Failed to load vocabulary: ${result.error}`);
        setCorrections([]);
        return;
      }
      setVocabError(null);
      const correctionsArray = result.corrections || {};
      setCorrections(
        Object.entries(correctionsArray).map(([spoken, correct]) => ({
          spoken,
          correct: String(correct)
        }))
      );
    } catch (error) {
      console.error('Failed to load corrections:', error);
      setVocabError('Failed to load vocabulary');
      setCorrections([]);
    }
  };

  // Split transcript into words for clickable rendering — memoized on
  // transcript identity so unrelated store updates do not re-split (E-UI-001).
  const words = useMemo(() => transcript.split(/(\s+)/), [transcript]);

  const handleWordClick = useCallback((word: string, occurrence: number) => {
    setActiveWord({ text: word, occurrence });

    // Pre-fill with existing correction if available
    const existing = corrections.find(c => spokenKey(c.spoken).toLowerCase() === spokenKey(word).toLowerCase());
    setCorrectionInput(existing ? existing.correct : '');
  }, [corrections]);

  /**
   * Locate the occurrence-th non-whitespace word equal to `text` in the
   * CURRENT split. Returns the split-array index, or -1 when the transcript
   * no longer holds that occurrence (stale target).
   */
  const locateOccurrence = (split: string[], text: string, occurrence: number): number => {
    let seen = 0;
    for (let i = 0; i < split.length; i++) {
      if (split[i].trim() && split[i] === text) {
        seen += 1;
        if (seen === occurrence) return i;
      }
    }
    return -1;
  };

  const handleSubmitCorrection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWord || !correctionInput.trim()) return;

    setIsSubmitting(true);
    try {
      // Verify-then-commit: re-locate the chosen occurrence in the CURRENT
      // transcript BEFORE any side effect, so an interleaved mutation can
      // never redirect the splice.
      const current = transcriptRef.current.split(/(\s+)/);
      const target = locateOccurrence(current, activeWord.text, activeWord.occurrence);
      if (target === -1) {
        // Stale target: commit nothing (no vocabulary write, no splice).
        setActiveWord(null);
        setCorrectionInput('');
        return;
      }

      const key = spokenKey(activeWord.text);
      const result = await window.electronAPI.addVocabularyTerm(key, correctionInput.trim());
      if (isIpcFailure(result)) {
        // Failed save: surface the error and leave the form and the
        // transcript exactly as they are (issue #18, F-057c/PRR-025).
        setVocabError(`Failed to save correction: ${result.error}`);
        return;
      }

      // Update local corrections list
      setCorrections((prev) => {
        const filtered = prev.filter(c => c.spoken !== key);
        return [...filtered, { spoken: key, correct: correctionInput.trim() }];
      });

      // Re-locate AFTER the await: a transcript mutation landing during the
      // IPC round trip must not have the pre-await snapshot splice land on
      // the wrong token. If the target vanished mid-flight, the vocabulary
      // term stays (it remains a valid spoken→correct mapping) but the
      // transcript is left untouched.
      const live = transcriptRef.current.split(/(\s+)/);
      const liveTarget = locateOccurrence(live, activeWord.text, activeWord.occurrence);
      if (liveTarget !== -1) {
        const { lead, trail } = splitEdgePunctuation(live[liveTarget]);
        live[liveTarget] = lead + correctionInput.trim() + trail;
        setTranscript(live.join(''));
      }

      setActiveWord(null);
      setCorrectionInput('');
    } catch (error) {
      console.error('Failed to add correction:', error);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteCorrection = async (spoken: string) => {
    try {
      const result = await window.electronAPI.deleteVocabularyTerm(spoken);
      if (isIpcFailure(result)) {
        setVocabError(`Failed to delete correction: ${result.error}`);
        return;
      }
      if (result === false) {
        setVocabError(`Correction for "${spoken}" was not found`);
        return;
      }

      // Update local state
      const newCorrections = corrections.filter((c) => c.spoken !== spoken);
      setCorrections(newCorrections);
      setVocabError(null);

      // If the deleted correction was for the active word, clear the input
      if (activeWord && spokenKey(activeWord.text) === spoken) {
        setCorrectionInput('');
      }
    } catch (error) {
      console.error('Failed to delete correction:', error);
      setVocabError('Failed to delete correction');
    }
  };

  const handleCancelCorrection = () => {
    setActiveWord(null);
    setCorrectionInput('');
  };

  const handleTranscriptChange = (newTranscript: string) => {
    setTranscript(newTranscript);
  };

  // Render clickable words
  const renderClickableTranscript = () => {
    const seen = new Map<string, number>();

    return words.map((word, idx) => {
      if (!word.trim()) {
        // Render whitespace as-is
        return <span key={idx}>{word}</span>;
      }

      const occurrence = (seen.get(word) ?? 0) + 1;
      seen.set(word, occurrence);
      const isActive = activeWord?.text === word && activeWord?.occurrence === occurrence;
      const hasCorrection = corrections.some(c => spokenKey(c.spoken).toLowerCase() === spokenKey(word).toLowerCase());

      return (
        <span
          key={idx}
          onClick={() => handleWordClick(word, occurrence)}
          className={`
            cursor-pointer rounded px-0.5 transition-colors duration-150
            hover:bg-danger-subtle
            ${isActive ? 'bg-danger-subtle ring-2 ring-accent-record' : ''}
            ${hasCorrection ? 'border-b-2 border-accent-record' : ''}
          `}
          title={hasCorrection ? 'Has correction' : 'Click to correct'}
        >
          {word}
        </span>
      );
    });
  };

  if (!trainingModeEnabled) {
    return null;
  }

  return (
    <div className="absolute inset-0 bg-background z-content flex h-full">
      {/* Main transcript area. pb-24 keeps the bottom 96px clear for the floating record button
          (64px, plus its elapsed label while recording), which stays visible over this panel:
          without it the button covered the correction form's Cancel button (issue #65 sweep). */}
      <div className="flex-1 flex flex-col min-h-0 bg-background pb-24">
        <div className="flex items-center justify-between p-4 bg-surface border-b border-border-color">
          <h2 className="text-lg font-semibold text-text-primary">Training Mode</h2>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setTrainingModeEnabled(false)}
          >
            Exit Training Mode
          </Button>
        </div>

        <div className="flex-1 overflow-auto p-6">
          {/* Clickable word transcript */}
          <div className="w-full h-full min-h-[400px] bg-transparent text-text-primary text-base leading-relaxed whitespace-pre-wrap">
            {transcript ? (
              renderClickableTranscript()
            ) : (
              <span className="text-text-secondary italic">
                Click on any word to correct it...
              </span>
            )}
          </div>
        </div>

        {/* Correction Form - appears when a word is selected */}
        {activeWord && (
          <div className="p-4 bg-surface border-t border-border-color">
            <form onSubmit={handleSubmitCorrection} className="flex items-center gap-3">
              <div className="flex-1">
                <label htmlFor="training-correction-input" className="text-xs text-text-secondary block mb-1">
                  Correct "{activeWord.text}" to:
                </label>
                <TextInput
                  id="training-correction-input"
                  value={correctionInput}
                  onChange={(e) => setCorrectionInput(e.target.value)}
                  placeholder="Enter correct spelling..."
                  autoFocus
                />
              </div>
              <div className="flex gap-2 pt-5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleCancelCorrection}
                  disabled={isSubmitting}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={!correctionInput.trim() || isSubmitting}
                >
                  {isSubmitting ? 'Saving...' : 'Save'}
                </Button>
              </div>
            </form>
          </div>
        )}
      </div>

      {/* Corrections panel */}
      <div className="w-80 bg-surface border-l border-border-color overflow-y-auto flex flex-col">
        <div className="p-4 border-b border-border-color">
          <h3 className="text-base font-semibold text-text-primary mb-2">Vocabulary Corrections</h3>
          {vocabError ? (
            <Banner tone="danger">{vocabError}</Banner>
          ) : (
            <p className="text-sm text-text-secondary">
              {corrections.length} correction(s)
            </p>
          )}
        </div>

        <div className="p-2 flex-1 overflow-y-auto">
          {corrections.length === 0 ? (
            <div className="pt-2 text-text-secondary text-sm">
              No corrections yet. Click on a word to add one.
            </div>
          ) : (
            corrections.map((correction) => (
              <div
                key={correction.spoken}
                className="p-3 mb-2 bg-sunken rounded-card border border-border-color"
              >
                <div className="flex justify-between items-start mb-1">
                  <span className="text-sm font-medium text-text-primary">
                    {correction.spoken}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleDeleteCorrection(correction.spoken)}
                    title="Delete correction"
                    aria-label={`Delete correction for ${correction.spoken}`}
                  >
                    ×
                  </Button>
                </div>
                <span className="text-xs text-accent-record">
                  → {correction.correct}
                </span>
              </div>
            ))
          )}
        </div>

        {/* Manual edit textarea at bottom */}
        <div className="p-4 border-t border-border-color">
          <label htmlFor="training-manual-edit" className="text-xs text-text-secondary block mb-2">
            Manual Edit (Full Transcript)
          </label>
          <textarea
            id="training-manual-edit"
            value={transcript}
            onChange={(e) => handleTranscriptChange(e.target.value)}
            className="ui-input ui-focusable h-24 py-2 text-sm resize-none"
            placeholder="Edit full transcript..."
          />
        </div>
      </div>
    </div>
  );
}
