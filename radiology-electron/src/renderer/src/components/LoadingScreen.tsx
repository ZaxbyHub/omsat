import { useRef, useState, useEffect } from 'react';
import { isIpcFailure } from '../lib/ipcResult';
import { Button, ProgressBar } from '../ui';
import { FROZEN_LOADING_DOTS, isVisualFreeze } from '../lib/visualFreeze';
import './LoadingScreen.css';

interface LoadingScreenProps {
  status: string;
  message: string;
  /** Live backend load progress (issue #18, F-075): `{percent, message}`
   * payloads from the backend-progress channel. */
  progress?: { percent: number | null; message: string } | null;
}

/**
 * The engine gate. It sits at the Lumen `contained` layer (z-contained, 200): above the
 * page, below the dialogs (1000) so Settings, which holds the restart-engine recovery
 * control, stays usable over it, and below the toasts (1200) so an error raised while the
 * engine loads is still seen (issue #64; c7n-stacking-lumen.test.tsx).
 */
export function LoadingScreen({ status, message, progress }: LoadingScreenProps) {
  // Visual-sweep seam (lib/visualFreeze.ts): a fixed ellipsis and no interval.
  const frozen = isVisualFreeze();
  const [dots, setDots] = useState(frozen ? FROZEN_LOADING_DOTS : '');
  const [restarting, setRestarting] = useState(false);
  // Synchronous in-flight guard: two rapid clicks must issue exactly one
  // restart request (issue #18, F-070).
  const restartingRef = useRef(false);

  useEffect(() => {
    if (frozen) return;
    const interval = setInterval(() => {
      setDots(prev => (prev === '...' ? '' : prev + '.'));
    }, 500);
    return () => clearInterval(interval);
  }, [frozen]);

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
    // A region named by its heading, so the gate's content sits in a landmark (axe "region").
    <section
      aria-labelledby="omsat-loading-title"
      className="omsat-loading-scrim fixed inset-0 z-contained flex items-center justify-center"
    >
      <div className="bg-raised border border-border-color rounded-overlay p-8 max-w-sm w-full mx-4 flex flex-col items-center">

        {/* Icon: spinner or error cross */}
        <div className="relative w-14 h-14 mb-6">
          {isError ? (
            <div className="w-14 h-14 rounded-full bg-danger-subtle border-2 border-accent-record flex items-center justify-center">
              <span className="text-accent-record text-2xl font-bold select-none" aria-hidden="true">✕</span>
            </div>
          ) : (
            <>
              <div className="absolute inset-0 border-4 border-selected rounded-full" />
              <div className="absolute inset-0 border-4 border-primary border-t-transparent rounded-full animate-spin motion-reduce:animate-none" />
            </>
          )}
        </div>

        <h2 id="omsat-loading-title" className="text-lg font-semibold text-text-primary mb-1 text-center">
          {isError ? 'Failed to start' : `Starting OMSAT-C${dots}`}
        </h2>

        <p className="text-sm text-text-secondary text-center break-words">
          {message}
        </p>

        {isError && /openvino_model\.bin/i.test(message) && !/unset INFERENCE_BACKEND/i.test(message) && (
          <p className="text-xs text-text-secondary text-center mt-3">
            Unset INFERENCE_BACKEND and relaunch OMSAT-C to use the bundled engine.
          </p>
        )}

        {/* Progress surface (issue #18, F-075): the percent must be visible as
            text AND exposed via aria-valuenow for assistive tech. */}
        {progress && typeof progress.percent === 'number' && (
          <div className="w-full mt-4">
            <ProgressBar label="Backend load progress" value={progress.percent} />
            <p className="text-xs text-text-secondary text-center mt-1">{progress.percent}%</p>
          </div>
        )}

        {isError && (
          <Button
            variant="primary"
            onClick={handleRetry}
            disabled={restarting}
            className="mt-5 disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label="Retry starting backend service"
          >
            {restarting ? 'Restarting…' : 'Retry'}
          </Button>
        )}
      </div>
    </section>
  );
}
