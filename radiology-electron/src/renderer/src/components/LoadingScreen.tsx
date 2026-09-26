import { useRef, useState, useEffect } from 'react';
import { isIpcFailure } from '../lib/ipcResult';

interface LoadingScreenProps {
  status: string;
  message: string;
  /** Live backend load progress (issue #18, F-075): `{percent, message}`
   * payloads from the backend-progress channel. */
  progress?: { percent: number | null; message: string } | null;
}

export function LoadingScreen({ status, message, progress }: LoadingScreenProps) {
  const [dots, setDots] = useState('');
  const [restarting, setRestarting] = useState(false);
  // Synchronous in-flight guard: two rapid clicks must issue exactly one
  // restart request (issue #18, F-070).
  const restartingRef = useRef(false);

  useEffect(() => {
    const interval = setInterval(() => {
      setDots(prev => (prev === '...' ? '' : prev + '.'));
    }, 500);
    return () => clearInterval(interval);
  }, []);

  const isError = status === 'error';

  const handleRetry = async () => {
    if (restartingRef.current) return;
    restartingRef.current = true;
    setRestarting(true);
    try {
      const result = await window.electronAPI.restartBackend();
      if (isIpcFailure(result)) {
        console.error('Backend restart failed:', result.error);
      }
    } catch (err) {
      console.error('Backend restart failed:', err);
    } finally {
      restartingRef.current = false;
      setRestarting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-background/80 backdrop-blur-sm">
      <div className="bg-surface border border-border-color rounded-xl shadow-2xl p-8 max-w-sm w-full mx-4 flex flex-col items-center">

        {/* Icon: spinner or error cross */}
        <div className="relative w-14 h-14 mb-6">
          {isError ? (
            <div className="w-14 h-14 rounded-full bg-accent-record/10 border-2 border-accent-record flex items-center justify-center">
              <span className="text-accent-record text-2xl font-bold select-none">✕</span>
            </div>
          ) : (
            <>
              <div className="absolute inset-0 border-4 border-primary/20 rounded-full" />
              <div className="absolute inset-0 border-4 border-primary border-t-transparent rounded-full animate-spin" />
            </>
          )}
        </div>

        <h2 className="text-lg font-semibold text-text-primary mb-1 text-center">
          {isError ? 'Failed to start' : `Starting OMSAT-C${dots}`}
        </h2>

        <p className="text-sm text-text-secondary text-center break-words">
          {message}
        </p>

        {/* Progress surface (issue #18, F-075): the percent must be visible as
            text AND exposed via aria-valuenow for assistive tech. */}
        {progress && typeof progress.percent === 'number' && (
          <div className="w-full mt-4">
            <div
              role="progressbar"
              aria-label="Backend load progress"
              aria-valuenow={progress.percent}
              aria-valuemin={0}
              aria-valuemax={100}
              className="w-full h-2 bg-secondary rounded-full overflow-hidden"
            >
              <div
                className="h-full bg-primary"
                style={{ width: `${Math.min(100, Math.max(0, progress.percent))}%` }}
              />
            </div>
            <p className="text-xs text-text-secondary text-center mt-1">{progress.percent}%</p>
          </div>
        )}

        {isError && (
          <button
            type="button"
            onClick={handleRetry}
            disabled={restarting}
            className="mt-5 px-5 py-2 bg-accent-record text-white rounded-lg text-sm font-medium hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label="Retry starting backend service"
          >
            {restarting ? 'Restarting…' : 'Retry'}
          </button>
        )}
      </div>
    </div>
  );
}
