import { flushSync } from 'react-dom';
import { useEffect, useCallback, useRef, useState } from 'react';
import { ControlBar } from './components/ControlBar';
import { TranscriptionPanel } from './components/TranscriptionPanel';
import { RecordButton } from './components/RecordButton';
import { StatusBar } from './components/StatusBar';
import { SettingsPanel } from './components/SettingsPanel';
import { TrainingMode } from './components/TrainingMode';
import { AudioVisualizer } from './components/AudioVisualizer';
import { LoadingScreen } from './components/LoadingScreen';
import { KeyboardHelp } from './components/KeyboardHelp';
import { useAppStore } from './stores/appStore';
import { useAudioRecorder } from './hooks/useAudioRecorder';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { noticeTone } from './lib/noticeTone';
import { isTranscriptComposing, settleTranscriptCompositions } from './lib/transcriptComposition';
import { fetchCurrentBackendInfo, invalidateBackendInfo } from './lib/backendInfo';
import { ToastProvider, useToast, Dialog, Button } from './ui';
import { ThemeProvider } from './lib/theme';
import './compact-layout.css';

const CAPTURE_START_FAILURE = 'capture-start-failure';

/**
 * The toast live regions (ui/Toast) mount here rather than in main.tsx, so every render
 * of <App /> (the tests mount it directly) has them (issue #64). The theme provider (issue
 * #65) wraps everything: Settings -> Appearance reads and sets it.
 */
function App(): JSX.Element {
  return (
    <ThemeProvider>
      <ToastProvider>
        <AppContent />
      </ToastProvider>
    </ThemeProvider>
  );
}

