import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { discardStaleClipboardWrite, getClipboardActivity, queueClipboardWrite, subscribeClipboardActivity } from '../lib/clipboardWrites';
import { isTranscriptComposing, settleTranscriptCompositions } from '../lib/transcriptComposition';
import { useAppStore } from '../stores/appStore';

type CopyStatus = 'pending' | 'changed' | 'composition' | 'failed' | 'success';
type CopyRevision = { sessionEpoch: number; transcriptRevision: number };

const COPY_CONFIRMATION_MS = 2000;

function sameRevision(left: CopyRevision, right: CopyRevision): boolean {
  return left.sessionEpoch === right.sessionEpoch && left.transcriptRevision === right.transcriptRevision;
}

export function useTranscriptClipboard(revision: CopyRevision) {
  const owner = useRef<object | null>(null);
  const successTimer = useRef<number | undefined>(undefined);
  const copyButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const [feedback, setFeedback] = useState<{ status: CopyStatus; revision: CopyRevision }>();
  const clipboardActivity = useSyncExternalStore(subscribeClipboardActivity, getClipboardActivity);
  const [manualCopyStarted, setManualCopyStarted] = useState(false);

  useEffect(() => {
    if (clipboardActivity === 'idle') setManualCopyStarted(false);
  }, [clipboardActivity]);

  useEffect(() => () => {
    owner.current = null;
    discardStaleClipboardWrite();
    window.clearTimeout(successTimer.current);
  }, []);

  useEffect(() => {
    discardStaleClipboardWrite();
  }, [revision.sessionEpoch, revision.transcriptRevision]);

  const copy = () => {
    const request = {};
    owner.current = request;
    window.clearTimeout(successTimer.current);
    settleTranscriptCompositions();
    const { transcript, transcriptRevision, sessionEpoch, recordingStatus, trainingModeEnabled } = useAppStore.getState();
    const snapshot = { transcriptRevision, sessionEpoch };
    const show = (status: CopyStatus, forRevision = snapshot) => setFeedback({ status, revision: forRevision });
    const active = () => owner.current === request;
    const isCurrent = () => active() && !isTranscriptComposing() && sameRevision(snapshot, useAppStore.getState());

    if (isTranscriptComposing()) {
      show('composition');
      return;
    }
    if (!transcript.trim() || recordingStatus === 'stopping' || trainingModeEnabled) return;

    if (retryButton.current && retryButton.current === document.activeElement) {
      const target = copyButton.current;
      if (target && !target.closest('[inert]')) target.focus();
    }
    show('pending');

    queueClipboardWrite({
      text: transcript,
      fallback: true,
      isCurrent,
      skipped: () => {
        const current = useAppStore.getState();
        if (active() && current.sessionEpoch === snapshot.sessionEpoch) {
          show('changed', { sessionEpoch: current.sessionEpoch, transcriptRevision: current.transcriptRevision });
        }
      },
      finished: (success) => {
        if (!success) {
          show('failed');
          return;
        }
        show('success');
        successTimer.current = window.setTimeout(() => {
          if (isCurrent()) setFeedback(undefined);
        }, COPY_CONFIRMATION_MS);
      },
    });
  };

  const currentStatus = feedback && sameRevision(feedback.revision, revision) ? feedback.status : undefined;
  const changedWhilePending = feedback?.revision.sessionEpoch === revision.sessionEpoch &&
    feedback?.status === 'pending' && !currentStatus;

  const invalidateCopy = () => {
    owner.current = null;
    window.clearTimeout(successTimer.current);
    setFeedback(undefined);
    discardStaleClipboardWrite();
  };
  const noticeManualCopy = () => {
    if (getClipboardActivity() === 'idle') return;
    setManualCopyStarted(true);
    invalidateCopy();
  };
  const copyDelayed = clipboardActivity === 'delayed';

  return {
    copy,
    copyButton,
    retryButton,
    invalidateCopy,
    noticeManualCopy,
    copyDelayed,
    manualCopyWarning: copyDelayed || (clipboardActivity !== 'idle' && manualCopyStarted),
    status: changedWhilePending ? 'changed' : currentStatus,
  };
}
