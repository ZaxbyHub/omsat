import React, { useEffect, useCallback } from 'react';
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
    isRecording, setRecording, appendTranscript, selectedDevice,
    backendReady, backendStatus, setBackendReady, setBackendStatus,
  } = useAppStore();

  const { startRecording, stopRecording, audioLevel, error: transcriptionError, clearError } = useAudioRecorder({
    onTranscription: (text) => appendTranscript(' ' + text)
  });

  useKeyboardShortcuts();

  const handleRecordToggle = useCallback(async () => {
    try {
      if (isRecording) {
        await stopRecording();
        setRecording(false);
      } else {
        await startRecording(selectedDevice || undefined);
        setRecording(true);
      }
    } catch (err) {
      console.error('Recording toggle failed:', err);
      setRecording(false);
      // Show error to user via alert (could be enhanced with toast notification)
      alert(`Recording failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
    }
  }, [isRecording, selectedDevice, startRecording, stopRecording, setRecording]);

  // Listen for keyboard shortcut event
  useEffect(() => {
    const handleToggle = () => handleRecordToggle();
    window.addEventListener('toggle-recording', handleToggle);
    return () => window.removeEventListener('toggle-recording', handleToggle);
  }, [handleRecordToggle]);

  // Listen for backend status updates - runs once on mount
  useEffect(() => {
    window.electronAPI.getBackendInfo().then((info) => {
      if (info.ready) {
        setBackendReady(true);
        setBackendStatus({ state: 'ready', message: 'Ready' });
      } else if (info.status && info.status !== 'initializing') {
        // Recover status that may have been emitted before this listener registered
        setBackendStatus({ state: info.status, message: info.message });
        if (info.status === 'ready') setBackendReady(true);
      }
    });

    const handleStatus = (_event: any, payload: { status: string; message: string }) => {
      const status = { state: payload.status, message: payload.message };
      setBackendStatus(status);
      setBackendReady(status.state === 'ready');
    };

    window.electronAPI.on('backend-status', handleStatus);
    return () => window.electronAPI.off('backend-status', handleStatus);
  }, []); // Empty dependency array - run once on mount

  return (
    <>
      {!backendReady && (
        <LoadingScreen
          status={backendStatus.state}
          message={backendStatus.message}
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

        {/* Main Content */}
        <main className="relative min-h-0 p-4 overflow-hidden">
          <TranscriptionPanel />
          <TrainingMode />
        </main>

        {/* Footer */}
        <div className="z-40">
          <StatusBar />
        </div>

        {/* Full-width audio visualizer strip above record button */}
        <div className="absolute bottom-[88px] left-0 right-0 px-8 pointer-events-none z-40">
          <AudioVisualizer
            level={audioLevel}
            isRecording={isRecording}
            height={36}
            fullWidth
          />
        </div>

        {/* Floating Record Button */}
        <div className="absolute bottom-8 left-1/2 -translate-x-1/2 z-50">
          <RecordButton
            recording={isRecording}
            onClick={handleRecordToggle}
            disabled={!backendReady}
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
