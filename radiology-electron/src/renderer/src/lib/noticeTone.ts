import type { RecorderNotice } from '../stores/appStore';

/**
 * Toast tone of a recorder notice (issue #64). A notice that means dictated audio was lost
 * or that recording stopped on its own is an error: it is shown as a persistent toast, so a
 * clinician who looked away still sees it. Everything else (quiet audio skipped, the engine
 * busy and retrying, a window-pin failure, a stop that only had cleanup errors) is
 * information and auto-dismisses.
 */
export function noticeTone(notice: RecorderNotice): 'error' | 'info' {
  return notice.kind === 'dropped' || notice.kind === 'disconnected' ? 'error' : 'info';
}
