/**
 * Acceptance check AC4 (issue #64) — class NEW-SURFACE.
 *
 * Contract: recorder notices and errors render through the vendored Toast's
 * always-mounted live regions (ToastProvider mounted inside App):
 *  - error notices ('dropped' chunk, 'disconnected' input, transcription and
 *    record-start failures) go to the assertive role=alert region and stay
 *    until the user dismisses them: no timer removes them;
 *  - info notices (silence, busy retry, window-pin and cleanup messages) go to
 *    the polite role=status region and auto-dismiss;
 *  - the live draft preview keeps its own polite role=status region and its
 *    visible draft-exclusion prefix (it is not a toast).
 *
 * The full REAL App is mounted; only the browser/electron seams are stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act, screen, within } from '@testing-library/react';
import { useAppStore, type RecorderNotice } from '../src/stores/appStore';
import { TOAST_DURATION_MS, TOAST_EXIT_MS } from '../src/ui/Toast';
import App from '../src/App';
import { installCaptureHarness, makeCaptureTrack, mediaStream } from './closeout-capture-harness';

function installElectronAPI(): void {
  (window as any).electronAPI = {
    transcribeAudio: vi.fn(async () => ({ text: '' })),
    startRecording: vi.fn(async () => undefined),
    stopRecording: vi.fn(async () => undefined),
    getBackendInfo: vi.fn(async () => ({
      runtime: 'R', device: 'CPU', model: 'M', ready: true, status: 'ready', message: 'Ready',
    })),
    on: vi.fn((_channel: string, _cb: unknown) => () => undefined),
    setAlwaysOnTop: vi.fn(async () => undefined),
    restartBackend: vi.fn(async () => undefined),
  };
}

function installMediaDevices(): void {
  (navigator as any).mediaDevices = {
    getUserMedia: vi.fn(async () => ({ getTracks: () => [], getAudioTracks: () => [] })),
    enumerateDevices: vi.fn(async () => [{ deviceId: 'real-1', label: 'Mic', kind: 'audioinput' }]),
    addEventListener: () => () => undefined,
    removeEventListener: () => undefined,
  };
}

function resetStore(): void {
  useAppStore.setState({
    transcript: '',
    draftText: '',
    isRecording: false,
    settingsOpen: false,
    helpOpen: false,
    trainingModeEnabled: false,
    backendReady: true,
    backendStatus: { state: 'ready', message: 'Ready' },
    recorderNotice: null,
  });
}

/** The toast viewport's two always-mounted regions (portaled to document.body). */
function regions(): { polite: HTMLElement; assertive: HTMLElement } {
  const viewport = document.querySelector('.ui-toast-viewport') as HTMLElement;
  expect(viewport, 'AC4: the toast viewport must be mounted by App').not.toBeNull();
  return {
    polite: viewport.querySelector('[role="status"]') as HTMLElement,
    assertive: viewport.querySelector('[role="alert"]') as HTMLElement,
  };
}

