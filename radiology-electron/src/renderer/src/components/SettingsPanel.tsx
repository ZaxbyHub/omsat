import React, { useRef, useState } from 'react';
import { useAppStore } from '../stores/appStore';
import { useAudioDevices } from '../hooks/useAudioDevices';
import { isIpcFailure } from '../lib/ipcResult';
import { BackendInfoIpcError, fetchCurrentBackendInfo, invalidateBackendInfo } from '../lib/backendInfo';
import { useTheme, type ThemePreference } from '../lib/theme';
import { Banner, Button, Checkbox, Dialog, KeyValueList, SegmentedControl, Select, TextInput } from '../ui';
import './SettingsPanel.css';

/**
 * A ui/Dialog (issue #64), adopted together with KeyboardHelp: the overlay stack owns
 * Escape while it is open (capture phase), so the key closes Settings and never reaches
 * the app's clear-arm shortcut (c10n-dialog-escape.test.tsx). Focus opens on the Close
 * button (as the old header close did), so a habitual Space or arrow key cannot change a
 * setting, and returns to the opener on close. Only the body scrolls (SettingsPanel.css), so
 * the title and Close stay in view in the 900x650 window.
 *
 * Section headings stay single-line <h3> elements: the docs-truth gate
 * (scripts/check-doc-truth.sh P19) reads them as the valid `Settings -> <section>` names.
 */
const THEME_OPTIONS: { value: ThemePreference; label: string; testId: string }[] = [
  { value: 'light', label: 'Light', testId: 'theme-light' },
  { value: 'dark', label: 'Dark', testId: 'theme-dark' },
  { value: 'system', label: 'System', testId: 'theme-system' },
];

