import { useRef } from 'react';
import { useAppStore } from '../stores/appStore';
import { Button, Dialog, Kbd } from '../ui';

const SHORTCUTS = [
  { keys: 'Space',    action: 'Start / Stop recording' },
  { keys: 'Escape',   action: 'Close this help · Close Settings · Stop recording · Clear transcript (when idle)' },
  { keys: 'F2',       action: 'Toggle Vocabulary Correction mode' },
  { keys: 'Ctrl + ,', action: 'Open / Close Settings' },
  { keys: '?',        action: 'Show / Hide this help' },
];

/**
 * A ui/Dialog (issue #64), adopted together with SettingsPanel: the overlay stack owns
 * Escape while it is open (capture phase), so the key closes this dialog and never
 * reaches the app's clear-arm shortcut (c10n-dialog-escape.test.tsx). Focus opens on the
 * Close button (as the old header close did) and returns to the opener on close.
 */
export function KeyboardHelp() {
  const { helpOpen, setHelpOpen } = useAppStore();
  const closeRef = useRef<HTMLButtonElement>(null);
  const close = () => setHelpOpen(false);

  return (
    <Dialog
      open={helpOpen}
      onClose={close}
      title="Keyboard Shortcuts"
      initialFocus={closeRef}
      footer={
        <Button ref={closeRef} variant="secondary" onClick={close} aria-label="Close keyboard shortcuts">
          Close
        </Button>
      }
    >
      <table className="w-full text-sm">
        <tbody>
          {SHORTCUTS.map(({ keys, action }) => (
            <tr key={keys} className="border-t border-border-color first:border-t-0">
              <td className="py-2.5 pr-4 align-top">
                <Kbd className="whitespace-nowrap">{keys}</Kbd>
              </td>
              <td className="py-2.5 text-text-secondary align-top">{action}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <p className="mt-4 text-xs text-text-tertiary text-center">
        Shortcuts are disabled while typing in text fields
      </p>
    </Dialog>
  );
}
