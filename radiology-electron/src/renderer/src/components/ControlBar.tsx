import { useEffect } from 'react';
import { useAppStore } from '../stores/appStore';
import { isIpcFailure } from '../lib/ipcResult';
import { Button } from '../ui';

// The icon buttons keep their native `title` and get no ui Tooltip: a Tooltip shown on
// focus consumes the first Escape (WCAG 1.4.13 dismiss-first), and Escape must keep
// stopping a recording on the first press wherever focus is (issue #64).
const ICON_BUTTON = 'ui-icon-button';

export function ControlBar() {
  const { settingsOpen, setSettingsOpen, helpOpen, setHelpOpen, alwaysOnTop, setAlwaysOnTop, setRecorderNotice } = useAppStore();

  // Re-apply the persisted always-on-top preference once on mount — the
  // main-process window flag does not survive an app restart, so a persisted
  // `true` must be pushed to the OS again (issue #18, F-069). The call is
  // guarded: not every environment that renders this tree exposes the method.
  useEffect(() => {
    const apply = window.electronAPI.setAlwaysOnTop;
    if (typeof apply === 'function') {
      Promise.resolve(apply.call(window.electronAPI, useAppStore.getState().alwaysOnTop)).catch(() => undefined);
    }
  }, []);

  const handlePinToggle = async () => {
    const next = !alwaysOnTop;
    setAlwaysOnTop(next);
    try {
      const result = await window.electronAPI.setAlwaysOnTop(next);
      if (isIpcFailure(result)) {
        // Roll the optimistic write back so the persisted preference and the
        // window state stay truthful (review PRR-015).
        setAlwaysOnTop(!next);
        setRecorderNotice({ kind: 'info', text: `Window pin failed: ${result.error}` });
      }
    } catch {
      setAlwaysOnTop(!next);
      setRecorderNotice({ kind: 'info', text: 'Window pin failed' });
    }
  };

  return (
    <div className="w-full max-w-4xl mx-auto bg-surface rounded-card shadow-header flex items-center justify-between px-6 py-3 border border-border-color">
      {/* Left — Logo + name */}
      <div className="flex items-center gap-2">
        <div className="w-8 h-8 bg-primary rounded-control flex items-center justify-center shrink-0">
          <svg className="w-5 h-5 text-on-primary" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
          </svg>
        </div>
        <h1 className="text-sm font-semibold text-text-primary">OMSAT-C</h1>
      </div>

      {/* Center — subtitle */}
      <span className="text-xs text-text-secondary tracking-widest uppercase select-none hidden sm:block">
        Clinical Dictation
      </span>

      {/* Right — action buttons */}
      <div className="flex items-center gap-1">
        {/* Always-on-top pin: pinned reads as a bordered button with an accent icon
            (shape and color, never color alone). */}
        <Button
          variant={alwaysOnTop ? 'secondary' : 'ghost'}
          size="sm"
          onClick={handlePinToggle}
          title={alwaysOnTop ? 'Unpin window (currently on top)' : 'Pin window on top'}
          className={ICON_BUTTON}
          aria-label={alwaysOnTop ? 'Unpin window' : 'Pin window on top'}
        >
          <svg className={`w-4 h-4${alwaysOnTop ? ' text-primary' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 17v5" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 10.76a2 2 0 01-1.11 1.79l-1.78.9A2 2 0 005 15.24V16a1 1 0 001 1h12a1 1 0 001-1v-.76a2 2 0 00-1.11-1.79l-1.78-.9A2 2 0 0115 10.76V6h1a2 2 0 000-4H8a2 2 0 000 4h1z" />
          </svg>
        </Button>

        {/* Keyboard help */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setHelpOpen(!helpOpen)}
          title="Keyboard shortcuts (?)"
          className={ICON_BUTTON}
          aria-label="Show keyboard shortcuts"
        >
          <span className="w-5 h-5 flex items-center justify-center text-sm font-bold leading-none select-none" aria-hidden="true">?</span>
        </Button>

        {/* Settings gear */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setSettingsOpen(!settingsOpen)}
          title="Settings (Ctrl+,)"
          className={ICON_BUTTON}
          aria-label="Open settings"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
        </Button>
      </div>
    </div>
  );
}
