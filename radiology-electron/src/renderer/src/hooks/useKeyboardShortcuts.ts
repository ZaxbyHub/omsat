import { useEffect } from 'react';
import { useAppStore } from '../stores/appStore';

export function useKeyboardShortcuts() {
  const {
    isRecording,
    setRecording,
    setTranscript,
    setSettingsOpen,
    settingsOpen,
    setTrainingModeEnabled,
    trainingModeEnabled,
    setHelpOpen,
    helpOpen,
  } = useAppStore();

  useEffect(() => {
    const handleKeyDown = async (e: KeyboardEvent) => {
      // Ignore if in an input field
      if (e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement ||
          e.target instanceof HTMLSelectElement) {
        return;
      }

      // Space: Toggle recording
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        try {
          if (isRecording) {
            // We can't easily trigger the hook's stopRecording from here without context
            // So we rely on the App component to handle the actual logic if needed,
            // or dispatch a custom event.
            // For simplicity, let's just dispatch a window event that App.tsx listens to?
            // OR simpler: expose the logic via store? No, store shouldn't hold logic.
            // Let's dispatch a custom event 'toggle-recording'
            window.dispatchEvent(new CustomEvent('toggle-recording'));
          } else {
            window.dispatchEvent(new CustomEvent('toggle-recording'));
          }
        } catch (error) {
          console.error('Error toggling recording:', error);
        }
      }

      // Escape: Clear transcript or Stop
      if (e.code === 'Escape') {
        e.preventDefault();
        if (isRecording) {
           window.dispatchEvent(new CustomEvent('toggle-recording')); // Stop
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
  }, [isRecording, settingsOpen, trainingModeEnabled, helpOpen]);
}
