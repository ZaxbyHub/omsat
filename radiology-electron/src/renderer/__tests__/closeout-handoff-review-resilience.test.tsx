import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useAudioRecorder } from '../src/hooks/useAudioRecorder';
import { useAppStore } from '../src/stores/appStore';
import {
  activate, captureRegions, feedSamples, installCaptureHarness, makeCaptureTrack,
  mediaStream, processorForAttempt, renderCaptureApp,
} from './closeout-capture-harness';

// The <main> region contains the handoff panel. Toasts are rendered in a body
// portal, so assertions here require durable review evidence in the work area.
function handoff() {
  return within(screen.getByRole('main'));
}

async function stopAndReview() {
  fireEvent.click(handoff().getByRole('button', { name: /stop and review/i }));
  await waitFor(() => expect(useAppStore.getState().recordingStatus).toBe('idle'));
}

function prepareNote() {
  act(() => {
    useAppStore.getState().clearSession();
    useAppStore.getState().setTranscript('Synthetic prior note.');
  });
}

it('keeps capture loss keys distinct across recorder remounts', async () => {
  const notifications: { message: string; replacementKey?: string }[] = [];
  const reviewKeys: string[] = [];

  for (const label of ['First recorder', 'Remounted recorder']) {
    const track = makeCaptureTrack(label);
    const transcribe = vi.fn(async () => { throw new Error(`${label} transcription failed`); });
    installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);

    const recorder = renderHook(() => useAudioRecorder({
      onCaptureLoss: (message, replacementKey) => notifications.push({ message, replacementKey }),
    }));

    await act(async () => { await recorder.result.current.startRecording(); });
    await act(async () => { feedSamples(processorForAttempt(0), 8, 0.5); });
    await act(async () => { await recorder.result.current.stopRecording(); });

    expect(useAppStore.getState().handoffReview.outcome).toBe('incomplete');
    const lossKey = Object.keys(useAppStore.getState().handoffReview.losses)
      .find((key) => key.startsWith('capture-loss:'));
    expect(lossKey).toMatch(/^capture-loss:\d+$/);
    if (!lossKey) throw new Error('capture loss was not recorded in the handoff review');
    reviewKeys.push(lossKey);
    recorder.unmount();
  }

  expect(notifications).toHaveLength(2);
  expect(notifications[0].message).toMatch(/take 1/);
  expect(notifications[1].message).toMatch(/take 1/);
  expect(notifications.map(({ replacementKey }) => replacementKey)).toEqual(reviewKeys);
  expect(new Set(reviewKeys).size).toBe(2);
});

it('retains the earlier missing interval after its toast is dismissed and a later take succeeds', async () => {
  const first = makeCaptureTrack('Synthetic first take');
  const second = makeCaptureTrack('Synthetic second take');
  const getUserMedia = vi.fn()
    .mockResolvedValueOnce(mediaStream(first))
    .mockResolvedValueOnce(mediaStream(second));
  const transcribe = vi.fn()
    .mockRejectedValueOnce(new Error('synthetic interval loss'))
    .mockResolvedValue({ text: 'Clean second take.' });
  installCaptureHarness(getUserMedia, transcribe);
  renderCaptureApp();
  prepareNote();

  await activate('Start Recording');
  await act(async () => { feedSamples(processorForAttempt(0), 8, 0.5); });
  await stopAndReview();
  expect(await handoff().findByText(/review incomplete/i)).toBeVisible();
  expect(handoff().getByText(/take\s*1.*(?:window\s*1|seconds\s*0)/i)).toBeVisible();

  const alerts = captureRegions().assertive;
  expect(alerts).toHaveTextContent(/take 1.*(?:window 1|seconds 0)/i);
  fireEvent.click(within(alerts).getByRole('button', { name: /dismiss notification/i }));
  await waitFor(() => expect(alerts).not.toHaveTextContent(/take 1.*(?:window 1|seconds 0)/i));

  await activate('Start Recording');
  await act(async () => { feedSamples(processorForAttempt(1), 8, 0.5); });
  await stopAndReview();
  expect(handoff().getByText(/review incomplete/i)).toBeVisible();
  expect(handoff().getByText(/take\s*1.*(?:window\s*1|seconds\s*0)/i)).toBeVisible();
  expect(handoff().queryByText(/ready to review/i)).not.toBeInTheDocument();
  expect(handoff().getByRole('textbox', { name: 'Transcript' }))
    .toHaveValue('Synthetic prior note. Clean second take.');
  expect(first.stop).toHaveBeenCalledTimes(1);
  expect(second.stop).toHaveBeenCalledTimes(1);
});

it('keeps a disconnected take incomplete after its final window succeeds', async () => {
  const track = makeCaptureTrack('Synthetic disconnected microphone');
  installCaptureHarness(vi.fn(async () => mediaStream(track)), vi.fn(async () => ({ text: 'Final text.' })));
  renderCaptureApp();
  prepareNote();

  await activate('Start Recording');
  await act(async () => { feedSamples(processorForAttempt(0), 8, 0.5); });
  await act(async () => { track.fire('ended'); });
  await waitFor(() => expect(useAppStore.getState().recordingStatus).toBe('idle'));
  expect(await handoff().findByText(/review incomplete/i)).toBeVisible();
  expect(handoff().getByText(/disconnect/i)).toBeVisible();
  expect(handoff().queryByText(/ready to review/i)).not.toBeInTheDocument();
  expect(track.stop).toHaveBeenCalledTimes(1);
});