function AppContent(): JSX.Element {
  const {
    isRecording, recordingStatus, requestRecordToggle, appendTranscript, selectedDevice,
    backendReady, backendStatus, setBackendReady, setBackendStatus, setBackendInfo,
    backendProgress, trainingModeEnabled, recorderNotice,
  } = useAppStore();
  const { showToast, dismissToastByKey } = useToast();
  const showCaptureLoss = useCallback((message: string, replacementKey?: string) => {
    showToast(message, 'error', { persistent: true, replacementKey });
  }, [showToast]);

  const { startRecording, stopRecording, discardRecording, audioLevel, captureStatus, error: transcriptionError, clearError } = useAudioRecorder({
    onTranscription: appendTranscript,
    onCaptureLoss: showCaptureLoss,
  });

  useKeyboardShortcuts();
  const discardRequest = useAppStore((state) => state.discardRequest);
  const pendingClose = useRef<{ id: number; token: number } | null>(null);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);

  const lockForClose = useCallback((locked: boolean) => {
    closingRef.current = locked;
    flushSync(() => setClosing(locked));
  }, []);

  useEffect(() => {
    const api = window.electronAPI;
    if (typeof api.onWindowCloseRequested !== 'function') return;
    const unsubscribeStore = useAppStore.subscribe((state) => {
      const request = pendingClose.current;
      if (request && state.discardRequest?.token !== request.token) {
        pendingClose.current = null;
        void api.completeWindowClose(request.id, false).catch(() => undefined);
      }
    });
    const unsubscribeClose = api.onWindowCloseRequested((id) => {
      settleTranscriptCompositions();
      const state = useAppStore.getState();
      if (!state.transcript && !state.draftText && !state.isRecording && !isTranscriptComposing() &&
          state.recordingStatus === 'idle' && !state.isProcessingChunk) {
        lockForClose(true);
        void api.completeWindowClose(id, true).then((result) => {
          if (!result?.success) lockForClose(false);
        }).catch(() => lockForClose(false));
        return;
      }
      const token = state.requestDiscard(id);
      if (token === null) {
        void api.completeWindowClose(id, false).catch(() => undefined);
        return;
      }
      pendingClose.current = { id, token };
    });
    return () => {
      unsubscribeClose();
      unsubscribeStore();
      const request = pendingClose.current;
      if (request) {
        pendingClose.current = null;
        useAppStore.getState().cancelDiscard(request.token);
        void api.completeWindowClose(request.id, false).catch(() => undefined);
      }
    };
  }, [lockForClose]);

  const keepSession = () => {
    const request = pendingClose.current;
    if (request) useAppStore.getState().cancelDiscard(request.token);
  };

  const confirmNativeClose = async () => {
    const request = pendingClose.current;
    if (!request) return;

    const state = useAppStore.getState();
    if (!state.isDiscardCurrent(request.token) || state.discardRequest?.closeRequestId !== request.id) {
      keepSession();
      return;
    }

    pendingClose.current = null;
    lockForClose(true);
    state.cancelDiscard(request.token);
    try {
      discardRecording();
      const result = await window.electronAPI.completeWindowClose(request.id, true);
      if (!result?.success) lockForClose(false);
    } catch {
      // An unavailable main process cannot approve navigation. Leave the
      // committed note visible and recoverable in the current renderer.
      lockForClose(false);
    }
  };

  // Notices render as toasts (issue #64). An error stays until the user dismisses it: a
  // clinician who looked away must still see "Transcription failed". The recorder's error
  // is handed to its toast and cleared at once, so the same failure happening again (after
  // a dismissal, or after a new start cleared it) is shown again.
  const clearErrorRef = useRef(clearError);
  clearErrorRef.current = clearError;
  useEffect(() => {
    if (!transcriptionError) return;
    showToast(transcriptionError, 'error', { persistent: true });
    clearErrorRef.current();
  }, [transcriptionError, showToast]);

  // Recorder notices: a dropped window or a disconnected microphone is an error
  // (persistent); the rest are information that auto-dismisses. Every new notice is shown
  // (a repeat of a toast that is still showing restarts its timer).
  useEffect(() => {
    if (!recorderNotice) return;
    const tone = noticeTone(recorderNotice);
    showToast(recorderNotice.text, tone, { persistent: tone === 'error' });
  }, [recorderNotice, showToast]);

  const recordingBusy = recordingStatus === 'starting' || recordingStatus === 'stopping';
  const captureOwnsControls = isRecording || recordingStatus !== 'idle';
  const startUnavailable = !backendReady || trainingModeEnabled;

  const runRecordTransition = useCallback(async (decision: 'start' | 'stop') => {
    try {
      if (decision === 'stop') {
        await stopRecording();
      } else {
        // Starting again acknowledges the last startup failure, not lost audio.
        dismissToastByKey(CAPTURE_START_FAILURE);
        await startRecording(selectedDevice || undefined);
      }
    } catch (err) {
      console.error('Recording toggle failed:', err);
      // Store writes belong to the recorder's own generation (a superseded
      // start's failure must not touch a newer start's state) — surface the
      // failure as a persistent error toast (no blocking dialog) so it is
      // visible until dismissed and announced by the assertive region.
      showToast(`Recording failed: ${err instanceof Error ? err.message : 'Unknown error'}`, 'error', {
        persistent: true,
        replacementKey: decision === 'start' ? CAPTURE_START_FAILURE : undefined,
      });
    }
  }, [selectedDevice, startRecording, stopRecording, showToast, dismissToastByKey]);

  const handleRecordToggle = useCallback(async () => {
    if (closingRef.current) return;
    // #74: Space reaches here too, so apply the button's start rules (engine
    // ready, Training Mode off) from fresh state. Stopping an active
    // recording is always allowed.
    const fresh = useAppStore.getState();
    if (!fresh.isRecording && (!fresh.backendReady || fresh.trainingModeEnabled || fresh.settingsOpen || fresh.helpOpen)) return;
    // The store owns the transition: re-entrant toggles are rejected here and
    // the returned decision is the only branch selector (issue #18, F-056).
    const decision = requestRecordToggle();
    if (!decision) return;
    await runRecordTransition(decision);
  }, [requestRecordToggle, runRecordTransition]);

  const handleStopAndReview = useCallback((): boolean => {
    if (closingRef.current || !useAppStore.getState().requestStopRecording()) return false;
    void runRecordTransition('stop');
    return true;
  }, [runRecordTransition]);

  // Listen for keyboard shortcut event
  useEffect(() => {
    const handleToggle = () => handleRecordToggle();
    window.addEventListener('toggle-recording', handleToggle);
    return () => window.removeEventListener('toggle-recording', handleToggle);
  }, [handleRecordToggle]);

  // Subscribe before the initial snapshot so a newer lifecycle event can
  // invalidate any older in-flight response.
  useEffect(() => {
    let mounted = true;
    let lifecycleSeen = false;
    const refresh = (restoreStatus: boolean) => {
      void fetchCurrentBackendInfo().then((info) => {
        if (!mounted || !info) return;
        setBackendInfo(info);
        if (restoreStatus) {
          if (info.ready) {
            setBackendReady(true);
            setBackendStatus({ state: 'ready', message: 'Ready' });
          } else if (info.status && info.status !== 'initializing') {
            setBackendReady(false);
            setBackendStatus({ state: info.status, message: info.message });
          }
        }
      }).catch((err) => {
        if (mounted) console.error('getBackendInfo failed:', err);
      });
    };

    const handleStatus = (_event: unknown, payload: { status: string; message: string; stagesChanged?: boolean }) => {
      if (payload.stagesChanged) {
        // If ready predated renderer mount, the newer metadata response is
        // the first available source of readiness as well.
        refresh(!lifecycleSeen);
        return;
      }
      lifecycleSeen = true;
      invalidateBackendInfo(setBackendInfo);
      setBackendStatus({ state: payload.status, message: payload.message });
      setBackendReady(payload.status === 'ready');
      if (payload.status === 'ready') refresh(false);
    };

    const unsubscribe = window.electronAPI.on('backend-status', handleStatus);
    refresh(true);
    return () => {
      mounted = false;
      invalidateBackendInfo(setBackendInfo);
      unsubscribe();
    };
  }, []);

  // Backend load progress (issue #18, F-075): main emits 'backend-progress'
  // with { percent, message } but nothing consumed it — the LoadingScreen
  // now drives its percentage from this subscription.
  useEffect(() => {
    const handleProgress = (_event: unknown, payload: { percent: number | null; message: string }) => {
      useAppStore.getState().setBackendProgress({
        percent: typeof payload?.percent === 'number' ? payload.percent : null,
        message: typeof payload?.message === 'string' ? payload.message : '',
      });
    };
    const unsubscribe = window.electronAPI.on('backend-progress', handleProgress);
    return () => {
      unsubscribe();
    };
  }, []);

  return (
    <>
      {!backendReady && !captureOwnsControls && (
        <LoadingScreen
          status={backendStatus.state}
          message={backendStatus.message}
          progress={backendProgress}
        />
      )}

      {/* Stacking (tailwind.config.js zIndex, pinned by c7n-stacking-lumen.test.tsx):
          in-page tiers content < chrome < control, all below the Lumen overlay layers
          (loading gate at contained 200, dialogs 1000, toasts 1200). */}
      <div ref={(element) => { if (element) element.inert = closing; }} data-omsat-layout="shell" className="grid grid-rows-[auto_1fr_auto] h-screen bg-background overflow-hidden text-text-primary font-sans">
        {/* Header. header / main / footer and the named record-control region are the page's
            landmarks, so every piece of content sits in one (axe "region", issue #65 sweep). */}
        <header data-omsat-layout="header" className="p-4 z-content">
          <ControlBar />
        </header>

        {/* Main Content */}
        <main data-omsat-layout="workspace" className="relative min-h-0 p-4 overflow-hidden">
          <div data-omsat-layout="transcript-host" className="h-full" ref={(element) => { if (element) element.inert = trainingModeEnabled; }} aria-hidden={trainingModeEnabled ? true : undefined}><TranscriptionPanel onStopAndReview={handleStopAndReview} /></div>
          <TrainingMode />
        </main>

        {/* Footer */}
        <footer data-omsat-layout="footer" className="z-chrome">
          <StatusBar captureStatus={captureStatus} onRetry={handleRecordToggle} />
        </footer>

        {/* Full-width audio visualizer strip above record button.
            bottom-24 (96px) = the record button's top edge: bottom-8 (32px) + 64px height.
            Hidden in Training Mode: its line ran across the correction form and the vocabulary
            panel (issue #65 sweep; e2e/visual/sweep.visual.ts geometry). */}
        <div data-omsat-layout="visualizer" className={`absolute bottom-24 left-0 right-0 px-8 pointer-events-none z-chrome${trainingModeEnabled ? ' hidden' : ''}`}>
          <AudioVisualizer
            level={audioLevel}
            isRecording={isRecording}
            height={36}
            fullWidth
          />
        </div>

        {/* An active capture keeps Stop available while the speech engine reloads. */}
        <section
          aria-label="Recording"
          data-omsat-layout="recording-control" className={`absolute bottom-8 left-1/2 -translate-x-1/2 z-control${
            !isRecording && startUnavailable ? ' pointer-events-none opacity-50' : ''
          }`}
        >
          <RecordButton
            recording={isRecording}
            onClick={handleRecordToggle}
            disabled={recordingBusy || (!isRecording && startUnavailable)}
          />
        </section>

        {/* Overlays (ui/Dialog, portaled to <body>) */}
        <Dialog open={discardRequest?.closeRequestId != null} title="Close OMSAT-C?" onClose={keepSession}>
          <p>Keep this session or discard it before closing.</p>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={keepSession}>Keep</Button>
            <Button variant="danger" onClick={() => void confirmNativeClose()}>Discard</Button>
          </div>
        </Dialog>
        <SettingsPanel />
        <KeyboardHelp />
      </div>
    </>
  );
}

export default App;
