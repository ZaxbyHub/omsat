import { useEffect, useCallback, useState } from 'react';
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

function App(): JSX.Element {
  const {
    isRecording, recordingStatus, requestRecordToggle, appendTranscript, selectedDevice,
    backendReady, backendStatus, setBackendReady, setBackendStatus, setBackendInfo,
    backendProgress, trainingModeEnabled,
  } = useAppStore();
  const [recordError, setRecordError] = useState<string | null>(null);

  const { startRecording, stopRecording, audioLevel, error: transcriptionError, clearError } = useAudioRecorder({
    onTranscription: (text) => appendTranscript(text)
  });

  useKeyboardShortcuts();

  const recordingBusy = recordingStatus === 'starting' || recordingStatus === 'stopping';

  const handleRecordToggle = useCallback(async () => {
    setRecordError(null);
    // #74: Space reaches here too, so apply the button's start rules (engine
    // ready, Training Mode off) from fresh state. Stopping an active
    // recording is always allowed.
    const fresh = useAppStore.getState();
    if (!fresh.isRecording && (!fresh.backendReady || fresh.trainingModeEnabled)) return;
    // The store owns the transition: re-entrant toggles are rejected here and
    // the returned decision is the only branch selector (issue #18, F-056).
    const decision = requestRecordToggle();
    if (!decision) return;
    try {
      if (decision === 'stop') {
        await stopRecording();
      } else {
        await startRecording(selectedDevice || undefined);
      }
    } catch (err) {
      console.error('Recording toggle failed:', err);
      // Store writes belong to the recorder's own generation (a superseded
      // start's failure must not touch a newer start's state) — surface the
      // failure inline only (no blocking dialog) so it is visible,
      // dismissible, and screen-reader announced.
      setRecordError(`Recording failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
    }
  }, [selectedDevice, requestRecordToggle, startRecording, stopRecording]);

  // Listen for keyboard shortcut event
  useEffect(() => {
    const handleToggle = () => handleRecordToggle();
    window.addEventListener('toggle-recording', handleToggle);
    return () => window.removeEventListener('toggle-recording', handleToggle);
  }, [handleRecordToggle]);

  // Listen for backend status updates - runs once on mount
  useEffect(() => {
    let mounted = true;
    window.electronAPI.getBackendInfo().then((info) => {
      if (!mounted) return;
      setBackendInfo(info);
      if (info.ready) {
        setBackendReady(true);
        setBackendStatus({ state: 'ready', message: 'Ready' });
      } else if (info.status && info.status !== 'initializing') {
        // Recover status that may have been emitted before this listener registered
        setBackendStatus({ state: info.status, message: info.message });
        if (info.status === 'ready') setBackendReady(true);
      }
    }).catch((err) => {
      if (mounted) console.error('getBackendInfo failed:', err);
    });

    const handleStatus = (_event: any, payload: { status: string; message: string }) => {
      const status = { state: payload.status, message: payload.message };
      setBackendStatus(status);
      setBackendReady(status.state === 'ready');
      // PR-review PRR-008 (issue #39 AC2): the mount-time getBackendInfo
      // holds the ORIGINAL backend's device/model strings forever — after a
      // mid-session backend flip (worker-reported truth), re-fetch so the
      // StatusBar names the ACTIVE backend.
      if (payload.status === 'ready') {
        window.electronAPI.getBackendInfo().then((info) => {
          if (mounted) setBackendInfo(info);
        }).catch(() => {
          // Keep the last known info; the next status event retries.
        });
      }
    };

    const unsubscribe = window.electronAPI.on('backend-status', handleStatus);
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []); // Empty dependency array - run once on mount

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
      {!backendReady && (
        <LoadingScreen
          status={backendStatus.state}
          message={backendStatus.message}
          progress={backendProgress}
        />
      )}

      <div className="grid grid-rows-[auto_1fr_auto] h-screen bg-background overflow-hidden text-text-primary font-sans">
        {/* Header */}
        <div className="p-4 z-10">
          <ControlBar />
        </div>

        {/* Transcription backend errors (e.g. PATH_OUTSIDE_SANDBOX) — visible, accessible */}
        {transcriptionError && (
          <div
            role="alert"
            aria-live="assertive"
            className="mx-4 mb-2 p-3 rounded border border-error bg-error/10 text-error flex items-start gap-3"
          >
            <span className="flex-1 text-sm">{transcriptionError}</span>
            <button
              type="button"
              aria-label="Dismiss transcription error"
              onClick={clearError}
              className="text-error hover:opacity-70"
            >
              ×
            </button>
          </div>
        )}

        {/* Recording control errors (e.g. microphone failures) — inline, accessible */}
        {recordError && (
          <div
            role="alert"
            aria-live="assertive"
            className="mx-4 mb-2 p-3 rounded border border-error bg-error/10 text-error flex items-start gap-3"
          >
            <span className="flex-1 text-sm">{recordError}</span>
            <button
              type="button"
              aria-label="Dismiss recording error"
              onClick={() => setRecordError(null)}
              className="text-error hover:opacity-70"
            >
              ×
            </button>
          </div>
        )}

        {/* Main Content */}
        <main className="relative min-h-0 p-4 overflow-hidden">
          <TranscriptionPanel />
          <TrainingMode />
        </main>

        {/* Footer */}
        <div className="z-40">
          <StatusBar />
        </div>

        {/* Full-width audio visualizer strip above record button.
            bottom-24 (96px) = the record button's top edge: bottom-8 (32px) + 64px height. */}
        <div className="absolute bottom-24 left-0 right-0 px-8 pointer-events-none z-40">
          <AudioVisualizer
            level={audioLevel}
            isRecording={isRecording}
            height={36}
            fullWidth
          />
        </div>

        {/* Floating Record Button — click-inert while the backend is not ready
            or Training Mode overlays it (affordance stays visible). */}
        <div
          className={`absolute bottom-8 left-1/2 -translate-x-1/2 z-50${
            !backendReady || trainingModeEnabled ? ' pointer-events-none opacity-50' : ''
          }`}
        >
          <RecordButton
            recording={isRecording}
            onClick={handleRecordToggle}
            disabled={!backendReady || recordingBusy}
          />
        </div>

        {/* Overlays */}
        <SettingsPanel />
        <KeyboardHelp />
      </div>
    </>
  );
}

export default App;
