import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { TranscriptionPanel } from '../src/components/TranscriptionPanel';
import { useAppStore } from '../src/stores/appStore';

beforeEach(() => {
  useAppStore.getState().clearSession();
  useAppStore.setState({ isRecording: false, recordingStatus: 'idle', isProcessingChunk: false });
});

it('highlights an orphaned separator without changing either the note or copied value', async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const orphan = ': No interval change';
  act(() => useAppStore.getState().setTranscript(orphan));
  render(<TranscriptionPanel />);

  expect(screen.getByText(/separator.*review|review.*separator/i)).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'Transcript' })).toHaveValue(orphan);
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(orphan));

  const labeled = 'Findings: No interval change';
  act(() => useAppStore.getState().setTranscript(labeled));
  expect(screen.queryByText(/separator.*review|review.*separator/i)).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'Transcript' })).toHaveValue(labeled);
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(labeled));
});
