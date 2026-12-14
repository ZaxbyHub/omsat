import { useEffect, useRef, useState } from 'react';
import { discardStaleClipboardWrite, queueClipboardWrite } from '../lib/clipboardWrites';
import { isTranscriptComposing, settleTranscriptCompositions } from '../lib/transcriptComposition';
import { useAppStore } from '../stores/appStore';

type CopyStatus = 'pending' | 'stalled' | 'changed' | 'composition' | 'failed' | 'success';
type CopyRevision = { sessionEpoch: number; transcriptRevision: number };

const COPY_WAIT_MS = 5000;
const COPY_CONFIRMATION_MS = 2000;

function sameRevision(left: CopyRevision, right: CopyRevision): boolean {
  return left.sessionEpoch === right.sessionEpoch && left.transcriptRevision === right.transcriptRevision;
}

export function useTranscriptClipboard(revision: CopyRevision) {
  const owner = useRef<object | null>(null);
  const waitTimer = useRef<number | undefined>(undefined);
  const successTimer = useRef<number | undefined>(undefined);
  const copyButton = useRef<HTMLButtonElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const [feedback, setFeedback] = useState<{ status: CopyStatus; revision: CopyRevision }>();

  useEffect(() => () => {
    owner.current = null;
    discardStaleClipboardWrite();
    window.clearTimeout(waitTimer.current);
    window.clearTimeout(successTimer.current);
  }, []);

  useEffect(() => {
    discardStaleClipboardWrite();
  }, [revision.sessionEpoch, revision.transcriptRevision]);

  const copy = () => {
    const request = {};
    owner.current = request;
    window.clearTimeout(waitTimer.current);
    window.clearTimeout(successTimer.current);
    settleTranscriptCompositions();
    const { transcript, transcriptRevision, sessionEpoch, recordingStatus, trainingModeEnabled } = useAppStore.getState();
    const snapshot = { transcriptRevision, sessionEpoch };
    const show = (status: CopyStatus, forRevision = snapshot) => setFeedback({ status, revision: forRevision });
    const active = () => owner.current === request;
    const isCurrent = () => active() && sameRevision(snapshot, useAppStore.getState());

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
    waitTimer.current = window.setTimeout(() => {
      if (isCurrent()) show('stalled');
    }, COPY_WAIT_MS);

    queueClipboardWrite({
      text: transcript,
      fallback: true,
      isCurrent,
      skipped: () => {
        const current = useAppStore.getState();
        if (active() && current.sessionEpoch === snapshot.sessionEpoch) {
          window.clearTimeout(waitTimer.current);
          show('changed', { sessionEpoch: current.sessionEpoch, transcriptRevision: current.transcriptRevision });
        }
      },
      finished: (success) => {
        window.clearTimeout(waitTimer.current);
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
    (feedback?.status === 'pending' || feedback?.status === 'stalled') && !currentStatus;

  return {
    copy,
    copyButton,
    retryButton,
    status: changedWhilePending ? 'changed' : currentStatus,
  };
}
