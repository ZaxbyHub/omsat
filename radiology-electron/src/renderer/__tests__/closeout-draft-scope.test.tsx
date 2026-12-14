import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { TranscriptionPanel } from '../src/components/TranscriptionPanel';
import { useAppStore } from '../src/stores/appStore';

beforeEach(() => {
  useAppStore.getState().clearSession();
  useAppStore.setState({ isRecording: true, recordingStatus: 'recording', isProcessingChunk: false });
});

it('visibly labels excluded draft and copies only the committed text before and after settlement', async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const committed = 'Findings: 5 mm';
  act(() => {
    useAppStore.getState().setTranscript(committed);
    useAppStore.getState().setDraftText(' nodule in the left lung.');
  });
  render(<TranscriptionPanel />);

  const draftLabel = screen.getByText(/draft.*(exclud|not.*cop)/i);
  expect(draftLabel).toBeVisible();
  expect(screen.getByText(/committed.*(?:characters|chars).*14/i)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /copy.*(?:final|committed)/i }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(committed));

  act(() => {
    useAppStore.getState().appendTranscript('nodule in the left lung.');
    useAppStore.getState().setDraftText('');
    useAppStore.setState({ isRecording: false, recordingStatus: 'idle' });
  });
  const settled = useAppStore.getState().transcript;
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(settled));
  expect(settled).toContain('nodule in the left lung.');
});

it('does not copy when only a draft is present', () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  act(() => useAppStore.getState().setDraftText('A draft with no committed words.'));
  render(<TranscriptionPanel />);
  expect(screen.getByText(/draft.*(exclud|not.*cop)/i)).toBeVisible();
  const copy = screen.getByRole('button', { name: /copy/i });
  expect(copy.hasAttribute('disabled') || copy.getAttribute('aria-disabled') === 'true').toBe(true);
  fireEvent.click(copy);
  expect(writeText).not.toHaveBeenCalled();
});
