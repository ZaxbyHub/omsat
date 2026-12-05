import { useState, useEffect } from 'react';
import './RecordButton.css';

interface RecordButtonProps {
  recording: boolean;
  onClick: () => void;
  disabled?: boolean;
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0');
  const s = (seconds % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

export function RecordButton({ recording, onClick, disabled }: RecordButtonProps) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    let interval: NodeJS.Timeout | null = null;

    if (recording) {
      interval = setInterval(() => setElapsed((prev) => prev + 1), 1000);
    } else {
      setElapsed(0);
    }

    return () => {
      if (interval) {
        clearInterval(interval);
      }
    };
  }, [recording]);

  // Lumen colors: the idle button is the accent fill, recording is the danger fill,
  // each with its on-fill foreground (>= 4.5:1, lumen-tokens.contrast.test.ts). The
  // recording pulse is component-scoped (RecordButton.css) and off under reduced motion.
  return (
    <div className="flex flex-col items-center gap-1">
      <button
        onClick={onClick}
        disabled={disabled}
        title={disabled
          ? (recording ? 'Stopping recording…' : 'AI engine is still loading...')
          : recording ? 'Stop Recording' : 'Start Recording'}
        className={`
          omsat-record-button ui-focusable
          w-16 h-16 rounded-full flex items-center justify-center
          transition-all duration-300 ease-out
          border-2 border-border-color
          ${disabled
            ? 'bg-raised text-text-secondary cursor-not-allowed opacity-50'
            : recording
              ? 'bg-accent-record text-on-record omsat-record-pulse shadow-record-active hover:scale-105 active:scale-95'
              : 'bg-primary text-on-primary hover:bg-primary-hover hover:scale-105 active:scale-95'
          }
        `}
        aria-label={recording ? 'Stop Recording' : 'Start Recording'}
      >
        <svg
          className="w-8 h-8"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          {recording ? (
            <rect x="6" y="6" width="12" height="12" strokeWidth={3} />
          ) : (
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
            />
          )}
        </svg>
      </button>

      {recording && (
        <span className="text-xs text-accent-record font-mono tabular-nums select-none">
          {formatElapsed(elapsed)}
        </span>
      )}
    </div>
  );
}
