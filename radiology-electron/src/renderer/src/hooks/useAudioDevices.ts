import { useState, useEffect } from 'react';
import { useAppStore } from '../stores/appStore';

export interface AudioDevice {
  deviceId: string;
  label: string;
  kind: MediaDeviceKind;
}

export function useAudioDevices() {
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Reconciliation notice: raised when the persisted selection names a device
  // that no longer exists (issue #18, F-063) and rendered by SettingsPanel.
  const [deviceNotice, setDeviceNotice] = useState<string | null>(null);
  const selectedDevice = useAppStore((state) => state.selectedDevice);
  const setSelectedDevice = useAppStore((state) => state.setSelectedDevice);

  useEffect(() => {
    async function getDevices() {
      setError(null);

      try {
        // Request permission to get device labels
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach(t => t.stop());
        } catch (mediaErr) {
          console.error('[useAudioDevices] getUserMedia failed:', mediaErr);
          // Check for permission denied
          if (mediaErr instanceof Error) {
            if (mediaErr.name === 'NotAllowedError' || mediaErr.name === 'PermissionDeniedError') {
              setError('Microphone permission denied. Please allow access in your browser settings.');
              return;
            }
          }
          // Continue anyway - enumerateDevices might still work
        }

        const allDevices = await navigator.mediaDevices.enumerateDevices();

        const audioInputs = allDevices
          .filter((d) => d.kind === 'audioinput')
          .map(d => ({
            deviceId: d.deviceId,
            label: d.label || `Device ${d.deviceId.slice(0, 8)}...`,
            kind: d.kind
          }));

        console.log(`[useAudioDevices] Found ${audioInputs.length} audio input(s)`);
        setDevices(audioInputs);

        if (audioInputs.length === 0) {
          setError('No microphone found. Please check your connections.');
          return;
        }

        // Read the CURRENT selection, not the mount-time closure: device
        // changes and rehydration land between mounts (issue #18, F-063).
        const currentSelection = useAppStore.getState().selectedDevice;

        const defaultDevice = audioInputs.find(d => d.deviceId === 'default');
        const fallbackId = defaultDevice ? defaultDevice.deviceId : audioInputs[0].deviceId;

        if (!currentSelection) {
          console.log('[useAudioDevices] Auto-selecting device:', fallbackId);
          setSelectedDevice(fallbackId);
          setDeviceNotice(null);
          return;
        }

        // Reconcile a persisted id that no longer exists: keeping it would
        // fail getUserMedia({ exact }) at the next recording (issue #18, F-063).
        if (!audioInputs.some((d) => d.deviceId === currentSelection)) {
          const fallbackLabel =
            (defaultDevice ?? audioInputs[0]).label || 'the default microphone';
          console.log('[useAudioDevices] Persisted device gone; reconciling to:', fallbackId);
          setSelectedDevice(fallbackId);
          setDeviceNotice(
            `Previously selected microphone unavailable — switched to ${fallbackLabel}`
          );
          return;
        }

        setDeviceNotice(null);
      } catch (err) {
        console.error('[useAudioDevices] Failed to enumerate devices:', err);
        setError('Unable to access audio devices. Please check your browser permissions.');
      }
    }

    getDevices();

    navigator.mediaDevices.addEventListener('devicechange', getDevices);
    return () => navigator.mediaDevices.removeEventListener('devicechange', getDevices);
  }, []);

  const handleDeviceChange = (deviceId: string | null) => {
    setSelectedDevice(deviceId);
    setDeviceNotice(null);
  };

  return { devices, selectedDevice, handleDeviceChange, error, deviceNotice };
}
