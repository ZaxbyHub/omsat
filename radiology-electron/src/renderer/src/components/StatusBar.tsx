import { useState, useEffect } from 'react';
import { useAppStore } from '../stores/appStore';

export function StatusBar() {
  const { backendInfo, setBackendInfo } = useAppStore();
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function fetchInfo() {
      try {
        const info = await window.electronAPI.getBackendInfo();
        setBackendInfo(info);
      } catch (error) {
        console.error('Failed to get backend info:', error);
      } finally {
        setLoading(false);
      }
    }

    fetchInfo();
    const interval = setInterval(fetchInfo, 5000);
    return () => clearInterval(interval);
  }, [setBackendInfo]);

  return (
    <div className="w-full bg-background border-t border-border-color h-8 flex items-center justify-between px-4 text-xs">
      <div className="flex items-center gap-4">
        <span className="text-text-secondary">{backendInfo?.runtime || 'Unknown Runtime'}</span>
        <span className="text-text-secondary">{backendInfo?.model || 'Unknown Model'}</span>
      </div>
      <div className="flex items-center gap-2">
        <div className={`w-2 h-2 rounded-full ${backendInfo?.ready ? 'bg-accent-success' : 'bg-accent-record animate-pulse'}`} />
        <span className={backendInfo?.ready ? 'text-accent-success' : 'text-accent-record'}>
          {loading ? 'Loading...' : backendInfo?.ready ? 'Ready' : 'Not Ready'}
        </span>
      </div>
    </div>
  );
}