function notify(notice: RecorderNotice): void {
  act(() => {
    useAppStore.getState().setRecorderNotice(notice);
  });
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('AC4 (issue #64): notices and errors render through the Toast live regions', () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    installElectronAPI();
    installMediaDevices();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('both live regions are mounted (and empty) before any message, so the first one is announced', () => {
    render(<App />);
    const { polite, assertive } = regions();
    expect(polite).toHaveAttribute('aria-live', 'polite');
    expect(assertive).toHaveAttribute('aria-live', 'assertive');
    expect(polite.textContent).toBe('');
    expect(assertive.textContent).toBe('');
  });

  for (const notice of [
    { kind: 'dropped', text: 'Chunk dropped — backend stayed busy' },
    { kind: 'disconnected', text: 'Microphone disconnected — recording stopped' },
  ] as RecorderNotice[]) {
    it(`a '${notice.kind}' notice is an assertive error that stays until dismissed`, () => {
      vi.useFakeTimers();
      render(<App />);
      notify(notice);
      const { polite, assertive } = regions();
      expect(assertive.textContent).toContain(notice.text);
      expect(polite.textContent).not.toContain(notice.text);

      advance(TOAST_DURATION_MS * 6);
      expect(assertive.textContent, 'AC4: no timer may remove an error toast').toContain(notice.text);

      fireEvent.click(within(assertive).getByRole('button', { name: 'Dismiss notification' }));
      advance(TOAST_EXIT_MS + 50);
      expect(assertive.textContent).not.toContain(notice.text);
    });
  }

  for (const notice of [
    { kind: 'silence', text: 'No speech detected in the last chunk' },
    { kind: 'busy', text: 'Backend busy — retrying chunk' },
    { kind: 'info', text: 'Window pin failed' },
  ] as RecorderNotice[]) {
    it(`a '${notice.kind}' notice is a polite info toast that auto-dismisses`, () => {
      vi.useFakeTimers();
      render(<App />);
      notify(notice);
      const { polite, assertive } = regions();
      expect(polite.textContent).toContain(notice.text);
      expect(assertive.textContent).not.toContain(notice.text);

      advance(TOAST_DURATION_MS - 100);
      expect(polite.textContent, 'still shown just before the duration').toContain(notice.text);
      advance(100 + TOAST_EXIT_MS + 50);
      expect(polite.textContent, 'AC4: an info notice auto-dismisses').not.toContain(notice.text);
    });
  }

  it('an error survives a burst of info notices (the toast cap never drops it)', () => {
    vi.useFakeTimers();
    render(<App />);
    notify({ kind: 'dropped', text: 'Chunk dropped — backend stayed busy' });
    for (let i = 0; i < 8; i += 1) notify({ kind: 'info', text: `info ${i}` });
    const { assertive } = regions();
    expect(assertive.textContent).toContain('Chunk dropped — backend stayed busy');
    advance(TOAST_DURATION_MS * 3);
    expect(assertive.textContent).toContain('Chunk dropped — backend stayed busy');
  });

  it.each(['permission', 'engine'] as const)('a record-start %s failure is a persistent assertive error', async (failure) => {
    const track = makeCaptureTrack('Synthetic microphone');
    const retryTrack = makeCaptureTrack('Synthetic retry microphone');
    const reason = failure === 'permission' ? 'microphone busy' : 'device busy';
    const getUserMedia = vi.fn(async () => mediaStream(retryTrack));
    const startRecording = vi.fn(async () => undefined);
    if (failure === 'permission') {
      getUserMedia.mockRejectedValueOnce(new Error(reason));
    } else {
      getUserMedia.mockResolvedValueOnce(mediaStream(track));
      startRecording.mockRejectedValueOnce(new Error(reason));
    }
    installCaptureHarness(getUserMedia);
    window.electronAPI.startRecording = startRecording;
    vi.useFakeTimers();
    render(<App />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start Recording' }));
    });
    // Flush the rejected start and its catch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const { assertive } = regions();
    expect(startRecording).toHaveBeenCalledTimes(failure === 'engine' ? 1 : 0);
    expect(track.stop).toHaveBeenCalledTimes(failure === 'engine' ? 1 : 0);
    expect(assertive.textContent).toContain(`Recording failed: ${reason}`);
    expect(assertive.querySelectorAll('[data-toast-id]')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Retry microphone' })).toHaveLength(1);
    const shown = assertive.textContent;
    advance(TOAST_DURATION_MS * 4);
    expect(assertive.textContent, 'AC4: a record failure is never timed out').toBe(shown);

    const lost = 'Audio from a previous take was lost';
    notify({ kind: 'dropped', text: lost });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry microphone' }));
    });
    expect(screen.getByRole('status', { name: 'Microphone status' })).toHaveTextContent(/Recording.*Synthetic retry microphone/);
    expect(assertive.textContent).not.toContain(`Recording failed: ${reason}`);
    expect(assertive.textContent).toContain(lost);
    expect(startRecording).toHaveBeenCalledTimes(failure === 'engine' ? 2 : 1);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop Recording' }));
    });
    expect(retryTrack.stop).toHaveBeenCalledTimes(1);
  });

  it('the draft preview keeps its own polite status region and a visible draft-exclusion prefix', () => {
    useAppStore.setState({ draftText: 'pending words' });
    render(<App />);
    const draft = screen.getByTestId('draft-text');
    const region = draft.closest('[role="status"]') as HTMLElement;
    expect(region, 'the draft sits inside a role=status region').not.toBeNull();
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region.closest('.ui-toast-viewport'), 'the draft is not a toast').toBeNull();
    const prefix = within(draft).getByText(/not yet final/i);
    expect(prefix).not.toHaveClass('sr-only');
    expect(prefix).toBeVisible();
    // Visually distinct from the committed transcript: muted (tertiary) italic text.
    expect(draft).toHaveClass('italic');
    expect(draft).toHaveClass('text-text-tertiary');
    expect(region.textContent).toMatch(/Draft, not yet final — excluded from copy:\s*pending words/);
  });
});
