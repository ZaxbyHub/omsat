import React, { useEffect, useState } from 'react';
import { useAppStore } from '../stores/appStore';
import { useAudioDevices } from '../hooks/useAudioDevices';
import { Button } from './common/Button';

export function SettingsPanel() {
  const { settingsOpen, setSettingsOpen, decodingMode, setDecodingMode, trainingModeEnabled, setTrainingModeEnabled } = useAppStore();
  const { devices, selectedDevice, handleDeviceChange } = useAudioDevices();
  const [backendInfo, setBackendInfo] = useState<any>(null);
  const [loading, setLoading] = useState(false);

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

  const handleClose = () => {
    setSettingsOpen(false);
  };

  const handleDeviceSelect = (e: React.ChangeEvent<HTMLSelectElement>) => {
    handleDeviceChange(e.target.value || null);
  };

  const handleDecodingModeChange = (mode: 'greedy' | 'beam_search') => {
    setDecodingMode(mode);
  };

  if (!settingsOpen) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black bg-opacity-60 backdrop-blur-sm transition-opacity duration-200"
        onClick={handleClose}
      />

      {/* Settings Panel */}
      <div className="relative w-96 bg-surface rounded-xl shadow-lg border border-border-color overflow-hidden transform transition-transform duration-200">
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
              <select
                value={selectedDevice || ''}
                onChange={handleDeviceSelect}
                className="w-full bg-secondary text-text-primary px-4 py-2 rounded-lg border border-border-color focus:ring-2 focus:ring-primary focus:outline-none"
              >
                <option value="">Default Device</option>
                {devices.map((device) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `Device ${device.deviceId.slice(0, 5)}...`}
                  </option>
                ))}
              </select>
            </div>
          </section>

          {/* Decoding Mode Section */}
          <section>
            <h3 className="text-sm font-semibold text-text-primary mb-3">Decoding Mode</h3>
            <div className="space-y-2">
              <label className="flex items-center p-3 bg-secondary rounded-lg cursor-pointer hover:bg-opacity-80 transition-colors">
                <input
                  type="radio"
                  name="decodingMode"
                  value="greedy"
                  checked={decodingMode === 'greedy'}
                  onChange={() => handleDecodingModeChange('greedy')}
                  className="mr-3 text-primary focus:ring-primary"
                />
                <div>
                  <span className="text-text-primary font-medium block">Greedy</span>
                  <span className="text-sm text-text-secondary">Fastest, lower accuracy</span>
                </div>
              </label>
              <label className="flex items-center p-3 bg-secondary rounded-lg cursor-pointer hover:bg-opacity-80 transition-colors">
                <input
                  type="radio"
                  name="decodingMode"
                  value="beam_search"
                  checked={decodingMode === 'beam_search'}
                  onChange={() => handleDecodingModeChange('beam_search')}
                  className="mr-3 text-primary focus:ring-primary"
                />
                <div>
                  <span className="text-text-primary font-medium block">Beam Search</span>
                  <span className="text-sm text-text-secondary">Slower, higher accuracy</span>
                </div>
              </label>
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
