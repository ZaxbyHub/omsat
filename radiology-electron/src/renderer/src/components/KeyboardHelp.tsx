import React, { useEffect } from 'react';
import { useAppStore } from '../stores/appStore';

const SHORTCUTS = [
  { keys: 'Space',    action: 'Start / Stop recording' },
  { keys: 'Escape',   action: 'Stop recording  ·  Clear transcript (when idle)' },
  { keys: 'F2',       action: 'Toggle Vocabulary Correction mode' },
  { keys: 'Ctrl + ,', action: 'Open / Close Settings' },
  { keys: '?',        action: 'Show / Hide this help' },
];

export function KeyboardHelp() {
  const { helpOpen, setHelpOpen } = useAppStore();

  // Close on Escape (without closing other things — handled before the main shortcut fires)
  useEffect(() => {
    if (!helpOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.code === 'Escape') {
        e.stopImmediatePropagation();
        setHelpOpen(false);
      }
    };
    window.addEventListener('keydown', handler, true); // capture phase — runs before other listeners
    return () => window.removeEventListener('keydown', handler, true);
  }, [helpOpen, setHelpOpen]);

  if (!helpOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={() => setHelpOpen(false)}
    >
      <div
        className="bg-surface border border-border-color rounded-xl shadow-2xl p-6 max-w-sm w-full mx-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-base font-semibold text-text-primary">Keyboard Shortcuts</h2>
          <button
            onClick={() => setHelpOpen(false)}
            className="text-text-secondary hover:text-text-primary transition-colors text-lg leading-none"
            aria-label="Close keyboard shortcuts"
          >
            ✕
          </button>
        </div>

        <table className="w-full text-sm">
          <tbody>
            {SHORTCUTS.map(({ keys, action }) => (
              <tr key={keys} className="border-t border-border-color first:border-t-0">
                <td className="py-2.5 pr-4 align-top">
                  <kbd className="inline-block px-1.5 py-0.5 bg-background border border-border-color rounded text-xs font-mono text-text-primary whitespace-nowrap">
                    {keys}
                  </kbd>
                </td>
                <td className="py-2.5 text-text-secondary align-top">{action}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <p className="mt-4 text-xs text-text-secondary text-center">
          Shortcuts are disabled while typing in text fields
        </p>
      </div>
    </div>
  );
}