export function SettingsPanel() {
  const {
    settingsOpen, setSettingsOpen, trainingModeEnabled, setTrainingModeEnabled, highpassHz, setHighpassHz,
    isRecording, recordingStatus, setBackendReady, setBackendStatus, backendInfo, setBackendInfo,
  } = useAppStore();
  // A restart kills the worker and loses any recording in progress (or one
  // that is starting/stopping). It stays enabled while the engine is loading
  // or failed: that is the recovery control.
  const recordingActive = isRecording || recordingStatus === 'starting' || recordingStatus === 'stopping';
  const { devices, selectedDevice, handleDeviceChange, error: deviceError, deviceNotice } = useAudioDevices();
  const [restarting, setRestarting] = useState(false);
  const [restartOutcome, setRestartOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  const restartingRef = useRef(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const { preference, setPreference } = useTheme();

  // Success means the main process killed the old worker and spawned a new
  // one; the engine may still be loading, so the text says "started".
  // Close the start gate immediately so the record button or Space cannot
  // start a recording while the old worker is stopping.
  const restoreBackendState = async () => {
    try {
      const info = await fetchCurrentBackendInfo();
      if (!info) return;
      setBackendInfo(info);
      if (info.ready) {
        setBackendReady(true);
        setBackendStatus({ state: 'ready', message: 'Ready' });
      } else {
        // The restart failed and the engine is not ready: show the error
        // state so the loading screen offers Retry instead of a spinner.
        const detail = info.message ? `: ${info.message}` : '';
        setBackendReady(false);
        setBackendStatus({ state: 'error', message: `Engine restart failed${detail}` });
      }
    } catch (error) {
      setBackendReady(false);
      setBackendStatus({
        state: 'error',
        message: error instanceof BackendInfoIpcError
          ? 'Engine restart failed'
          : 'Engine restart failed; engine status is unknown',
      });
    }
  };

  const handleRestartEngine = async () => {
    if (restartingRef.current) return;
    restartingRef.current = true;
    setRestarting(true);
    setRestartOutcome(null);
    invalidateBackendInfo(setBackendInfo);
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

  const sectionHeading = 'text-sm font-semibold text-text-primary mb-3';
  const help = 'text-xs text-text-tertiary';

  return (
    <Dialog
      open={settingsOpen}
      onClose={handleClose}
      closeShortcut="settings"
      title="Settings"
      className="omsat-settings-dialog"
      initialFocus={closeRef}
      footer={
        <Button ref={closeRef} variant="secondary" onClick={handleClose} className="w-full">
          Close
        </Button>
      }
    >
      <div className="space-y-6">
        {/* Audio Device Section */}
        <section>
          <h3 className={sectionHeading}>Audio Device</h3>
          <div className="space-y-2">
            {deviceError && <Banner tone="danger">{deviceError}</Banner>}
            {deviceNotice && <Banner tone="info">{deviceNotice}</Banner>}
            <Select
              value={selectedDevice || ''}
              onChange={handleDeviceSelect}
              aria-label="Audio device"
            >
              <option value="">Default Device</option>
              {devices.map((device) => (
                <option key={device.deviceId} value={device.deviceId}>
                  {device.label || `Device ${device.deviceId.slice(0, 5)}...`}
                </option>
              ))}
            </Select>
            <p className={help}>Applies to the next recording</p>
          </div>
        </section>

        {/* Audio Input Processing — the high-pass cutoff is a real setting
            (issue #18, LOW-17); the value is applied when the next
            recording opens its capture graph. */}
        <section>
          <h3 className={sectionHeading}>Audio Input Processing</h3>
          <div className="space-y-2">
            <label htmlFor="highpass-input" className="text-text-primary text-sm block">
              High-pass filter cutoff (Hz)
            </label>
            <TextInput
              id="highpass-input"
              type="number"
              min={50}
              max={500}
              step={10}
              value={highpassHz}
              onChange={(e) => setHighpassHz(Number(e.target.value))}
              aria-describedby="highpass-help"
            />
            <p id="highpass-help" className={help}>
              Removes low-frequency rumble before transcription. Applies to the next recording. Default 100 Hz.
            </p>
          </div>
        </section>

        {/* Decoding Section — the MedASR CTC worker is greedy-only, so this is
            a fixed fact, not a preference the app could honor (issue #17). */}
        <section>
          <h3 className={sectionHeading}>Decoding</h3>
          <div className="p-3 bg-sunken border border-border-color rounded-card">
            <span className="text-text-primary text-sm font-medium block">
              Decoding: greedy CTC (fastest, fixed for the MedASR model)
            </span>
            <p className="text-xs text-text-secondary mt-2">
              Optional stages reported when this engine started. A stage can fail later during use.
            </p>
            <dl className="text-sm text-text-secondary mt-2 space-y-1">
              <div><dt className="inline">Silero VAD </dt><dd className="inline">{backendInfo?.stages?.vad ?? 'unknown'}</dd></div>
              <div><dt className="inline">Abbreviation expansion </dt><dd className="inline">{backendInfo?.stages?.abbreviations ?? 'unknown'}</dd></div>
              <div><dt className="inline">Clinical spelling </dt><dd className="inline">{backendInfo?.stages?.spelling ?? 'unknown'}</dd></div>
            </dl>
            {(backendInfo?.stages?.vad === 'missing' || backendInfo?.stages?.vad === 'failed') && (
              <p className="text-xs text-text-secondary mt-2">Silero VAD is unavailable. Dictation continues without VAD filtering. See %APPDATA%\OMSAT-C\worker.log.</p>
            )}
            {(backendInfo?.stages?.spelling === 'failed' || backendInfo?.stages?.spelling === 'missing' || backendInfo?.stages?.abbreviations === 'failed' || backendInfo?.stages?.abbreviations === 'missing') && (
              <p className="text-xs text-text-secondary mt-2">An optional text stage could not load. Check %APPDATA%\OMSAT-C\worker.log. Reinstall OMSAT-C if the installation is incomplete, then restart the engine.</p>
            )}
          </div>
        </section>

        {/* Training Mode Section */}
        <section>
          <h3 className={sectionHeading}>Training &amp; Vocabulary</h3>
          {/* The label is JSX text, not a string prop: the docs-truth gate (P19) reads
              control labels from JSX text, and the user guide names this one. */}
          <Checkbox
            checked={trainingModeEnabled}
            onChange={(e) => setTrainingModeEnabled(e.target.checked)}
            label={<>Enable Training Mode</>}
            description="Click transcript words to correct errors and update vocabulary."
          />
        </section>

        {/* Appearance (issue #65): the vendored SegmentedControl (native radios in a fieldset),
            persisted by ThemeContext; System follows the OS light/dark setting. */}
        <section>
          <h3 className={sectionHeading}>Appearance</h3>
          <SegmentedControl
            legend="Theme"
            hideLegend
            options={THEME_OPTIONS}
            value={preference}
            onChange={(value) => setPreference(value as ThemePreference)}
          />
          <p className={`${help} mt-2`}>System follows the light or dark setting of Windows.</p>
        </section>

        {/* Engine Section — restart is available unless a recording is active (issue #74) */}
        <section>
          <h3 className={sectionHeading}>Engine</h3>
          <div className="space-y-2">
            <Button
              variant="secondary"
              onClick={handleRestartEngine}
              disabled={restarting || recordingActive}
              className="w-full disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Restart engine
            </Button>
            {recordingActive && (
              <p className={help}>Stop the recording to restart the engine.</p>
            )}
            <p className={help}>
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
          <h3 className={sectionHeading}>Backend Information</h3>
          {backendInfo ? (
            <KeyValueList
              items={[
                { key: 'runtime', label: 'Runtime', value: <span className="font-mono">{backendInfo.runtime}</span> },
                { key: 'device', label: 'Device', value: <span className="font-mono">{backendInfo.ready ? backendInfo.device : 'Unknown'}</span> },
                { key: 'model', label: 'Model', value: <span className="font-mono">{backendInfo.ready ? backendInfo.model : 'Unknown'}</span> },
              ]}
            />
          ) : (
            <div className="p-3 bg-sunken rounded-card text-text-secondary text-sm">
              Unable to load backend information
            </div>
          )}
        </section>
      </div>
    </Dialog>
  );
}
