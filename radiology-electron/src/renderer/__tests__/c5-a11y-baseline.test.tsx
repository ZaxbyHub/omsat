/**
 * Acceptance check C5 (AC5) — class DISCRIMINATING (RED at base 94d0576).
 *
 * (1) fs-scan: the token `alert(` must appear in NO renderer source file
 *     under src/renderer/src (prefix `C5: alert(`).
 * (2) REAL StatusBar: role="status" + aria-live="polite" (prefix `C5: StatusBar`).
 * (3) REAL TranscriptionPanel: the transcript textarea must have an
 *     accessible name (prefix `C5: textarea`).
 * (4) REAL App with the recorder hook mocked to an error string: the
 *     role="alert" region (since issue #64 the assertive region of the error
 *     toast) contains the error text (prefix `C5: banner`).
 *     Sub-check (4) may already pass at base; (1)-(3) must fail there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

let mockRecorder: any = {
  startRecording: vi.fn(),
  stopRecording: vi.fn(),
  isRecording: false,
  audioLevel: 0,
  error: null,
  clearError: vi.fn(),
};

vi.mock('../src/hooks/useAudioRecorder', () => ({
  useAudioRecorder: () => mockRecorder,
}));
vi.mock('../src/hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: () => undefined,
}));
// StatusBar and TranscriptionPanel stay REAL (needed by sub-checks 2 and 3).
vi.mock('../src/components/ControlBar', () => ({ ControlBar: () => null }));
vi.mock('../src/components/RecordButton', () => ({ RecordButton: () => null }));
vi.mock('../src/components/TrainingMode', () => ({ TrainingMode: () => null }));
vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));
vi.mock('../src/components/LoadingScreen', () => ({ LoadingScreen: () => null }));
vi.mock('../src/components/KeyboardHelp', () => ({ KeyboardHelp: () => null }));
vi.mock('../src/components/SettingsPanel', () => ({ SettingsPanel: () => null }));

import App from '../src/App';
import { StatusBar } from '../src/components/StatusBar';
import { TranscriptionPanel } from '../src/components/TranscriptionPanel';
import { useAppStore } from '../src/stores/appStore';

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = dir + '/' + entry.name;
    if (entry.isDirectory()) listSourceFiles(p, out);
    else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) out.push(p);
  }
  return out;
}

// jsdom overrides the global URL (base http://localhost:3000), so resolve
// through node:url/node:path instead of `new URL(rel, import.meta.url)`.
const rendererSrcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

describe('C5 (AC5): renderer a11y baseline', () => {
  beforeEach(() => {
    mockRecorder = {
      startRecording: vi.fn(),
      stopRecording: vi.fn(),
      isRecording: false,
      audioLevel: 0,
      error: null,
      clearError: vi.fn(),
    };
    useAppStore.setState({
      transcript: '',
      isRecording: false,
      isProcessingChunk: false,
      backendInfo: null,
      backendReady: false,
      backendStatus: { state: 'initializing', message: 'Initializing...' },
    });
    (window as any).electronAPI.getBackendInfo = vi.fn(async () => ({
      runtime: 'Electron/Node',
      device: 'CPU',
      model: 'MedASR CTC',
      ready: true,
      status: 'ready',
      message: 'Ready',
    }));
  });

  it('(1) no alert( call anywhere in renderer source', () => {
    const offenders: string[] = [];
    for (const file of listSourceFiles(rendererSrcDir)) {
      if (readFileSync(file, 'utf-8').includes('alert(')) offenders.push(file);
    }
    expect(
      offenders.length === 0,
      `C5: alert( must not appear in any renderer source file (found ${offenders.length}: ${offenders.join(', ')})`
    ).toBe(true);
  });

  it('(2) StatusBar is a polite live region', () => {
    render(<StatusBar />);
    const status = document.querySelector('[role="status"]');
    expect(status !== null, 'C5: StatusBar must expose role=status').toBe(true);
    expect(
      (status as HTMLElement).getAttribute('aria-live'),
      'C5: StatusBar must set aria-live to polite'
    ).toBe('polite');
  });

  it('(3) transcript textarea has an accessible name', () => {
    render(<TranscriptionPanel />);
    const textbox = screen.getByRole('textbox') as HTMLTextAreaElement;
    const ariaLabel = (textbox.getAttribute('aria-label') || '').trim();
    const labelledBy = (textbox.getAttribute('aria-labelledby') || '').trim();
    const wrapperLabelText = (textbox.closest('label')?.textContent || '').trim();
    let labelForText = '';
    if (textbox.id) {
      const labelFor = document.querySelector(`label[for="${CSS.escape(textbox.id)}"]`);
      labelForText = (labelFor?.textContent || '').trim();
    }
    const hasName =
      ariaLabel.length > 0 ||
      labelledBy.length > 0 ||
      wrapperLabelText.length > 0 ||
      labelForText.length > 0;
    expect(
      hasName,
      'C5: transcript textarea must have an accessible name (aria-label, aria-labelledby, or an associated label element)'
    ).toBe(true);
  });

  it('(4) recorder errors render in the role=alert error toast', async () => {
    mockRecorder.error = 'Recording failed: microphone permission denied';
    render(<App />);
    await waitFor(() => {
      const banner = screen.queryByRole('alert');
      expect(
        banner !== null,
        'C5: banner — App must render a role=alert region for recorder errors (no window.alert)'
      ).toBe(true);
      expect(
        (banner as HTMLElement).textContent || '',
        'C5: banner must contain the recorder error text'
      ).toContain('Recording failed: microphone permission denied');
    });
  });
});
