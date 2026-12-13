import { act, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useAppStore } from '../src/stores/appStore';
import {
  activate,
  captureRegions,
  captureStatus,
  feedSamples,
  installCaptureHarness,
  makeCaptureTrack,
  mediaStream,
  processorForAttempt,
  renderCaptureApp,
} from './closeout-capture-harness';

it('scopes silence to the current window until the take is complete', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  const transcribe = vi.fn(async () => ({ text: 'Speech after silence.' }));
  installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);
  renderCaptureApp();

  await activate('Start Recording');
  const processor = processorForAttempt(0);
  await act(async () => { feedSamples(processor, 79, 0); });
  expect(captureRegions().polite).toHaveTextContent(/quiet audio skipped/i);
  expect(captureRegions().polite).not.toHaveTextContent(/No speech detected for take/);

  act(() => useAppStore.setState({
    backendReady: false,
    backendStatus: { state: 'error', message: 'Synthetic worker stopped' },
  }));
  expect(captureStatus()).toHaveTextContent(/Synthetic worker stopped/);
  expect(screen.getByRole('button', { name: 'Stop Recording' })).toBeEnabled();

  await act(async () => { feedSamples(processor, 75, 0.2); });
  await activate('Stop Recording');
  await waitFor(() => expect(useAppStore.getState().transcript).toContain('Speech after silence.'));
  expect(captureRegions().polite).not.toHaveTextContent(/No speech detected for take/);
});

it('groups consecutive lost windows into one persistent notice for the take', async () => {
  const track = makeCaptureTrack('Synthetic microphone');
  const transcribe = vi.fn().mockRejectedValue(new Error('Synthetic worker unavailable'));
  installCaptureHarness(vi.fn(async () => mediaStream(track)), transcribe);
  renderCaptureApp();

  await activate('Start Recording');
  await act(async () => { feedSamples(processorForAttempt(0), 154, 0.2); });
  await waitFor(() => expect(captureRegions().assertive).toHaveTextContent(/windows 1–2/));
  expect(captureRegions().assertive.querySelectorAll('[data-toast-id]')).toHaveLength(1);
  await activate('Stop Recording');
  expect(track.stop).toHaveBeenCalledTimes(1);
});
