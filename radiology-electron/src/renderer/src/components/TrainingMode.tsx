import React, { useState, useEffect, useCallback } from 'react';
import { useAppStore } from '../stores/appStore';
import { Button } from './common/Button';

interface VocabularyCorrection {
  spoken: string;
  correct: string;
}

export function TrainingMode() {
  const { trainingModeEnabled, setTrainingModeEnabled, transcript, setTranscript } = useAppStore();
  const [corrections, setCorrections] = useState<VocabularyCorrection[]>([]);
  const [activeWord, setActiveWord] = useState<{ text: string; index: number } | null>(null);
  const [correctionInput, setCorrectionInput] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (trainingModeEnabled) {
      loadCorrections();
    }
  }, [trainingModeEnabled]);

  const loadCorrections = async () => {
    try {
      const result = await window.electronAPI.getVocabularyTerms();
      const correctionsArray = (result as any).corrections || {};
      setCorrections(
        Object.entries(correctionsArray).map(([spoken, correct]) => ({ 
          spoken, 
          correct: String(correct) 
        }))
      );
    } catch (error) {
      console.error('Failed to load corrections:', error);
    }
  };

  // Split transcript into words for clickable rendering
  const words = transcript.split(/(\s+)/); // Keep whitespace as separate elements

  const handleWordClick = useCallback((word: string, index: number) => {
    // Ignore whitespace clicks
    if (!word.trim()) return;
    
    setActiveWord({ text: word, index });
    
    // Pre-fill with existing correction if available
    const existing = corrections.find(c => c.spoken.toLowerCase() === word.toLowerCase());
    setCorrectionInput(existing ? existing.correct : '');
  }, [corrections]);

  const handleSubmitCorrection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeWord || !correctionInput.trim()) return;

    setIsSubmitting(true);
    try {
      await window.electronAPI.addVocabularyTerm(activeWord.text, correctionInput.trim());

      // Update local corrections list
      setCorrections((prev) => {
        const filtered = prev.filter(c => c.spoken !== activeWord.text);
        return [...filtered, { spoken: activeWord.text, correct: correctionInput.trim() }];
      });

      // Update the transcript text with the correction
      const words = transcript.split(/(\s+)/);
      // Find the actual word index (accounting for whitespace elements)
      let wordCount = 0;
      for (let i = 0; i < words.length; i++) {
        if (words[i].trim()) {
          if (wordCount === activeWord.index) {
            words[i] = correctionInput.trim();
            break;
          }
          wordCount++;
        }
      }
      const updatedText = words.join('');
      setTranscript(updatedText);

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
      await window.electronAPI.deleteVocabularyTerm(spoken);
      
      // Update local state
      const newCorrections = corrections.filter((c) => c.spoken !== spoken);
      setCorrections(newCorrections);
      
      // If the deleted correction was for the active word, clear the input
      if (activeWord && activeWord.text === spoken) {
        setCorrectionInput('');
      }
    } catch (error) {
      console.error('Failed to delete correction:', error);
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
    let wordIndex = 0;
    
    return words.map((word, idx) => {
      if (!word.trim()) {
        // Render whitespace as-is
        return <span key={idx}>{word}</span>;
      }
      
      const currentIndex = wordIndex;
      const isActive = activeWord?.index === currentIndex;
      const hasCorrection = corrections.some(c => c.spoken.toLowerCase() === word.toLowerCase());
      
      wordIndex++;
      
      return (
        <span
          key={idx}
          onClick={() => handleWordClick(word, currentIndex)}
          className={`
            cursor-pointer rounded px-0.5 transition-colors duration-150
            hover:bg-accent-record/20
            ${isActive ? 'bg-accent-record/40 ring-1 ring-accent-record' : ''}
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
    <div className="absolute inset-0 bg-background z-20 flex h-full">
      {/* Main transcript area */}
      <div className="flex-1 flex flex-col min-h-0 bg-background">
        <div className="flex items-center justify-between p-4 bg-surface border-b border-border-color">
          <h2 className="text-lg font-semibold text-text-primary">Training Mode</h2>
          <Button
            variant="ghost"
            size="small"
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
                <label className="text-xs text-text-secondary block mb-1">
                  Correct "{activeWord.text}" to:
                </label>
                <input
                  type="text"
                  value={correctionInput}
                  onChange={(e) => setCorrectionInput(e.target.value)}
                  placeholder="Enter correct spelling..."
                  className="w-full px-3 py-2 bg-background border border-border-color rounded text-text-primary placeholder-text-secondary focus:outline-none focus:ring-1 focus:ring-accent-record"
                  autoFocus
                />
              </div>
              <div className="flex gap-2 pt-5">
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  onClick={handleCancelCorrection}
                  disabled={isSubmitting}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="small"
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
          <h3 className="text-md font-semibold text-text-primary mb-2">Vocabulary Corrections</h3>
          <p className="text-sm text-text-secondary">
            {corrections.length} correction(s)
          </p>
        </div>

        <div className="p-2 flex-1 overflow-y-auto">
          {corrections.length === 0 ? (
            <div className="text-center py-8 text-text-secondary text-sm">
              No corrections yet. Click on a word to add one.
            </div>
          ) : (
            corrections.map((correction) => (
              <div
                key={correction.spoken}
                className="p-3 mb-2 bg-background rounded-lg border border-border-color"
              >
                <div className="flex justify-between items-start mb-1">
                  <span className="text-sm font-medium text-text-primary">
                    {correction.spoken}
                  </span>
                  <Button
                    variant="ghost"
                    size="small"
                    onClick={() => handleDeleteCorrection(correction.spoken)}
                    title="Delete correction"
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
          <label className="text-xs text-text-secondary block mb-2">
            Manual Edit (Full Transcript)
          </label>
          <textarea
            value={transcript}
            onChange={(e) => handleTranscriptChange(e.target.value)}
            className="w-full h-24 px-3 py-2 bg-background border border-border-color rounded text-text-primary text-sm resize-none focus:outline-none focus:ring-1 focus:ring-accent-record"
            placeholder="Edit full transcript..."
          />
        </div>
      </div>
    </div>
  );
}
