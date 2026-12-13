import { useEffect } from 'react';
import { useAppStore } from '../stores/appStore';

export function useKeyboardShortcuts() {
  const {
    isRecording,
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

      // Escape stops active recording; idle Escape never discards a session.
      if (e.code === 'Escape') {
        if (isRecording) { e.preventDefault(); if (!e.repeat) window.dispatchEvent(new CustomEvent('toggle-recording')); }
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
      setSettingsOpen, setTrainingModeEnabled, setHelpOpen]);
}
