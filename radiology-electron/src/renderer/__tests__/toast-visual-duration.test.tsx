import { describe, expect, it, vi } from 'vitest';
import { act, screen, within } from '@testing-library/react';
import {
  activate,
  captureRegions,
  feedSamples,
  installCaptureHarness,
  makeCaptureTrack,
  mediaStream,
  processorForAttempt,
  renderCaptureApp,
} from './closeout-capture-harness';

async function recordFailedTake(blocks: number, stepped: boolean) {
  const track = makeCaptureTrack('Synthetic microphone');
  const transcribeAudio = vi.fn(async () => { throw new Error('synthetic offline interval'); });
  installCaptureHarness(vi.fn().mockResolvedValue(mediaStream(track)), transcribeAudio);
  renderCaptureApp();
  await screen.findByRole('button', { name: 'Start Recording' });
  await activate('Start Recording');
  const processor = processorForAttempt(0);
  if (stepped) {
    for (let block = 0; block < blocks; block += 1) {
      await act(async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 10));
        feedSamples(processor, 1, 0.5);
      });
    }
  } else {
    await act(async () => { feedSamples(processor, blocks, 0.5); });
  }
  await activate('Stop Recording');
  const alert = await within(captureRegions().assertive).findByText(/Audio from take 1, window 1 was lost/);
  const missing = await screen.findByRole('list', { name: 'Missing audio' });
  await screen.findByRole('button', { name: 'Start Recording' });
  expect(track.stop).toHaveBeenCalled();
  expect(track.readyState).toBe('ended');
  expect(transcribeAudio).toHaveBeenCalled();
  return { alert, missing };
}

function expectOneAndHalfSeconds(element: HTMLElement) {
  expect(element).toHaveTextContent('seconds 0.0–1.5');
}

describe('audio-loss visual duration', () => {
  it.each([false, true])('shows the same duration with stepped delivery %s', async (stepped) => {
    const { alert, missing } = await recordFailedTake(6, stepped);
    expectOneAndHalfSeconds(alert);
    expectOneAndHalfSeconds(missing);
  });

  it('rejects the expected duration when a block is missing', async () => {
    const { alert, missing } = await recordFailedTake(5, false);
    expect(alert).toHaveTextContent('seconds 0.0–1.3');
    expect(missing).toHaveTextContent('seconds 0.0–1.3');
    expect(() => expectOneAndHalfSeconds(alert)).toThrow(/seconds 0\.0–1\.5/);
    expect(() => expectOneAndHalfSeconds(missing)).toThrow(/seconds 0\.0–1\.5/);
  });
});
