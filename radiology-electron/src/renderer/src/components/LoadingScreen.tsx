import { useState, useEffect } from 'react';

interface LoadingScreenProps {
  status: string;
  message: string;
}

export function LoadingScreen({ status, message }: LoadingScreenProps) {
  const [dots, setDots] = useState('');

  useEffect(() => {
    const interval = setInterval(() => {
      setDots(prev => (prev === '...' ? '' : prev + '.'));
    }, 500);
    return () => clearInterval(interval);
  }, []);

  const isError = status === 'error';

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

        {isError && (
          <button
            type="button"
            onClick={() => window.electronAPI.restartBackend()}
            className="mt-5 px-5 py-2 bg-accent-record text-white rounded-lg text-sm font-medium hover:opacity-80 transition-opacity"
            aria-label="Retry starting backend service"
          >
            Retry
          </button>
        )}
      </div>
    </div>
  );
}
