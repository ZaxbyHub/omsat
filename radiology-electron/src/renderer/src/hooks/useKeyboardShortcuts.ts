import { useEffect } from 'react';
import { useAppStore } from '../stores/appStore';

export function useKeyboardShortcuts() {
  const {
    isRecording,
    requestClear,
    setSettingsOpen,
    settingsOpen,
    setTrainingModeEnabled,
    trainingModeEnabled,
    setHelpOpen,
    helpOpen,
  } = useAppStore();

  useEffect(() => {
    // A shortcut whose target is (or sits inside) a button belongs to that
    // button: Space must activate the focused control, not toggle recording,
    // and the same confusion applies to the other activator keys
    // (issue #18, F-065).
    const targetIsButton = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      return !!target && typeof target.closest === 'function' && !!target.closest('button');
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore if in an input field
      if (e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement ||
          e.target instanceof HTMLSelectElement) {
        return;
      }

      // Space: Toggle recording
      if (e.code === 'Space' && !e.repeat) {
        if (targetIsButton(e)) return;
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('toggle-recording'));
      }

      // Escape: Stop recording, or clear transcript when idle. The idle
      // branch routes through the same two-step arm as the New Session
      // button — one Escape press can no longer wipe the session
      // (issue #18, F-061b), and a held-down repeat key does nothing.
      if (e.code === 'Escape') {
        e.preventDefault();
        if (e.repeat) return;
        if (isRecording) {
          window.dispatchEvent(new CustomEvent('toggle-recording'));
        } else {
          requestClear();
        }
      }

      // F2: Toggle training mode
      if (e.code === 'F2' && !e.repeat) {
        if (targetIsButton(e)) return;
        e.preventDefault();
        setTrainingModeEnabled(!trainingModeEnabled);
      }

      // Ctrl+,: Toggle settings panel
      if (e.ctrlKey && e.code === 'Comma' && !e.repeat) {
        if (targetIsButton(e)) return;
        e.preventDefault();
        setSettingsOpen(!settingsOpen);
      }

      // ?: Toggle keyboard help overlay
      if (e.code === 'Slash' && e.shiftKey && !e.repeat) {
        if (targetIsButton(e)) return;
        e.preventDefault();
        setHelpOpen(!helpOpen);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isRecording, settingsOpen, trainingModeEnabled, helpOpen,
      requestClear, setSettingsOpen, setTrainingModeEnabled, setHelpOpen]);
}
