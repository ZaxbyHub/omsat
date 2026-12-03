import React, { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../stores/appStore';
import { useAudioDevices } from '../hooks/useAudioDevices';
import { useModalA11y } from '../hooks/useModalA11y';
import { Button } from './common/Button';
import { isIpcFailure } from '../lib/ipcResult';

export function SettingsPanel() {
  const {
    settingsOpen, setSettingsOpen, trainingModeEnabled, setTrainingModeEnabled, highpassHz, setHighpassHz,
    isRecording, recordingStatus, setBackendReady, setBackendStatus,
  } = useAppStore();
  // A restart kills the worker and loses any recording in progress (or one
  // that is starting/stopping). It stays enabled while the engine is loading
  // or failed: that is the recovery control.
  const recordingActive = isRecording || recordingStatus === 'starting' || recordingStatus === 'stopping';
  const { devices, selectedDevice, handleDeviceChange, error: deviceError, deviceNotice } = useAudioDevices();
  const [backendInfo, setBackendInfo] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartOutcome, setRestartOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const restartingRef = useRef(false);
  const dialogRef = useModalA11y(settingsOpen, () => setSettingsOpen(false));

  useEffect(() => {
    async function fetchBackendInfo() {
      setLoading(true);
      try {
        const info = await window.electronAPI.getBackendInfo();
        setBackendInfo(info);
      } catch (error) {
        console.error('Failed to fetch backend info:', error);
      }
      setLoading(false);
    }

    if (settingsOpen) {
      fetchBackendInfo();
    }
  }, [settingsOpen]);

  // Success means the main process killed the old worker and spawned a new
  // one; the engine may still be loading, so the text says "started".
  // Main only emits 'loading' after it has killed the old worker (a ~2 s
  // grace), so close the start gate immediately; otherwise the record button
  // or Space could start a recording during the kill window.
  const restoreBackendState = async () => {
    try {
      const info = await window.electronAPI.getBackendInfo();
      if (!isIpcFailure(info) && info.ready) {
        setBackendReady(true);
        setBackendStatus({ state: 'ready', message: 'Ready' });
      } else {
        // The restart failed and the engine is not ready: show the error
        // state so the loading screen offers Retry instead of a spinner.
        const detail = !isIpcFailure(info) && info.message ? `: ${info.message}` : '';
        setBackendReady(false);
        setBackendStatus({ state: 'error', message: `Engine restart failed${detail}` });
      }
    } catch {
      setBackendReady(false);
      setBackendStatus({ state: 'error', message: 'Engine restart failed; engine status is unknown' });
    }
  };

  const handleRestartEngine = async () => {
    if (restartingRef.current) return;
    restartingRef.current = true;
    setRestarting(true);
    setRestartOutcome(null);
    setBackendReady(false);
    setBackendStatus({ state: 'loading', message: 'Restarting engine...' });
    try {
      const result = await window.electronAPI.restartBackend();
      if (isIpcFailure(result)) {
        setRestartOutcome({ ok: false, text: `Engine restart failed: ${result.message || result.error}` });
        await restoreBackendState();
      } else {
        setRestartOutcome({ ok: true, text: 'Engine restart started. It reports Ready again when loading finishes.' });
      }
    } catch (err) {
      setRestartOutcome({ ok: false, text: `Engine restart failed: ${err instanceof Error ? err.message : 'Unknown error'}` });
      await restoreBackendState();
    } finally {
      restartingRef.current = false;
      setRestarting(false);
    }
  };

  const handleClose = () => {
    setSettingsOpen(false);
  };

  const handleDeviceSelect = (e: React.ChangeEvent<HTMLSelectElement>) => {
    handleDeviceChange(e.target.value || null);
  };

  if (!settingsOpen) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black bg-opacity-60 backdrop-blur-sm transition-opacity duration-200"
        onClick={handleClose}
      />

      {/* Settings Panel */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        className="relative w-96 bg-surface rounded-xl shadow-lg border border-border-color overflow-hidden transform transition-transform duration-200"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-border-color flex items-center justify-between">
          <h2 className="text-lg font-semibold text-text-primary">Settings</h2>
          <Button variant="ghost" size="small" onClick={handleClose}>
            ✕
          </Button>
        </div>

        {/* Scrollable Content */}
        <div className="max-h-[calc(100vh-8rem)] overflow-y-auto p-6 space-y-6">
          {/* Audio Device Section */}
          <section>
            <h3 className="text-sm font-semibold text-text-primary mb-3">Audio Device</h3>
            <div className="space-y-2">
              {deviceError && (
                <p role="alert" aria-live="polite" className="text-xs text-error">
                  {deviceError}
                </p>
              )}
              {deviceNotice && (
                <p role="status" aria-live="polite" className="text-xs text-text-secondary">
                  {deviceNotice}
                </p>
              )}
              <select
                value={selectedDevice || ''}
                onChange={handleDeviceSelect}
                aria-label="Audio device"
                className="w-full bg-secondary text-text-primary px-4 py-2 rounded-lg border border-border-color focus:ring-2 focus:ring-primary focus:outline-none"
              >
                <option value="">Default Device</option>
                {devices.map((device) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `Device ${device.deviceId.slice(0, 5)}...`}
                  </option>
                ))}
              </select>
              <p className="text-xs text-text-secondary">Applies to the next recording</p>
            </div>
          </section>

          {/* Audio Input Processing — the high-pass cutoff is a real setting
              (issue #18, LOW-17); the value is applied when the next
              recording opens its capture graph. */}
          <section>
            <h3 className="text-sm font-semibold text-text-primary mb-3">Audio Input Processing</h3>
            <div className="space-y-2">
              <label htmlFor="highpass-input" className="text-text-primary text-sm block">
                High-pass filter cutoff (Hz)
              </label>
              <input
                id="highpass-input"
                type="number"
                min={50}
                max={500}
                step={10}
                value={highpassHz}
                onChange={(e) => setHighpassHz(Number(e.target.value))}
                aria-describedby="highpass-help"
                className="w-full bg-secondary text-text-primary px-4 py-2 rounded-lg border border-border-color focus:ring-2 focus:ring-primary focus:outline-none"
              />
              <p id="highpass-help" className="text-xs text-text-secondary">
                Removes low-frequency rumble before transcription. Applies to the next recording. Default 100 Hz.
              </p>
            </div>
          </section>

          {/* Decoding Section — the MedASR CTC worker is greedy-only, so this is
              a fixed fact, not a preference the app could honor (issue #17). */}
          <section>
            <h3 className="text-sm font-semibold text-text-primary mb-3">Decoding</h3>
            <div className="p-3 bg-secondary rounded-lg">
              <span className="text-text-primary font-medium block">
                Decoding: greedy CTC (fastest, fixed for the MedASR model)
              </span>
              <span className="text-sm text-text-secondary">
                Post-processing includes VAD filtering,
                abbreviation expansion, and clinical spell correction.
              </span>
            </div>
          </section>

          {/* Training Mode Section */}
          <section>
            <h3 className="text-sm font-semibold text-text-primary mb-3">Training & Vocabulary</h3>
            <div className="space-y-2">
              <label className="flex items-center p-3 bg-secondary rounded-lg cursor-pointer hover:bg-opacity-80 transition-colors">
                <input
                  type="checkbox"
                  checked={trainingModeEnabled}
                  onChange={(e) => setTrainingModeEnabled(e.target.checked)}
                  className="mr-3 h-5 w-5 text-primary focus:ring-primary rounded"
                />
                <div>
                  <span className="text-text-primary font-medium block">Enable Training Mode</span>
                  <span className="text-sm text-text-secondary">
                    Click transcript words to correct errors and update vocabulary.
                  </span>
                </div>
              </label>
            </div>
          </section>

          {/* Engine Section — restart is available unless a recording is active (issue #74) */}
          <section>
            <h3 className="text-sm font-semibold text-text-primary mb-3">Engine</h3>
            <div className="space-y-2">
              <Button variant="secondary" onClick={handleRestartEngine} disabled={restarting || recordingActive} className="w-full">
                Restart engine
              </Button>
              {recordingActive && (
                <p className="text-xs text-text-secondary">Stop the recording to restart the engine.</p>
              )}
              <p className="text-xs text-text-secondary">
                Stops and relaunches the transcription engine. Use this if transcription stops responding.
              </p>
              {restartOutcome && (
                <p
                  role="status"
                  aria-live="polite"
                  className={`text-xs ${restartOutcome.ok ? 'text-text-secondary' : 'text-error'}`}
                >
                  {restartOutcome.text}
                </p>
              )}
            </div>
          </section>

          {/* Backend Info Section */}
          <section>
            <h3 className="text-sm font-semibold text-text-primary mb-3">Backend Information</h3>
            {loading ? (
              <div className="p-3 bg-secondary rounded-lg text-text-secondary">
                Loading...
              </div>
            ) : backendInfo ? (
              <div className="space-y-2 text-sm">
                <div className="p-3 bg-secondary rounded-lg">
                  <span className="text-text-secondary">Runtime:</span>{' '}
                  <span className="text-text-primary font-mono">{backendInfo.runtime}</span>
                </div>
                <div className="p-3 bg-secondary rounded-lg">
                  <span className="text-text-secondary">Device:</span>{' '}
                  <span className="text-text-primary font-mono">{backendInfo.device}</span>
                </div>
                <div className="p-3 bg-secondary rounded-lg">
                  <span className="text-text-secondary">Model:</span>{' '}
                  <span className="text-text-primary font-mono">{backendInfo.model}</span>
                </div>
              </div>
            ) : (
              <div className="p-3 bg-secondary rounded-lg text-text-secondary">
                Unable to load backend information
              </div>
            )}
          </section>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-border-color bg-secondary">
          <Button variant="secondary" onClick={handleClose} className="w-full">
            Close
          </Button>
        </div>
      </div>
    </div>
  );
}
