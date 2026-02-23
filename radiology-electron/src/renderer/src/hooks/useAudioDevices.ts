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

        if (!selectedDevice && audioInputs.length > 0) {
          const defaultDevice = audioInputs.find(d => d.deviceId === 'default');
          const newId = defaultDevice ? defaultDevice.deviceId : audioInputs[0].deviceId;
          console.log('[useAudioDevices] Auto-selecting device:', newId);
          setSelectedDevice(newId);
        }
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
  };

  return { devices, selectedDevice, handleDeviceChange, error };
}
