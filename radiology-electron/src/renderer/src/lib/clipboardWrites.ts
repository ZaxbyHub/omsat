type ClipboardRequest = {
  text: string;
  isCurrent: () => boolean;
  fallback?: boolean;
  skipped?: () => void;
  finished?: (success: boolean) => void;
};

let writing = false;
let nextRequest: ClipboardRequest | undefined;

function copyWithSelection(text: string): boolean {
  const previousFocus = document.activeElement;
  const selection = previousFocus instanceof HTMLTextAreaElement
    ? [previousFocus.selectionStart, previousFocus.selectionEnd, previousFocus.selectionDirection] as const
    : undefined;
  const scratch = document.createElement('textarea');
  scratch.value = text;
  scratch.tabIndex = -1;
  scratch.style.cssText = 'position:fixed;left:-999999px;top:-999999px';
  try {
    document.body.appendChild(scratch);
    scratch.focus();
    scratch.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    scratch.remove();
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected && !previousFocus.closest('[inert]')) {
      previousFocus.focus({ preventScroll: true });
      if (selection && previousFocus instanceof HTMLTextAreaElement) previousFocus.setSelectionRange(...selection);
    }
  }
}

async function writeClipboard(request: ClipboardRequest): Promise<boolean> {
  try {
    if (typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(request.text);
      return true;
    }
  } catch {
    // Recheck ownership before the synchronous fallback can write.
  }
  return request.fallback === true && request.isCurrent() && copyWithSelection(request.text);
}

async function drainClipboard(): Promise<void> {
  writing = true;
  try {
    while (nextRequest) {
      const request = nextRequest;
      nextRequest = undefined;
      if (!request.isCurrent()) {
        request.skipped?.();
        continue;
      }

      // A started platform operation cannot be cancelled. Keep its lane
      // until settlement, even if manual recovery is already available.
      let success = false;
      try {
        success = await writeClipboard(request);
      } catch {
        // A fallback or its cleanup may fail, but later writes still run.
      }
      if (request.isCurrent()) request.finished?.(success);
    }
  } finally {
    writing = false;
  }
}

export function queueClipboardWrite(request: ClipboardRequest): void {
  nextRequest = request;
  if (!writing) void drainClipboard();
}

export function discardStaleClipboardWrite(): void {
  if (!nextRequest || nextRequest.isCurrent()) return;
  const stale = nextRequest;
  nextRequest = undefined;
  stale.skipped?.();
}
