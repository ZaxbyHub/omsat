/**
 * Acceptance check AC2 (#86, NEW-SURFACE).
 *
 * Real App/useAudioRecorder callbacks distinguish a zero-sample tap, captured
 * silence, an exhausted interval failure, and a successful retry. Evidence is
 * linked to the take and interval and never includes recognized clinical text.
 */
import { describe, it, expect, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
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

describe('AC2 (#86): each recording outcome has truthful, attempt-scoped status', () => {
  it('separates zero samples, silence, a lost interval and successful retry with the actual input label', async () => {
    const tracks = [
      makeCaptureTrack('Synthetic microphone tap'),
      makeCaptureTrack('Synthetic microphone silent'),
      makeCaptureTrack('Synthetic microphone failed'),
      makeCaptureTrack('Synthetic microphone retry'),
    ];
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(mediaStream(tracks[0]))
      .mockResolvedValueOnce(mediaStream(tracks[1]))
      .mockResolvedValueOnce(mediaStream(tracks[2]))
      .mockResolvedValueOnce(mediaStream(tracks[3]));
    const transcribeCommit = vi.fn()
      .mockRejectedValueOnce(new Error('synthetic offline interval'))
      .mockResolvedValue({ text: 'Synthetic retry transcript' });
    const transcribeAudio = vi.fn(async (audio: Uint8Array) => (
      isFullCaptureWindow(audio) ? transcribeCommit() : { text: '' }
    ));
    installCaptureHarness(getUserMedia, transcribeAudio);
    renderCaptureApp();

    // An empty tap must not be reported as a captured but silent take.
    await activate('Start Recording');
    await screen.findByRole('status', { name: 'Microphone status' });
    expect(captureStatus()).toHaveTextContent(/Recording.*Synthetic microphone tap/);
    await activate('Stop Recording');
    await screen.findByRole('button', { name: 'Start Recording' });
    expect(await screen.findByText(/No audio captured for take 1/)).toBeVisible();
    expect(screen.queryByText(/No speech detected for take 1/)).not.toBeInTheDocument();
    expect(transcribeAudio).not.toHaveBeenCalled();

    // Captured samples with no speech are a separate outcome.
    await activate('Start Recording');
    expect(captureStatus()).toHaveTextContent(/Recording.*Synthetic microphone silent/);
    await act(async () => { feedSamples(processorForAttempt(1), 4, 0); });
    await activate('Stop Recording');
    await screen.findByRole('button', { name: 'Start Recording' });
    expect(await screen.findByText(/No speech detected for take 2/)).toBeVisible();
    expect(screen.queryByText(/No audio captured for take 2/)).not.toBeInTheDocument();
    expect(transcribeAudio).not.toHaveBeenCalled();

    // A failed submitted interval is identified once by take and window.
    await activate('Start Recording');
    expect(captureStatus()).toHaveTextContent(/Recording.*Synthetic microphone failed/);
    await act(async () => {
      feedSamples(processorForAttempt(2), 79, 0.5);
      await Promise.resolve();
    });
    expect(await within(captureRegions().assertive).findByText(/Audio from take 3, window 1 was lost/)).toBeVisible();
    expect(transcribeCommit).toHaveBeenCalledTimes(1);
    await activate('Stop Recording');
    await screen.findByRole('button', { name: 'Start Recording' });
    await screen.findByText(/Recording stopped/i);

    // Retrying makes the new stream's actual track label and timer authoritative.
    // The previous loss remains associated with take 3 while the retry proceeds.
    await activate('Start Recording');
    expect(captureStatus()).toHaveTextContent(/Recording.*Synthetic microphone retry/);
    expect(within(captureRegions().assertive).getByText(/Audio from take 3, window 1 was lost/)).toBeVisible();
    await act(async () => {
      feedSamples(processorForAttempt(3), 79, 0.5);
      await Promise.resolve();
    });
    await waitFor(() => expect(useAppStore.getState().transcript).toContain('Synthetic retry transcript'));
    expect(captureStatus()).toHaveTextContent(/Recording.*Synthetic microphone retry/);
    expect(within(captureRegions().assertive).getByText(/Audio from take 3, window 1 was lost/)).toBeVisible();
    expect(useAppStore.getState().recordingStatus).toBe('recording');

    await activate('Stop Recording');
    await screen.findByRole('button', { name: 'Start Recording' });
    for (const track of tracks) expect(track.stop).toHaveBeenCalledTimes(1);
  });
});
