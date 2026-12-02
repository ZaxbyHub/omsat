import { useEffect, useState } from 'react';
import { useAppStore } from '../stores/appStore';

export function TranscriptionPanel() {
  const { transcript, draftText, setTranscript, isProcessingChunk, clearArmed, requestClear, recorderNotice } = useAppStore();
  const [copied, setCopied] = useState(false);

  // The clear arm is fresh-mount-scoped UI state (issue #18 plan, critic
  // R1-3): a mount never inherits an armed confirmation from a previous
  // mount, and unmount cancels any pending disarm timer.
  useEffect(() => {
    if (useAppStore.getState().clearArmed) {
      useAppStore.setState({ clearArmed: false });
    }
    return () => {
      useAppStore.setState({ clearArmed: false });
    };
  }, []);

  const handleCopy = async () => {
    let success = false;

    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(transcript);
        success = true;
      }
    } catch {
      // fall through to execCommand
    }

    if (!success) {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = transcript;
        textarea.style.cssText = 'position:fixed;left:-999999px;top:-999999px';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        success = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch (fallbackError) {
        console.error('Fallback copy also failed:', fallbackError);
      }
    }

    if (success) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  // Two-step arm shared with the Escape shortcut via the store's
  // requestClear (issue #18, F-061b): first call arms, second within the
  // 3-second window clears. The label below renders the shared arm state.
  const handleClear = () => {
    requestClear();
  };

  const wordCount = transcript.trim().split(/\s+/).filter((w) => w.length > 0).length;

  return (
    <div className="h-full flex flex-col min-h-0 p-6">
      {/* Transcription Panel Container */}
      <div className="flex-1 flex flex-col bg-surface rounded-lg shadow-sm border border-border-color p-6 relative min-h-0">

        {/* Floating Copy Button */}
        <button
          onClick={handleCopy}
          disabled={!transcript}
          className="absolute top-4 right-4 px-3 py-1.5 bg-surface hover:bg-border-color text-text-primary text-sm rounded border border-border-color disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {copied ? 'Copied!' : 'Copy'}
        </button>

        {/* Editable transcript area */}
        <div className="flex-1 overflow-auto mt-8 min-h-0">
          <label htmlFor="transcript-textarea" className="sr-only">
            Transcript
          </label>
          <textarea
            id="transcript-textarea"
            aria-label="Transcript"
            className="w-full h-full bg-transparent resize-none outline-none font-mono text-base text-text-primary leading-relaxed placeholder-text-secondary"
            value={transcript}
            onChange={(e) => setTranscript(e.target.value)}
            placeholder="Ready to transcribe..."
            spellCheck={false}
          />
        </div>

        {/* Live draft of the audio since the last committed window: greyed,
            outside the editable transcript, and replaced as each window
            commits (about every 18 s). */}
        {/* A polite live region that stays mounted, so screen readers hear
            each new draft; the "Draft" label is part of the announced text. */}
        <div role="status" aria-live="polite" aria-atomic="true">
          {draftText && (
            <p
              data-testid="draft-text"
              className="mt-2 text-sm italic text-text-secondary whitespace-pre-wrap font-mono"
            >
              <span className="sr-only">Draft, not yet final: </span>
              {draftText}
            </p>
          )}
        </div>

        {/* Footer — word count + processing indicator */}
        <div className="flex items-center justify-between mt-4 pt-4 border-t border-border-color">
          <div className="flex items-center gap-3">
            <span className="text-sm text-text-secondary">
              Words: {wordCount}
            </span>
            <span className="text-sm text-text-secondary">
              Chars: {transcript.length}
            </span>
          </div>
          {isProcessingChunk && (
            <span className="flex items-center gap-1.5 text-xs text-text-secondary">
              <span className="w-2 h-2 rounded-full bg-primary animate-pulse" />
              Processing...
            </span>
          )}
        </div>

        {/* Recorder feedback (issue #18, F-058/F-059/F-072): chunk drops and
            lifecycle events announce here instead of vanishing silently. */}
        {recorderNotice && (
          <p
            role="status"
            aria-live="polite"
            className="mt-3 text-xs text-text-secondary"
          >
            {recorderNotice.text}
          </p>
        )}
      </div>

      {/* New Session button */}
      <div className="flex justify-end mt-4">
        {/* The armed destructive-confirm is announced to assistive tech and
            visible in its own right (issue #18, AC10 / PRR-024 remainder). */}
        {clearArmed && (
          <p role="status" aria-live="polite" className="mr-auto self-center text-xs text-accent-record">
            Press New Session again to confirm clearing the transcript.
          </p>
        )}
        <button
          onClick={handleClear}
          disabled={!transcript}
          className={`px-4 py-2 text-sm rounded border transition-colors disabled:opacity-40 disabled:cursor-not-allowed
            ${clearArmed
              ? 'bg-accent-record/10 border-accent-record text-accent-record hover:bg-accent-record/20'
              : 'bg-surface hover:bg-border-color text-text-primary border-border-color'
            }`}
        >
          {clearArmed ? 'Confirm clear?' : 'New Session'}
        </button>
      </div>
    </div>
  );
}
