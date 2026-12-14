import { useCallback, useRef, type MouseEvent } from 'react';
import { useAppStore } from '../stores/appStore';
import { TranscriptCompositionConflict, useTranscriptEditor } from '../hooks/useTranscriptEditor';
import { useTranscriptClipboard } from '../hooks/useTranscriptClipboard';
import { Button, Dialog } from '../ui';

const copyMessages = {
  pending: 'Copying text…',
  changed: 'Note changed. Copy again.',
  composition: 'Resolve the current edit before copying.',
  failed: 'Could not copy to clipboard.',
  success: 'Copied to clipboard.',
};

export function TranscriptionPanel({ onStopAndReview }: { onStopAndReview?: () => boolean } = {}) {
  const {
    transcript, draftText, isRecording, recordingStatus, isProcessingChunk, discardRequest, requestDiscard,
    cancelDiscard, confirmNewSession, sessionEpoch, transcriptRevision, handoffReview,
  } = useAppStore();
  const editor = useTranscriptEditor();
  const { ref: registerEditor, ...editorInput } = editor.inputProps;
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const bindTextarea = useCallback((element: HTMLTextAreaElement | null) => {
    textarea.current = element;
    registerEditor(element);
  }, [registerEditor]);

  const {
    copy, copyButton, retryButton, status: copyStatus,
    invalidateCopy, noticeManualCopy, copyDelayed, manualCopyWarning,
  } = useTranscriptClipboard({ sessionEpoch, transcriptRevision });
  const waitingForFinal = recordingStatus === 'stopping';
  const captureActive = isRecording && recordingStatus === 'recording';
  const partialCopy = captureActive || Boolean(draftText);
  const review = handoffReview?.sessionEpoch === sessionEpoch ? handoffReview : undefined;
  const losses = Object.entries(review?.losses ?? {});
  const hasMissingAudio = losses.length > 0 || review?.outcome === 'incomplete';
  const copyLabel = partialCopy ? 'Copy finalized text' : hasMissingAudio ? 'Copy available text' : 'Copy';
  const showCommittedScope = partialCopy || waitingForFinal || Boolean(review && review.outcome !== 'unreviewed');

  const handleStopAndReview = (event: MouseEvent<HTMLButtonElement>) => {
    const wasFocused = document.activeElement === event.currentTarget;
    if (onStopAndReview?.() && wasFocused && !textarea.current?.closest('[inert]')) {
      textarea.current?.focus();
    }
  };
  const selectAll = () => {
    if (!textarea.current || textarea.current.closest('[inert]')) return;
    textarea.current.focus();
    textarea.current.select();
  };
  const wordCount = transcript.trim().split(/\s+/).filter((w) => w.length > 0).length;
  const hasOrphanSeparator = /^[\t ]*:/m.test(transcript);

  return (
    <div className="omsat-transcription h-full flex flex-col min-h-0 p-6">
      {/* Transcription Panel Container */}
      <div className="omsat-transcription-card flex-1 flex flex-col bg-surface rounded-card border border-border-color p-6 relative min-h-0">

        <div className="omsat-transcript-actions absolute top-4 right-4 flex items-center gap-2">
          {captureActive && onStopAndReview && (
            <Button size="sm" onClick={handleStopAndReview}>Stop and review</Button>
          )}
          <Button
            ref={copyButton}
            variant="secondary"
            size="sm"
            onClick={copy}
            disabled={!transcript.trim() || waitingForFinal}
            className="disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {copyLabel}
          </Button>
        </div>

        {/* Editable transcript area */}
        <div className="omsat-transcript-editor flex-1 overflow-auto mt-8 min-h-0">
          <label htmlFor="transcript-textarea" className="sr-only">
            Transcript
          </label>
          <textarea
            key={editor.textareaKey}
            {...editorInput}
            ref={bindTextarea}
            onCompositionStart={(event) => {
              editorInput.onCompositionStart(event);
              invalidateCopy();
            }}
            onCopy={noticeManualCopy}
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
        <div className="omsat-draft" role="status" aria-live="polite" aria-atomic="true">
          {draftText && (
            <p
              data-testid="draft-text"
              className="omsat-draft-text mt-2 pl-3 border-l-2 border-border-control text-sm italic text-text-tertiary whitespace-pre-wrap font-mono"
            >
              <span className="not-italic font-semibold text-text-primary">Draft, not yet final — excluded from copy: </span>
              {draftText}
            </p>
          )}
        </div>

        {/* Footer — word count + processing indicator */}
        <div className="omsat-transcript-meta flex items-center justify-between mt-4 pt-4 border-t border-border-color">
          <div className="flex items-center gap-3">
            <span className="text-sm text-text-secondary">
              Words: {wordCount}
            </span>
            <span className="text-sm text-text-secondary">
              {showCommittedScope ? 'Committed characters' : 'Chars'}: {transcript.length}
            </span>
          </div>
          {isProcessingChunk && (
            <span className="flex items-center gap-1.5 text-xs text-text-secondary">
              <span className="w-2 h-2 rounded-full bg-primary animate-pulse motion-reduce:animate-none" />
              Processing...
            </span>
          )}
        </div>
        <section aria-label="Review and clipboard" className="max-h-36 overflow-auto text-sm text-text-secondary">
          <div role="status" aria-live="polite" aria-atomic="true">
            {waitingForFinal && <p>Waiting for final transcription…</p>}
            {!waitingForFinal && hasMissingAudio && <p>Review incomplete. Some audio is unavailable.</p>}
            {!waitingForFinal && !hasMissingAudio && review?.outcome === 'ready' && <p>Ready to review.</p>}
            {!waitingForFinal && !hasMissingAudio && review?.outcome === 'quiet' && <p>Ready to review. Quiet audio was skipped.</p>}
            {!waitingForFinal && review?.outcome === 'empty' && <p>No audio captured.</p>}
          </div>
          <div role="status" aria-live="polite" aria-atomic="true">
            {copyStatus && !(copyStatus === 'pending' && copyDelayed) && <p>{copyMessages[copyStatus]}</p>}
            {manualCopyWarning && (
              <p>An app copy is still pending and may replace the text you copy manually. Check the clipboard after it finishes.</p>
            )}
          </div>
          {(copyStatus === 'failed' || (copyDelayed && Boolean(transcript))) && (
            <div className="flex items-center gap-2 py-1">
              {copyStatus === 'failed' && (
                <Button ref={retryButton} size="sm" onClick={copy}>Retry</Button>
              )}
              <Button size="sm" onClick={selectAll}>Select All</Button>
            </div>
          )}
          {losses.length > 0 && (
            <ul aria-label="Missing audio">
              {losses.map(([key, message]) => <li key={key}>{message}</li>)}
            </ul>
          )}
          {hasOrphanSeparator && <p>Review the separator at the start of a transcript line.</p>}
        </section>
      </div>

      <div className="omsat-new-session flex justify-end mt-4">
        <Button variant="secondary" onClick={() => requestDiscard()} disabled={!transcript} className="disabled:opacity-50 disabled:cursor-not-allowed">New Session</Button>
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
