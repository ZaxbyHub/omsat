import { useState } from 'react';
import { useAppStore } from '../stores/appStore';
import { TranscriptCompositionConflict, useTranscriptEditor } from '../hooks/useTranscriptEditor';
import { Button, Dialog } from '../ui';

export function TranscriptionPanel() {
  const { transcript, draftText, isProcessingChunk, discardRequest, requestDiscard, cancelDiscard, confirmNewSession } = useAppStore();
  const editor = useTranscriptEditor();
  const handleClear = () => { requestDiscard(); };
  const [copied, setCopied] = useState(false);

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

  const wordCount = transcript.trim().split(/\s+/).filter((w) => w.length > 0).length;

  return (
    <div className="h-full flex flex-col min-h-0 p-6">
      {/* Transcription Panel Container */}
      <div className="flex-1 flex flex-col bg-surface rounded-card border border-border-color p-6 relative min-h-0">

        {/* Floating Copy Button */}
        <Button
          variant="secondary"
          size="sm"
          onClick={handleCopy}
          disabled={!transcript}
          className="absolute top-4 right-4 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {copied ? 'Copied!' : 'Copy'}
        </Button>

        {/* Editable transcript area */}
        <div className="flex-1 overflow-auto mt-8 min-h-0">
          <label htmlFor="transcript-textarea" className="sr-only">
            Transcript
          </label>
          <textarea
            key={editor.textareaKey}
            {...editor.inputProps}
            id="transcript-textarea"
            aria-label="Transcript"
            className="w-full h-full bg-transparent resize-none outline-none font-mono text-base text-text-primary leading-relaxed placeholder:text-text-tertiary"
            placeholder="Ready to transcribe..."
            spellCheck={false}
          />
        </div>

        <TranscriptCompositionConflict editor={editor} />

        {/* Live draft of the audio since the last committed window: muted
            (tertiary text, italic, behind a rule), outside the editable
            transcript, and replaced as each window commits (about every 18 s). */}
        {/* A polite live region that stays mounted, so screen readers hear
            each new draft; the "Draft" label is part of the announced text. */}
        <div role="status" aria-live="polite" aria-atomic="true">
          {draftText && (
            <p
              data-testid="draft-text"
              className="mt-2 pl-3 border-l-2 border-border-control text-sm italic text-text-tertiary whitespace-pre-wrap font-mono"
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
              <span className="w-2 h-2 rounded-full bg-primary animate-pulse motion-reduce:animate-none" />
              Processing...
            </span>
          )}
        </div>
        {/* Recorder notices (issue #18, F-058/F-059/F-072) render as toasts
            (App.tsx, issue #64): errors stay until dismissed. */}
      </div>

      <div className="flex justify-end mt-4">
        <Button variant="secondary" onClick={handleClear} disabled={!transcript} className="disabled:opacity-50 disabled:cursor-not-allowed">New Session</Button>
      </div>
      <Dialog open={!!discardRequest && discardRequest.closeRequestId === null} title="Start a new session?" initialFocus="first" onClose={() => discardRequest && cancelDiscard(discardRequest.token)}>
        <p>This clears the current transcript and any uncommitted draft.</p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => discardRequest && cancelDiscard(discardRequest.token)}>Keep</Button>
          <Button variant="danger" onClick={() => discardRequest && confirmNewSession(discardRequest.token)}>Discard</Button>
        </div>
      </Dialog>
    </div>
  );
}
