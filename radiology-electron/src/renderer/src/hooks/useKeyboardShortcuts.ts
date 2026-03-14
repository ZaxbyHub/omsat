import { useEffect } from 'react';
import { useAppStore } from '../stores/appStore';

export function useKeyboardShortcuts() {
  const {
    isRecording,
    setTranscript,
    setSettingsOpen,
    settingsOpen,
    setTrainingModeEnabled,
    trainingModeEnabled,
    setHelpOpen,
    helpOpen,
  } = useAppStore();

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ignore if in an input field
      if (e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement ||
          e.target instanceof HTMLSelectElement) {
        return;
      }

      // Space: Toggle recording
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('toggle-recording'));
      }

      // Escape: Stop recording, or clear transcript when idle
      if (e.code === 'Escape') {
        e.preventDefault();
        if (isRecording) {
          window.dispatchEvent(new CustomEvent('toggle-recording'));
        } else {
          setTranscript('');
        }
      }

      // F2: Toggle training mode
      if (e.code === 'F2') {
        e.preventDefault();
        setTrainingModeEnabled(!trainingModeEnabled);
      }

      // Ctrl+,: Toggle settings panel
      if (e.ctrlKey && e.code === 'Comma') {
        e.preventDefault();
        setSettingsOpen(!settingsOpen);
      }

      // ?: Toggle keyboard help overlay
      if (e.code === 'Slash' && e.shiftKey) {
        e.preventDefault();
        setHelpOpen(!helpOpen);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isRecording, settingsOpen, trainingModeEnabled, helpOpen,
      setTranscript, setSettingsOpen, setTrainingModeEnabled, setHelpOpen]);
}
