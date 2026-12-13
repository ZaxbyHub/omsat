import type { CaptureAttemptStatus } from '../hooks/useAudioRecorder';
import { useAppStore } from '../stores/appStore';
import { Button, StatusPill } from '../ui';

interface StatusBarProps {
  captureStatus?: CaptureAttemptStatus | null;
  onRetry?: () => void;
}

function describeCapture(capture: CaptureAttemptStatus): string {
  switch (capture.phase) {
    case 'starting':
      return 'Opening microphone';
    case 'recording':
      return capture.device ? `Recording · ${capture.device}` : 'Recording';
    case 'failed':
      return capture.message ?? 'Microphone unavailable';
    case 'stopped':
      return capture.message ? `Recording stopped · ${capture.message}` : 'Recording stopped';
  }
}

export function StatusBar({ captureStatus, onRetry }: StatusBarProps = {}) {
  const backendInfo = useAppStore((state) => state.backendInfo);
  const backendReady = useAppStore((state) => state.backendReady);
  const backendMessage = useAppStore((state) => state.backendStatus.message);
  const recordingStatus = useAppStore((state) => state.recordingStatus);
  const retry = captureStatus?.retryable && recordingStatus === 'idle' && onRetry;
  const idleText = backendReady ? 'Ready' : 'Initializing...';
  const attemptText = captureStatus ? describeCapture(captureStatus) : idleText;
  const text = recordingStatus === 'stopping' ? 'Finishing recording' : attemptText;
  const tone = captureStatus?.retryable ? 'warning' : backendReady ? 'success' : 'info';

  return (
    <div className="w-full bg-background border-t border-border-color h-8 flex items-center gap-2 px-4 text-xs">
      <div role="status" aria-label="Microphone status" aria-live="polite" className="flex min-w-0 flex-1 items-center justify-between gap-2">
        <div className="flex shrink-0 items-center gap-4">
          <span className="text-text-secondary">{backendInfo?.runtime || 'Unknown Runtime'}</span>
          <span className="text-text-secondary">{backendInfo?.model || 'Unknown Model'}</span>
        </div>
        {!backendReady && recordingStatus !== 'idle' && (
          <span className="truncate text-text-secondary" title={backendMessage}>Engine unavailable · {backendMessage}</span>
        )}
        <StatusPill status={tone} className="min-w-0">
          <span className="truncate" title={captureStatus ? text : undefined}>{text}</span>
        </StatusPill>
      </div>
      {retry && (
        <Button variant="ghost" size="sm" disabled={!backendReady} onClick={retry}>
          Retry microphone
        </Button>
      )}
    </div>
  );
}
