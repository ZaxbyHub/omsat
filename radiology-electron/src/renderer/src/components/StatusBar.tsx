import { useState, useEffect } from 'react';
import { useAppStore } from '../stores/appStore';

export function StatusBar() {
  const { backendInfo, backendReady, setBackendInfo } = useAppStore();
  const [loading, setLoading] = useState(true);

  // Fetch static backend info once on mount (runtime/model/device don't change after startup).
  // backendReady is kept current by App.tsx via IPC event subscription — no polling needed.
  useEffect(() => {
    window.electronAPI.getBackendInfo().then((info) => {
      setBackendInfo(info);
    }).catch((err) => {
      console.error('Failed to get backend info:', err);
    }).finally(() => {
      setLoading(false);
    });
  }, [setBackendInfo]);

  return (
    <div className="w-full bg-background border-t border-border-color h-8 flex items-center justify-between px-4 text-xs">
      <div className="flex items-center gap-4">
        <span className="text-text-secondary">{backendInfo?.runtime || 'Unknown Runtime'}</span>
        <span className="text-text-secondary">{backendInfo?.model || 'Unknown Model'}</span>
      </div>
      <div className="flex items-center gap-2">
        <div className={`w-2 h-2 rounded-full ${backendReady ? 'bg-accent-success' : 'bg-accent-record animate-pulse'}`} />
        <span className={backendReady ? 'text-accent-success' : 'text-accent-record'}>
          {loading ? 'Loading...' : backendReady ? 'Ready' : 'Not Ready'}
        </span>
      </div>
    </div>
  );
}
