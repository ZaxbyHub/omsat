import { useAppStore } from '../stores/appStore';

export function StatusBar() {
  // Use selective subscription to prevent re-renders on unrelated store changes
  const backendInfo = useAppStore((state) => state.backendInfo);
  const backendReady = useAppStore((state) => state.backendReady);

  // Note: Backend info is fetched by App.tsx on startup.
  // StatusBar just reads from the store without duplicating the IPC call.

  return (
    <div role="status" aria-live="polite" className="w-full bg-background border-t border-border-color h-8 flex items-center justify-between px-4 text-xs">
      <div className="flex items-center gap-4">
        <span className="text-text-secondary">{backendInfo?.runtime || 'Unknown Runtime'}</span>
        <span className="text-text-secondary">{backendInfo?.model || 'Unknown Model'}</span>
      </div>
      <div className="flex items-center gap-2">
        <div className={`w-2 h-2 rounded-full ${backendReady ? 'bg-accent-success' : 'bg-accent-record animate-pulse'}`} />
        <span className={backendReady ? 'text-accent-success' : 'text-accent-record'}>
          {backendReady ? 'Ready' : 'Initializing...'}
        </span>
      </div>
    </div>
  );
}