it('does not mark a prior note ready when microphone start fails', async () => {
  const denied = Object.assign(new Error('synthetic permission denial'), { name: 'NotAllowedError' });
  const getUserMedia = vi.fn().mockRejectedValue(denied);
  installCaptureHarness(getUserMedia);
  renderCaptureApp();
  prepareNote();

  await activate('Start Recording');
  expect(await screen.findByRole('button', { name: 'Retry microphone' })).toBeVisible();
  expect(handoff().queryByText(/ready to review/i)).not.toBeInTheDocument();
  expect(handoff().getByRole('textbox', { name: 'Transcript' })).toHaveValue('Synthetic prior note.');
});

it('marks a settled take incomplete when native stop cleanup rejects', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  installCaptureHarness(vi.fn(async () => mediaStream(track)), vi.fn(async () => ({ text: 'Final text.' })));
  vi.mocked(window.electronAPI.stopRecording).mockRejectedValueOnce(new Error('synthetic cleanup failure'));
  renderCaptureApp();
  prepareNote();

  await activate('Start Recording');
  await act(async () => { feedSamples(processorForAttempt(0), 8, 0.5); });
  await stopAndReview();
  expect(await handoff().findByText(/review incomplete/i)).toBeVisible();
  expect(handoff().queryByText(/ready to review/i)).not.toBeInTheDocument();
  expect(handoff().getByRole('textbox', { name: 'Transcript' })).toHaveValue('Synthetic prior note. Final text.');
  expect(track.stop).toHaveBeenCalledTimes(1);
});

it('does not let an old final callback certify a replacement session with identical text', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  let finish!: (value: { text: string }) => void;
  const transcribe = vi.fn(() => new Promise<{ text: string }>(resolve => { finish = resolve; }));
  installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);
  renderCaptureApp();
  prepareNote();

  await activate('Start Recording');
  await act(async () => { feedSamples(processorForAttempt(0), 8, 0.5); });
  fireEvent.click(handoff().getByRole('button', { name: /stop and review/i }));
  await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));

  fireEvent.click(handoff().getByRole('button', { name: /new session/i }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /discard/i }));
  fireEvent.change(handoff().getByRole('textbox', { name: 'Transcript' }), {
    target: { value: 'Synthetic prior note.' },
  });
  await act(async () => { finish({ text: 'Obsolete final text.' }); });
  await waitFor(() => expect(useAppStore.getState().recordingStatus).toBe('idle'));
  expect(handoff().getByRole('textbox', { name: 'Transcript' })).toHaveValue('Synthetic prior note.');
  expect(handoff().queryByText(/ready to review/i)).not.toBeInTheDocument();
  expect(handoff().queryByText(/obsolete final text/i)).not.toBeInTheDocument();
  expect(track.stop).toHaveBeenCalledTimes(1);
});

it('reports an empty take without claiming that the previous note is ready', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  const transcribe = vi.fn(async () => ({ text: 'Unexpected' }));
  installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);
  renderCaptureApp();
  prepareNote();

  await activate('Start Recording');
  await stopAndReview();
  await waitFor(() => expect(captureRegions().polite).toHaveTextContent(/no audio captured/i));
  expect(handoff().queryByText(/ready to review/i)).not.toBeInTheDocument();
  expect(handoff().getByRole('textbox', { name: 'Transcript' })).toHaveValue('Synthetic prior note.');
  expect(transcribe).not.toHaveBeenCalled();
  expect(track.stop).toHaveBeenCalledTimes(1);
});

it('moves focus to the editor when accepting stop and never restarts capture on a repeated stop', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  const getUserMedia = vi.fn(async () => mediaStream(track));
  let finish!: (value: { text: string }) => void;
  const transcribe = vi.fn(() => new Promise<{ text: string }>(resolve => { finish = resolve; }));
  installCaptureHarness(getUserMedia, transcribe);
  renderCaptureApp();
  prepareNote();

  await activate('Start Recording');
  await act(async () => { feedSamples(processorForAttempt(0), 8, 0.5); });
  const stop = handoff().getByRole('button', { name: /stop and review/i });
  stop.focus();
  fireEvent.click(stop);
  expect(handoff().getByRole('textbox', { name: 'Transcript' })).toHaveFocus();
  await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
  fireEvent.click(stop);
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  const anotherControl = screen.getByRole('button', { name: /new session/i });
  anotherControl.focus();
  await act(async () => { finish({ text: 'Final text.' }); });
  await waitFor(() => expect(useAppStore.getState().recordingStatus).toBe('idle'));
  expect(anotherControl).toHaveFocus();
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect(track.stop).toHaveBeenCalledTimes(1);
});
