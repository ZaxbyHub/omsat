import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useAppStore } from '../src/stores/appStore';
import {
  activate, feedSamples, installCaptureHarness, makeCaptureTrack,
  mediaStream, processorForAttempt, renderCaptureApp,
} from './closeout-capture-harness';

it('waits for the final window and requires a separate copy after review', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  let finish!: (value: { text: string }) => void;
  const transcribe = vi.fn(() => new Promise<{ text: string }>(resolve => { finish = resolve; }));
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);
  renderCaptureApp();

  await activate('Start Recording');
  act(() => useAppStore.getState().setTranscript('First finding.'));
  await act(async () => { feedSamples(processorForAttempt(0), 8, 0.5); });
  fireEvent.click(screen.getByRole('button', { name: /stop and review/i }));
  await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
  expect(screen.getByText(/waiting.*final.*transcription/i)).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'Transcript' })).toBeEnabled();
  expect(screen.queryByText(/ready to review/i)).not.toBeInTheDocument();
  expect(writeText).not.toHaveBeenCalled();

  await act(async () => { finish({ text: 'Final finding.' }); });
  expect(await screen.findByText(/ready to review/i)).toBeVisible();
  const expected = useAppStore.getState().transcript;
  expect(expected).toContain('First finding.');
  expect(expected).toContain('Final finding.');
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(expected));
  expect(track.stop).toHaveBeenCalledTimes(1);
});

it('keeps a failed interval visible as incomplete after settlement', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  const transcribe = vi.fn().mockRejectedValue(new Error('synthetic interval failure'));
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);
  renderCaptureApp();

  await activate('Start Recording');
  act(() => useAppStore.getState().setTranscript('Text before the gap.'));
  await act(async () => { feedSamples(processorForAttempt(0), 8, 0.5); });
  fireEvent.click(screen.getByRole('button', { name: /stop and review/i }));
  expect(await screen.findByText(/review incomplete/i)).toBeVisible();
  expect(screen.getAllByText(/window\s+1|seconds\s+0/i).length).toBeGreaterThan(0);
  expect(screen.queryByText(/ready to review/i)).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'Transcript' })).toHaveValue('Text before the gap.');
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('Text before the gap.'));
  expect(screen.queryByText(/complete.*copied|copied.*complete/i)).not.toBeInTheDocument();
  expect(track.stop).toHaveBeenCalledTimes(1);
});

it('treats settled silence as resolved without fabricating a missing interval', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  const transcribe = vi.fn(async () => ({ text: '' }));
  installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);
  renderCaptureApp();

  await activate('Start Recording');
  act(() => useAppStore.getState().setTranscript('Existing note.'));
  await act(async () => { feedSamples(processorForAttempt(0), 8, 0); });
  fireEvent.click(screen.getByRole('button', { name: /stop and review/i }));
  expect(await screen.findByText(/ready to review/i)).toBeVisible();
  expect(screen.queryByText(/review incomplete/i)).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'Transcript' })).toHaveValue('Existing note.');
  expect(transcribe).not.toHaveBeenCalled();
  expect(track.stop).toHaveBeenCalledTimes(1);
});

it('ignores an old draft that finishes after the final result', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  let finishDraft!: (value: { text: string }) => void;
  let finishFinal!: (value: { text: string }) => void;
  const transcribe = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { finishDraft = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishFinal = resolve; }));
  installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);
  renderCaptureApp();
  await activate('Start Recording');
  await act(async () => { feedSamples(processorForAttempt(0), 24, 0.5); });
  await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: /stop and review/i }));
  await waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
  expect(screen.getByText(/waiting.*final.*transcription/i)).toBeVisible();
  await act(async () => { finishFinal({ text: 'Final text.' }); });
  expect(await screen.findByText(/ready to review/i)).toBeVisible();
  await act(async () => { finishDraft({ text: 'Stale draft.' }); });
  expect(screen.getByRole('textbox', { name: 'Transcript' })).toHaveValue('Final text.');
  expect(screen.queryByText('Stale draft.')).not.toBeInTheDocument();
  expect(screen.getByText(/ready to review/i)).toBeVisible();
  expect(track.stop).toHaveBeenCalledTimes(1);
});
