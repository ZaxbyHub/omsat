/**
 * Supplementary wiring/migration tests for issue #17 (plan group G11).
 *
 * These are NOT frozen acceptance checks; they pin the runtime-wiring
 * contracts the frozen checks leave open (plan-critic rounds 1-3):
 *   1. source pins: the recorder commits quantized levels; the visualizer
 *      scales via levelAmplitude and the /100 division is gone;
 *   2. conditional inertness of the record-button wrapper;
 *   3. steady-state render rate (eager-bailout mechanism demonstration);
 *   4. stale-target splice commits nothing;
 *   5. three-occurrence middle-ordinal splice;
 *   6. persist migration drops unknown fields, keeps the two preferences.
 */
import { Profiler, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(resolve(here, rel), 'utf-8');

import { useAppStore } from '../src/stores/appStore';
import { quantizeLevel } from '../src/lib/audioLevel';
import { TrainingMode } from '../src/components/TrainingMode';

// ---- App-level tests use the established mock pattern (real store). ----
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
vi.mock('../src/components/ControlBar', () => ({ ControlBar: () => null }));
vi.mock('../src/components/TranscriptionPanel', () => ({ TranscriptionPanel: () => null }));
vi.mock('../src/components/AudioVisualizer', () => ({ AudioVisualizer: () => null }));
vi.mock('../src/components/LoadingScreen', () => ({ LoadingScreen: () => null }));
vi.mock('../src/components/KeyboardHelp', () => ({ KeyboardHelp: () => null }));
vi.mock('../src/components/SettingsPanel', () => ({ SettingsPanel: () => null }));
// NOTE: TrainingMode is NOT mocked in this file — tests 4 and 5 drive the
// real component; App tests render it harmlessly (disabled -> null).

import App from '../src/App';

describe('C11 supplementary (issue #17): wiring, inertness, render rate, splice, migration', () => {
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
      settingsOpen: false,
      helpOpen: false,
      trainingModeEnabled: false,
      selectedDevice: null,
      alwaysOnTop: false,
      backendInfo: null,
      backendReady: true,
      backendStatus: { state: 'ready', message: 'Ready' },
    });
    const api = window as any;
    api.electronAPI.getBackendInfo = vi.fn(async () => ({
      runtime: 'Electron/Node',
      device: 'CPU',
      model: 'MedASR CTC',
      ready: true,
      status: 'ready',
      message: 'Ready',
    }));
    api.electronAPI.on = vi.fn(() => () => undefined);
    api.electronAPI.getVocabularyTerms = vi.fn(async () => ({ corrections: {} }));
    api.electronAPI.addVocabularyTerm = vi.fn(async () => undefined);
    api.electronAPI.deleteVocabularyTerm = vi.fn(async () => undefined);
    api.electronAPI.restartBackend = vi.fn(async () => undefined);
  });

  it('(1) level pipeline wiring: recorder commits quantized levels; visualizer uses /255-bounded amplitude', () => {
    const recorderSrc = read('../src/hooks/useAudioRecorder.ts');
    const vizSrc = read('../src/components/AudioVisualizer.tsx');
    expect(
      /setAudioLevel\(\s*quantizeLevel\(/.test(recorderSrc),
      'C11: useAudioRecorder must commit quantized levels (setAudioLevel(quantizeLevel(...))) so steady-state input bails out of re-renders'
    ).toBe(true);
    expect(
      /levelAmplitude\(/.test(vizSrc),
      'C11: AudioVisualizer must derive amplitude via levelAmplitude (the /255-bounded helper)'
    ).toBe(true);
    expect(
      !/level\s*\/\s*100/.test(vizSrc),
      'C11: the old level/100 (any spacing) scaling must be gone from AudioVisualizer — raw analyser bytes are 0-255 and /100 overshot the bound 2.55x'
    ).toBe(true);
  });

  it('(2) record-button wrapper is click-inert exactly while !backendReady or training mode is open', () => {
    const { container } = render(<App />);
    // The wrapper's tier class is z-control since issue #64 (Lumen z-contract; was z-50).
    const inertSelector = '.z-control.pointer-events-none.opacity-50';
    expect(
      container.querySelector('.z-control'),
      'C11: the record-button wrapper (z-control) must render, so the inert checks below cannot pass vacuously'
    ).not.toBeNull();
    // backendReady=true, trainingModeEnabled=false (beforeEach): interactive.
    expect(
      container.querySelector(inertSelector),
      'C11: the record-button wrapper must NOT be inert while the backend is ready and training mode is closed'
    ).toBeNull();
    act(() => {
      useAppStore.setState({ trainingModeEnabled: true });
    });
    expect(
      container.querySelector(inertSelector),
      'C11: the record-button wrapper must be inert (pointer-events-none opacity-50) while training mode is open'
    ).not.toBeNull();
    act(() => {
      useAppStore.setState({ trainingModeEnabled: false, backendReady: false });
    });
    expect(
      container.querySelector(inertSelector),
      'C11: the record-button wrapper must be inert while the backend is not ready'
    ).not.toBeNull();
  });

  it('(3) steady-state level commits bail out of re-renders (≤2 commits across ten 100ms-style ticks)', () => {
    let setLevelRef: ((v: number) => void) | null = null;
    function Harness(): JSX.Element {
      // Steady state: the level STARTS inside the band (as after any real
      // dictation warm-up) and the ten ticks are in-band noise around it.
      const [level, setLevel] = useState(() => quantizeLevel(200));
      setLevelRef = setLevel;
      return <span data-testid="c11-level">{level}</span>;
    }
    const onRender = vi.fn();
    render(
      <Profiler id="c11-rate" onRender={onRender}>
        <Harness />
      </Profiler>
    );
    // Ten raw averages inside ONE 8-band bucket (192..223), committed exactly
    // like the production recorder does — one separate flush per tick.
    const rawsInOneBand = [200, 203, 206, 209, 212, 215, 218, 221, 222, 223];
    for (const raw of rawsInOneBand) {
      act(() => {
        setLevelRef!(quantizeLevel(raw));
      });
    }
    // Fixed path: identical quantized state → React eager-bails every flush
    // after mount (1 commit). The defective raw-commit path would yield ~11.
    expect(
      onRender.mock.calls.length <= 2,
      `C11: render-rate — steady-state quantized commits must bail out (≤2 Profiler commits incl. mount); saw ${onRender.mock.calls.length}`
    ).toBe(true);
    // Discrimination sanity: committing the RAW values (the E-AUDIO-003
    // behavior this test exists to forbid) would produce ~11 commits.
    const defectiveProbe = vi.fn();
    function RawHarness(): JSX.Element {
      const [level, setLevel] = useState(0);
      setLevelRef = setLevel;
      return <span data-testid="c11-raw">{level}</span>;
    }
    const { unmount } = render(
      <Profiler id="c11-raw-rate" onRender={defectiveProbe}>
        <RawHarness />
      </Profiler>
    );
    for (const raw of rawsInOneBand) {
      act(() => {
        setLevelRef!(raw);
      });
    }
    expect(
      defectiveProbe.mock.calls.length > 2,
      `C11: render-rate discrimination sanity — raw commits must NOT bail out (saw ${defectiveProbe.mock.calls.length})`
    ).toBe(true);
    unmount();
  });

  it('(4) stale-target submit commits nothing (no vocabulary write, no splice)', async () => {
    useAppStore.setState({ transcript: 'alpha beta', trainingModeEnabled: true });
    render(<TrainingMode />);
    await waitFor(() => expect(window.electronAPI.getVocabularyTerms).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByText('beta')[0]);
    // Interleaved mutation removes the target word entirely.
    act(() => {
      useAppStore.getState().setTranscript('alpha gamma');
    });
    fireEvent.change(screen.getByPlaceholderText('Enter correct spelling...'), {
      target: { value: 'GAMMA2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply once' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      (window as any).electronAPI.addVocabularyTerm.mock.calls.length === 0,
      'C11: a stale correction target must NOT add a vocabulary term'
    ).toBe(true);
    expect(
      useAppStore.getState().transcript,
      'C11: a stale correction target must NOT mutate the transcript'
    ).toBe('alpha gamma');
  });

  it('(5) three occurrences: clicking the middle occurrence replaces exactly that one', async () => {
    useAppStore.setState({ transcript: 'x alpha y alpha z alpha', trainingModeEnabled: true });
    render(<TrainingMode />);
    await waitFor(() => expect(window.electronAPI.getVocabularyTerms).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByText('alpha')[1]);
    fireEvent.change(screen.getByPlaceholderText('Enter correct spelling...'), {
      target: { value: 'MID' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply once' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      (window as any).electronAPI.addVocabularyTerm,
      'C11: Apply once must not persist a vocabulary term'
    ).not.toHaveBeenCalled();
    expect(
      useAppStore.getState().transcript,
      'C11: the middle occurrence of three identical words must be the one replaced (kills a replace-last cheat)'
    ).toBe('x alpha y MID z alpha');
  });

  it('(6) persist migration: unknown legacy fields are dropped, the two preferences survive', async () => {
    localStorage.setItem(
      'omsat-c-storage',
      JSON.stringify({
        version: 0,
        state: { legacyAudioGate: 'stale-value', selectedDevice: 'dev-1', alwaysOnTop: true },
      })
    );
    vi.resetModules();
    const mod = await import('../src/stores/appStore');
    const state = mod.useAppStore.getState() as unknown as Record<string, unknown>;
    expect(
      state.legacyAudioGate,
      'C11: the persist migration allowlist must drop unknown legacy fields'
    ).toBeUndefined();
    expect(
      state.selectedDevice,
      'C11: the persist migration must keep the selected device'
    ).toBe('dev-1');
    expect(
      state.alwaysOnTop,
      'C11: the persist migration must keep the always-on-top preference'
    ).toBe(true);
  });

  // ---- Review-round-2 pins (implementation review findings) ----

  it('(7) quantizer band width: 32-wide floor bands, exactly 8 distinct outputs', () => {
    expect(quantizeLevel(31), 'C11: quantizeLevel(31) must land in band 0').toBe(0);
    expect(quantizeLevel(32), 'C11: quantizeLevel(32) must land in band 1 (32) — pins the 32-wide bands').toBe(32);
    const outputs = new Set<number>();
    for (let v = 0; v <= 255; v++) outputs.add(quantizeLevel(v));
    expect(
      outputs.size,
      'C11: quantizeLevel must produce exactly 8 distinct band values over 0..255'
    ).toBe(8);
  });

  it('(8) the wave travels AND commits land on band crossings only', async () => {
    const { AudioVisualizer: RealViz } = await vi.importActual<typeof import('../src/components/AudioVisualizer')>(
      '../src/components/AudioVisualizer'
    );
    const rafQueue: FrameRequestCallback[] = [];
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof window.requestAnimationFrame;
    const onRender = vi.fn();
    try {
      render(
        <Profiler id="c11-wave" onRender={onRender}>
          <RealViz level={192} isRecording height={36} width={400} />
        </Profiler>
      );
      const pointsAt = () => document.querySelector('polyline')?.getAttribute('points') ?? '';
      const p0 = pointsAt();
      expect(p0, 'C11: the visualizer must render a polyline').not.toBe('');
      // 7 frames = 1.05 rad: sub-band, must NOT commit a rebuild.
      for (let i = 0; i < 7; i++) {
        const cb = rafQueue.shift();
        act(() => cb!(performance.now()));
      }
      expect(
        pointsAt(),
        'C11: sub-band frames must not rebuild the polyline (phase-band commit rate)'
      ).toBe(p0);
      expect(
        onRender.mock.calls.length,
        `C11: sub-band frames must not COMMIT at all (band-gated setPhase) — saw ${onRender.mock.calls.length} commits after mount + 7 sub-band frames; an always-commit revert (the ~60Hz E-UI-001 defect) lands here`
      ).toBe(1);
      // 20 more frames cross multiple 1.2-rad bands: the wave must travel.
      for (let i = 0; i < 20; i++) {
        const cb = rafQueue.shift();
        act(() => cb!(performance.now()));
      }
      expect(
        pointsAt(),
        'C11: the wave animation must advance across band crossings (a frozen wave means the phase ref never advances)'
      ).not.toBe(p0);
      expect(
        onRender.mock.calls.length,
        `C11: 27 frames must produce a bounded number of commits (mount + band crossings), saw ${onRender.mock.calls.length}`
      ).toBeLessThanOrEqual(6);
    } finally {
      window.requestAnimationFrame = originalRaf;
    }
  });

  it('(9) fullWidth width tracking is live: ResizeObserver updates the viewBox', async () => {
    const { AudioVisualizer: RealViz } = await vi.importActual<typeof import('../src/components/AudioVisualizer')>(
      '../src/components/AudioVisualizer'
    );
    let roCb: ResizeObserverCallback | null = null;
    const observeSpy = vi.fn();
    class ROStub {
      constructor(cb: ResizeObserverCallback) {
        roCb = cb;
      }
      observe = observeSpy;
      unobserve(): void {}
      disconnect(): void {}
    }
    const originalRo = (window as any).ResizeObserver;
    (window as any).ResizeObserver = ROStub;
    try {
      render(<RealViz level={0} isRecording={false} height={36} fullWidth />);
      const svg = document.querySelector('svg') as SVGElement;
      expect(svg.getAttribute('viewBox'), 'C11: fullWidth starts at the 800 fallback').toBe('0 0 800 36');
      expect(observeSpy, 'C11: the container element must actually be observed').toHaveBeenCalled();
      expect(roCb, 'C11: a ResizeObserver callback must be registered').toBeTruthy();
      act(() => {
        roCb!([{ contentRect: { width: 640 } } as ResizeObserverEntry], {} as ResizeObserver);
      });
      expect(
        svg.getAttribute('viewBox'),
        'C11: a container resize must update the viewBox width (observe() wiring is load-bearing)'
      ).toBe('0 0 640 36');
    } finally {
      (window as any).ResizeObserver = originalRo;
    }
  });

  it('(10) recording-toggle failures render in the assertive error toast', async () => {
    mockRecorder.startRecording = vi.fn(async () => {
      throw new Error('microphone busy');
    });
    render(<App />);
    // Since issue #64 the failure is a persistent error toast. Its role=alert region is
    // always mounted (empty), so wait on the region's TEXT, not on the role appearing.
    const region = screen.getByRole('alert');
    expect(region.textContent, 'C11: the alert region must start empty').toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Start Recording' }));
    await waitFor(() => {
      expect(
        region.textContent,
        'C11: a recording-toggle failure must render in the assertive error toast (removing the alert() without it would leave failures invisible)'
      ).toContain('Recording failed: microphone busy');
    });
  });

  it('(11) transcript mutation during the vocabulary await cannot mis-splice', async () => {
    (window as any).electronAPI.addVocabularyTerm = vi.fn(async () => {
      // Mutate the transcript DURING the IPC round trip.
      useAppStore.getState().setTranscript('gamma alpha beta');
    });
    useAppStore.setState({ transcript: 'alpha beta', trainingModeEnabled: true });
    render(<TrainingMode />);
    await waitFor(() => expect(window.electronAPI.getVocabularyTerms).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByText('alpha')[0]);
    fireEvent.change(screen.getByPlaceholderText('Enter correct spelling...'), {
      target: { value: 'ALPHA2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remember' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect((window as any).electronAPI.addVocabularyTerm).toHaveBeenCalledTimes(1);
    expect(
      useAppStore.getState().transcript,
      'C11: a changed revision during Remember must not receive an ordinal-based splice'
    ).toBe('gamma alpha beta');
  });

  it('(12) KeyboardHelp Escape row describes the current behavior', () => {
    const src = read('../src/components/KeyboardHelp.tsx');
    expect(
      src.includes('Close dialogs · Stop recording; idle Escape never discards the transcript'),
      'C11: the Escape row must describe closing dialogs and stopping a take'
    ).toBe(true);
  });

  it('(13) target vanishing during the await keeps the vocabulary term and leaves the transcript untouched', async () => {
    (window as any).electronAPI.addVocabularyTerm = vi.fn(async () => {
      // 'beta' disappears during the IPC round trip (post-await miss).
      useAppStore.getState().setTranscript('alpha gamma');
    });
    useAppStore.setState({ transcript: 'alpha beta', trainingModeEnabled: true });
    render(<TrainingMode />);
    await waitFor(() => expect(window.electronAPI.getVocabularyTerms).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByText('beta')[0]);
    fireEvent.change(screen.getByPlaceholderText('Enter correct spelling...'), {
      target: { value: 'BETA2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remember' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      (window as any).electronAPI.addVocabularyTerm.mock.calls.length === 1,
      'C11: the pre-await verify passed, so the vocabulary term IS added before the mid-flight mutation'
    ).toBe(true);
    expect(
      useAppStore.getState().transcript,
      'C11: Remember persists after the request starts, but a stale correction target never splices into the changed transcript'
    ).toBe('alpha gamma');
  });

  it('(14) device select carries an accessible name (PRR-002)', async () => {
    // Real SettingsPanel: stub just enough mediaDevices for useAudioDevices.
    (navigator as any).mediaDevices = {
      getUserMedia: vi.fn(async () => ({ getTracks: () => [] })),
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    // Test 6 reset the module registry, so resolve the store from the SAME
    // actual module graph this SettingsPanel import sees (dual-instance trap).
    const storeMod = await vi.importActual<typeof import('../src/stores/appStore')>('../src/stores/appStore');
    const { SettingsPanel: RealSettings } = await vi.importActual<typeof import('../src/components/SettingsPanel')>(
      '../src/components/SettingsPanel'
    );
    // Settings reads the theme preference (issue #65): mount it under the provider from the
    // same module graph (App mounts ThemeProvider above it).
    const { ThemeProvider } = await vi.importActual<typeof import('../src/lib/theme')>('../src/lib/theme');
    storeMod.useAppStore.setState({ settingsOpen: true });
    render(
      <ThemeProvider>
        <RealSettings />
      </ThemeProvider>
    );
    const combo = screen.getByRole('combobox');
    expect(
      (combo.getAttribute('aria-label') || '').trim().length > 0,
      'C11: the audio-device select must expose an accessible name (PRR-002: unnamed combobox inside the Settings dialog)'
    ).toBe(true);
  });

  it('(15) backend-status IPC events drive the store (event branch of the AC1 wiring)', () => {
    let statusHandler: ((event: unknown, payload: { status: string; message: string }) => void) | null = null;
    // Issue #18 adds a second mount subscription (backend-progress), so the
    // capture is per-channel — this test pins the backend-status listener.
    (window as any).electronAPI.on = vi.fn((channel: string, cb: typeof statusHandler) => {
      if (channel === 'backend-status') statusHandler = cb;
      return () => undefined;
    });
    render(<App />);
    expect(statusHandler, 'C11: App must register a backend-status listener on mount').toBeTruthy();
    act(() => {
      statusHandler!({}, { status: 'loading', message: 'Loading model' });
    });
    expect(
      useAppStore.getState().backendStatus.state,
      'C11: a backend-status event must update the store status'
    ).toBe('loading');
    expect(
      useAppStore.getState().backendReady,
      'C11: a non-ready backend-status event must clear backendReady'
    ).toBe(false);
    act(() => {
      statusHandler!({}, { status: 'ready', message: 'Ready' });
    });
    expect(
      useAppStore.getState().backendReady,
      'C11: a ready backend-status event must set backendReady'
    ).toBe(true);
  });
});
