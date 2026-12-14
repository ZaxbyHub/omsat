import { useEffect } from 'react';
import { useAppStore } from '../stores/appStore';
import { routeAppShortcut } from '../ui/overlayStack';

function isEditableTarget(target: EventTarget | null): boolean {
  if (target instanceof Element &&
      !!target.closest('input, textarea, select, [role="textbox"]')) return true;
  if (!(target instanceof Element)) return false;
  const editingHost = target.closest('[contenteditable]');
  const declaredEditable = editingHost?.getAttribute('contenteditable')?.toLowerCase();
  return declaredEditable === '' || declaredEditable === 'true' || declaredEditable === 'plaintext-only' ||
    (target instanceof HTMLElement && target.isContentEditable);
}

function preservesSpaceActivation(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest(
    'button, [role="button"], a[href]'
  );
}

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
    const handleKeyDown = (e: KeyboardEvent) => {
      // Composition and widgets that already own the event keep their native behavior.
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || isEditableTarget(e.target)) return;

      if (e.code === 'Escape') {
        // Escape stops active recording; idle Escape never discards a session.
        if (isRecording) {
          e.preventDefault();
          if (!e.repeat) window.dispatchEvent(new CustomEvent('toggle-recording'));
        }
        return;
      }

      if (e.code === 'Space') {
        // Modified Space belongs to the platform or the focused control.
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        // Keep native activation, link scrolling, and form behavior. Outside those
        // controls Space retains its app meaning, but never reaches through a modal.
        if (preservesSpaceActivation(e.target)) return;
        if (routeAppShortcut('recording', e)) return;
        e.preventDefault();
        if (!e.repeat) window.dispatchEvent(new CustomEvent('toggle-recording'));
        return;
      }

      if (e.code === 'F2') {
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        if (routeAppShortcut('training', e)) return;
        e.preventDefault();
        if (!e.repeat) setTrainingModeEnabled(!trainingModeEnabled);
        return;
      }

      if (e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.code === 'Comma') {
        if (routeAppShortcut('settings', e)) return;
        e.preventDefault();
        if (!e.repeat) setSettingsOpen(!settingsOpen);
        return;
      }

      if (e.code === 'Slash' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (routeAppShortcut('help', e)) return;
        e.preventDefault();
        if (!e.repeat) setHelpOpen(!helpOpen);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isRecording, settingsOpen, trainingModeEnabled, helpOpen,
      setSettingsOpen, setTrainingModeEnabled, setHelpOpen]);
}
