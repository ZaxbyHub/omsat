import React, { useEffect, useCallback, useState } from 'react';
import { ControlBar } from './components/ControlBar';
import { TranscriptionPanel } from './components/TranscriptionPanel';
import { RecordButton } from './components/RecordButton';
import { StatusBar } from './components/StatusBar';
import { SettingsPanel } from './components/SettingsPanel';
import { TrainingMode } from './components/TrainingMode';
import { AudioVisualizer } from './components/AudioVisualizer';
import { LoadingScreen } from './components/LoadingScreen';
import { useAppStore } from './stores/appStore';
import { useAudioRecorder } from './hooks/useAudioRecorder';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';

function App(): JSX.Element {
  const { isRecording, setRecording, appendTranscript, selectedDevice, backendReady, backendStatus, setBackendReady, setBackendStatus } = useAppStore();
  const [backendProgress, setBackendProgress] = useState<number>(0);
  const { startRecording, stopRecording, audioLevel } = useAudioRecorder({
    onTranscription: (text) => appendTranscript(' ' + text)
  });

  useKeyboardShortcuts();

  const handleRecordToggle = useCallback(async () => {
    if (isRecording) {
      await stopRecording();
      setRecording(false);
    } else {
      await startRecording(selectedDevice || undefined);
      setRecording(true);
    }
  }, [isRecording, selectedDevice, startRecording, stopRecording, setRecording]);

  // Listen for keyboard shortcut event
  useEffect(() => {
    const handleToggle = () => handleRecordToggle();
    window.addEventListener('toggle-recording', handleToggle);
    return () => window.removeEventListener('toggle-recording', handleToggle);
  }, [handleRecordToggle]);

  // Listen for backend status updates
  useEffect(() => {
    // Initial check
    window.electronAPI.getBackendInfo().then((info) => {
      if (info.ready) {
        setBackendReady(true);
        setBackendStatus({ state: 'ready', message: 'Ready' });
      }
    });

    // Listen for status updates
    const handleStatus = (_event: any, payload: { status: string; message: string }) => {
      console.log('Backend status:', payload);
      // Transform main-process shape { status, message } to store shape { state, message }
      const status = { state: payload.status, message: payload.message };
      setBackendStatus(status);
      if (status.state === 'ready') {
        setBackendReady(true);
      } else {
        setBackendReady(false);
      }
    };

    window.electronAPI.on('backend-status', handleStatus);
    
    return () => {
      window.electronAPI.off('backend-status', handleStatus);
    };
  }, [setBackendReady, setBackendStatus]);

  // Listen for backend progress updates
  useEffect(() => {
    const handleProgress = (_event: any, progress: { percent: number; message: string }) => {
      console.log('Backend progress:', progress);
      setBackendProgress(progress.percent);
      setBackendStatus({ state: 'initializing', message: progress.message });
    };

    window.electronAPI.on('backend-progress', handleProgress);
    
    return () => {
      window.electronAPI.off('backend-progress', handleProgress);
    };
  }, [setBackendStatus]);

  return (
    <>
      {!backendReady && (
        <LoadingScreen
          status={backendStatus.state}
          message={backendStatus.message}
          percent={backendProgress > 0 ? backendProgress : undefined}
        />
      )}
      <div className="grid grid-rows-[auto_1fr_auto] h-screen bg-background overflow-hidden text-text-primary font-sans">
      {/* Header */}
      <div className="p-4 z-10">
        <ControlBar />
      </div>

      {/* Main Content */}
      <main className="relative min-h-0 p-4 overflow-hidden">
        <TranscriptionPanel />
        <TrainingMode />
      </main>

      {/* Footer */}
      <div className="z-40">
        <StatusBar />
      </div>

      {/* Floating Record Button */}
      <div className="absolute bottom-8 left-1/2 -translate-x-1/2 z-50">
        <RecordButton 
          recording={isRecording} 
          onClick={handleRecordToggle} 
          disabled={!backendReady}
        />
      </div>

      {/* Audio Visualizer - behind record button */}
      <div className="absolute bottom-8 left-1/2 -translate-x-1/2 z-40 pointer-events-none">
        <AudioVisualizer
          level={audioLevel}
          isRecording={isRecording}
          width={300}
          height={80}
        />
      </div>

      {/* Overlays */}
      <SettingsPanel />
    </div>
    </>
  );
}

export default App;
