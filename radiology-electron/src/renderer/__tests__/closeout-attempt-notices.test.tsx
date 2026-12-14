/**
 * Acceptance check AC1 (#86, NEW-SURFACE).
 *
 * Real App and useAudioRecorder with synthetic getUserMedia streams. A device
 * denial is followed by a named retry. The first take loses a known inference
 * interval; a later disconnect ends during a quiet tail, and the loss remains
 * attributed to the first take. The old processor callback and track are then
 * delivered after a successful retry and must not alter its status or samples.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import { useAppStore } from '../src/stores/appStore';
import {
  activate,
  captureRegions,
  captureStatus,
  feedSamples,
  installCaptureHarness,
  isFullCaptureWindow,
  makeCaptureTrack,
  mediaStream,
  processorForAttempt,
  renderCaptureApp,
} from './closeout-capture-harness';

describe('AC1 (#86): microphone attempt notices and stale event ownership', () => {
  it('keeps one actionable retry per failure and preserves earlier interval loss across a quiet disconnect', async () => {
    const firstTrack = makeCaptureTrack('Synthetic microphone A');
    const quietTrack = makeCaptureTrack('Synthetic microphone B');
    const retryTrack = makeCaptureTrack('Synthetic microphone C');
    const denied = Object.assign(new Error('permission denied'), { name: 'NotAllowedError' });
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(denied)
      .mockResolvedValueOnce(mediaStream(firstTrack))
      .mockResolvedValueOnce(mediaStream(quietTrack))
      .mockResolvedValueOnce(mediaStream(retryTrack));
    const transcribeAudio = vi.fn(async (audio: Uint8Array) => (
      isFullCaptureWindow(audio) ? { error: 'SYNTHETIC_ENGINE_FAILURE' } : { text: '' }
    ));

    installCaptureHarness(getUserMedia, transcribeAudio);
    renderCaptureApp();

    await activate('Start Recording');
    expect(await screen.findByRole('button', { name: 'Retry microphone' })).toBeVisible();
    expect(screen.getAllByRole('button', { name: 'Retry microphone' })).toHaveLength(1);

    await activate('Retry microphone');
    expect(await screen.findByRole('status', { name: 'Microphone status' }))
      .toHaveTextContent(/Recording.*Synthetic microphone A/);
    const firstProcessor = processorForAttempt(0);
    const staleCallback = firstProcessor.onaudioprocess;
    expect(staleCallback).toBeTypeOf('function');

    // A full, speech-bearing interval fails in the inference path. Its evidence
    // must remain visible after a later attempt starts and the track disconnects.
    await act(async () => {
      feedSamples(firstProcessor, 79, 0.5);
      await Promise.resolve();
    });
    expect(await within(captureRegions().assertive).findByText(/Audio from take 2, window 1 was lost/)).toBeVisible();
    await activate('Stop Recording');
    await screen.findByRole('button', { name: 'Start Recording' });
    expect(firstTrack.stop).toHaveBeenCalledTimes(1);

    await activate('Start Recording');
    await screen.findByRole('status', { name: 'Microphone status' });
    const quietProcessor = processorForAttempt(1);
    await act(async () => {
      feedSamples(quietProcessor, 4, 0);
      quietTrack.fire('ended');
      await Promise.resolve();
    });

    expect(await screen.findByRole('status', { name: 'Microphone status' }))
      .toHaveTextContent(/Recording stopped.*Microphone disconnected/);
    expect(within(captureRegions().assertive).getByText(/Audio from take 2, window 1 was lost/)).toBeVisible();
    expect(screen.getAllByRole('button', { name: 'Retry microphone' })).toHaveLength(1);
    expect(quietTrack.stop).toHaveBeenCalledTimes(1);

    // The quiet tail is secondary evidence. It must not erase the primary
    // disconnect outcome or make the same attempt offer duplicate retry actions.
    expect(captureRegions().polite).toHaveTextContent(/quiet audio|no speech detected/i);

    await activate('Retry microphone');
    await screen.findByRole('status', { name: 'Microphone status' });
    expect(captureStatus()).toHaveTextContent(/Recording.*Synthetic microphone C/);
    const requestsBeforeLateCallback = transcribeAudio.mock.calls.length;

    act(() => {
      firstTrack.fire('ended');
      firstTrack.fire('mute');
      const samples = new Float32Array(4096).fill(0.5);
      for (let i = 0; i < 79; i += 1) {
        staleCallback?.({ inputBuffer: { getChannelData: () => samples } });
      }
    });

    expect(captureStatus()).toHaveTextContent(/Recording.*Synthetic microphone C/);
    expect(within(captureRegions().assertive).getByText(/Audio from take 2, window 1 was lost/)).toBeVisible();
    expect(transcribeAudio).toHaveBeenCalledTimes(requestsBeforeLateCallback);
    expect(useAppStore.getState().recordingStatus).toBe('recording');
    expect(retryTrack.stop).not.toHaveBeenCalled();
  });
});
