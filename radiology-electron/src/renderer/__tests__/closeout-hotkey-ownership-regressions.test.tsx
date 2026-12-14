import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { useKeyboardShortcuts } from '../src/hooks/useKeyboardShortcuts';
import { useAppStore } from '../src/stores/appStore';
import { Dialog } from '../src/ui';
import { KeyboardHelp } from '../src/components/KeyboardHelp';

function KeyboardHarness() {
  useKeyboardShortcuts();
  const { helpOpen, setHelpOpen, trainingModeEnabled } = useAppStore();

  return (
    <>
      <button type="button" onClick={() => setHelpOpen(true)}>Open Help</button>
      <span data-testid="training-state">{String(trainingModeEnabled)}</span>
      <a href="#destination">Keyboard link</a>
      <div role="button" tabIndex={0}>Custom control</div>
      <Dialog
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        closeShortcut="help"
        title="Keyboard Shortcuts"
      >
        <input aria-label="Editable note" />
        <button type="button">Close Help</button>
      </Dialog>
    </>
  );
}

function dispatchKeyDown(target: Element | Window, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  fireEvent(target, event);
  return event;
}

function resetKeyboardState(): void {
  useAppStore.setState({
    isRecording: false,
    recordingStatus: 'idle',
    helpOpen: false,
    settingsOpen: false,
    trainingModeEnabled: false,
  });
}

describe('keyboard shortcut ownership follow-up', () => {
  beforeEach(() => {
    localStorage.clear();
    resetKeyboardState();
  });

  it('closes only on a non-repeating matching chord from the dialog or its actual opener', () => {
    render(<KeyboardHarness />);
    const opener = screen.getByRole('button', { name: 'Open Help' });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeInTheDocument();

    const closeButton = screen.getByRole('button', { name: 'Close Help' });
    const repeated = dispatchKeyDown(closeButton, {
      code: 'Slash', key: '?', shiftKey: true, repeat: true,
    });
    expect(repeated.defaultPrevented).toBe(true);
    expect(screen.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeInTheDocument();

    const fromOpener = dispatchKeyDown(opener, {
      code: 'Slash', key: '?', shiftKey: true,
    });
    expect(fromOpener.defaultPrevented).toBe(true);
    expect(screen.queryByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeNull();
  });

  it('does not treat the default body opener as owning page shortcuts', () => {
    render(<KeyboardHarness />);
    expect(document.activeElement).toBe(document.body);

    const openingChord = dispatchKeyDown(window, {
      code: 'Slash', key: '?', shiftKey: true,
    });
    expect(openingChord.defaultPrevented).toBe(true);
    expect(screen.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeInTheDocument();

    const outsideChord = dispatchKeyDown(screen.getByRole('button', { name: 'Open Help' }), {
      code: 'Slash', key: '?', shiftKey: true,
    });
    expect(outsideChord.defaultPrevented).toBe(true);
    expect(screen.getByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeInTheDocument();

    const dialogChord = dispatchKeyDown(screen.getByRole('button', { name: 'Close Help' }), {
      code: 'Slash', key: '?', shiftKey: true,
    });
    expect(dialogChord.defaultPrevented).toBe(true);
    expect(screen.queryByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeNull();
  });

  it('lets Escape cancel IME composition and leaves native default unprevented', () => {
    render(<KeyboardHarness />);
    const opener = screen.getByRole('button', { name: 'Open Help' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    const input = screen.getByRole('textbox', { name: 'Editable note' });

    const composingEscape = dispatchKeyDown(input, {
      code: 'Escape', key: 'Escape', isComposing: true,
    });
    expect(composingEscape.defaultPrevented).toBe(false);
    expect(dialog).toBeInTheDocument();

    const ordinaryEscape = dispatchKeyDown(input, { code: 'Escape', key: 'Escape' });
    expect(ordinaryEscape.defaultPrevented).toBe(false);
    expect(screen.queryByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeNull();
  });

  it('keeps app chords out of plaintext-only editing hosts', () => {
    render(<KeyboardHarness />);
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'plaintext-only');
    editor.tabIndex = 0;
    document.body.append(editor);
    try {
      editor.focus();
      const event = dispatchKeyDown(editor, { code: 'F2', key: 'F2' });
      expect(event.defaultPrevented).toBe(false);
      expect(useAppStore.getState().trainingModeEnabled).toBe(false);
    } finally {
      editor.remove();
    }
  });

  it('preserves unrelated modifier chords', () => {
    render(<KeyboardHarness />);
    const helpChord = dispatchKeyDown(window, {
      code: 'Slash', key: '/', shiftKey: true, ctrlKey: true,
    });
    expect(helpChord.defaultPrevented).toBe(false);
    expect(useAppStore.getState().helpOpen).toBe(false);

    const trainingChord = dispatchKeyDown(window, {
      code: 'F2', key: 'F2', ctrlKey: true,
    });
    expect(trainingChord.defaultPrevented).toBe(false);
    expect(useAppStore.getState().trainingModeEnabled).toBe(false);
  });

  it('lets a top Help dialog reject the covered Settings and Training chords', () => {
    render(<KeyboardHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Help' }));
    const target = screen.getByRole('button', { name: 'Close Help' });
    fireEvent.keyDown(target, { code: 'Comma', key: ',', ctrlKey: true });
    fireEvent.keyDown(target, { code: 'F2', key: 'F2' });
    expect(useAppStore.getState()).toMatchObject({
      helpOpen: true, settingsOpen: false, trainingModeEnabled: false,
    });
  });

  it.each(['Keyboard link', 'Custom control'])('preserves native Space on %s', name => {
    render(<KeyboardHarness />);
    const target = screen.getByText(name);
    const toggle = vi.fn();
    window.addEventListener('toggle-recording', toggle);
    try {
      const event = createEvent.keyDown(target, { code: 'Space', key: ' ' });
      fireEvent(target, event);
      expect(event.defaultPrevented).toBe(false);
      expect(toggle).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('toggle-recording', toggle);
    }
  });

  it('keeps Settings, Help and Training gated throughout active capture', () => {
    useAppStore.setState({ isRecording: true, recordingStatus: 'recording' });
    render(<KeyboardHarness />);
    fireEvent.keyDown(window, { code: 'Comma', key: ',', ctrlKey: true });
    fireEvent.keyDown(window, { code: 'Slash', key: '?', shiftKey: true });
    fireEvent.keyDown(window, { code: 'F2', key: 'F2' });
    expect(useAppStore.getState()).toMatchObject({
      isRecording: true, helpOpen: false, settingsOpen: false, trainingModeEnabled: false,
    });
  });

  it('describes the app shortcuts with the same Help labels used by the product', () => {
    useAppStore.setState({ helpOpen: true });
    render(<KeyboardHelp />);
    const dialog = screen.getByRole('dialog', { name: 'Keyboard Shortcuts' });
    expect(dialog).toHaveTextContent('Start / Stop recording when no control or dialog owns focus');
    expect(dialog).toHaveTextContent(/Toggle Training Mode; blocked by dialogs/);
    expect(dialog).toHaveTextContent(/Settings and this help close with their listed chords/);
  });
});
