import { useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR =
  'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Shared modal accessibility for the Settings and Keyboard Help dialogs
 * (issue #17 AC4):
 *  - on open: remember the opener, focus the dialog's first focusable;
 *  - Tab / Shift+Tab wrap focus inside the dialog;
 *  - Escape closes via a capture-phase handler (a modal Escape wins over the
 *    app-level shortcut listeners, exactly like the historic help overlay);
 *  - on close/unmount: focus returns to the opener.
 */
export function useModalA11y(open: boolean, onClose: () => void) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    restoreRef.current = (document.activeElement as HTMLElement) || null;

    const dialog = dialogRef.current;
    if (dialog) {
      const focusables = Array.from(
        dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      ).filter((el) => !(el as HTMLButtonElement).disabled);
      (focusables[0] ?? dialog).focus();
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.code === 'Escape') {
        e.stopImmediatePropagation();
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const current = dialogRef.current;
      if (!current) return;
      const focusables = Array.from(
        current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      ).filter((el) => !(el as HTMLButtonElement).disabled);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = !!active && current.contains(active);
      if (e.shiftKey) {
        if (!inside || active === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      const restorer = restoreRef.current;
      if (restorer && document.contains(restorer)) restorer.focus();
      restoreRef.current = null;
    };
  }, [open]);

  return dialogRef;
}
