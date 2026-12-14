import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TranscriptionPanel } from '../src/components/TranscriptionPanel';
import { useAppStore } from '../src/stores/appStore';

beforeEach(() => {
  useAppStore.getState().clearSession();
  useAppStore.setState({ isRecording: false, recordingStatus: 'idle', isProcessingChunk: false });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('orders actual writes when a later revision is copied before the earlier write settles', async () => {
  let sink = '';
  const releases: Array<() => void> = [];
  const writeText = vi.fn((text: string) => new Promise<void>(resolve => {
    releases.push(() => { sink = text; resolve(); });
  }));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  act(() => useAppStore.getState().setTranscript('first'));
  render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('first'));

  act(() => useAppStore.getState().setTranscript('second'));
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(writeText).toHaveBeenCalledTimes(1);
  await act(async () => { releases[0](); });
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
  expect(writeText).toHaveBeenLastCalledWith('second');
  expect(screen.queryByText(/copied/i)).not.toBeInTheDocument();
  await act(async () => { releases[1](); });
  expect(sink).toBe('second');
  expect(await screen.findByText(/copied/i)).toBeVisible();
});

it('does not launch a stale fallback or mark a same-text new session copied', async () => {
  let rejectFirst!: (reason: Error) => void;
  const writeText = vi.fn()
    .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectFirst = reject; }))
    .mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const fallback = vi.fn(() => true);
  Object.defineProperty(document, 'execCommand', { configurable: true, value: fallback });
  act(() => useAppStore.getState().setTranscript('same text'));
  render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));

  act(() => {
    useAppStore.getState().clearSession();
    useAppStore.getState().setTranscript('same text');
  });
  await act(async () => { rejectFirst(new Error('denied')); });
  expect(fallback).not.toHaveBeenCalled();
  expect(screen.queryByText(/copied/i)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(/copied/i)).toBeVisible();
});

it('clears an old copy confirmation when the note is edited, appended, or cleared', async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  act(() => useAppStore.getState().setTranscript('A'));
  render(<TranscriptionPanel />);
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(await screen.findByText(/copied/i)).toBeVisible();
  act(() => useAppStore.getState().appendTranscript('B'));
  expect(screen.queryByText(/copied/i)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(await screen.findByText(/copied/i)).toBeVisible();
  act(() => useAppStore.getState().setTranscript('edited'));
  expect(screen.queryByText(/copied/i)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /copy/i }));
  expect(await screen.findByText(/copied/i)).toBeVisible();
  act(() => useAppStore.getState().setTranscript(''));
  expect(screen.queryByText(/copied/i)).not.toBeInTheDocument();
});

it('does not let an earlier success timer clear a later revision’s success', async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  act(() => useAppStore.getState().setTranscript('A'));
  render(<TranscriptionPanel />);
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /copy/i })); });
  expect(screen.getByText(/copied/i)).toBeVisible();
  await act(async () => { vi.advanceTimersByTime(1000); });
  act(() => useAppStore.getState().setTranscript('B'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /copy/i })); });
  expect(screen.getByText(/copied/i)).toBeVisible();
  await act(async () => { vi.advanceTimersByTime(1001); });
  expect(screen.getByText(/copied/i)).toBeVisible();
  expect(writeText).toHaveBeenLastCalledWith('B');
});
