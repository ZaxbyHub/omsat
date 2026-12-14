import { Component, ErrorInfo, ReactNode } from 'react';
import { Button } from '../../ui';
import {
  discardStaleClipboardWrite, getClipboardActivity, queueClipboardWrite, subscribeClipboardActivity,
} from '../../lib/clipboardWrites';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  copyStatus: 'idle' | 'pending' | 'success' | 'failed';
  clipboardBusy: boolean;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    copyStatus: 'idle',
    clipboardBusy: getClipboardActivity() !== 'idle',
  };

  private mounted = false;
  private copyRequest: object | undefined;
  private unsubscribeClipboard: (() => void) | undefined;

  public componentDidMount() {
    this.mounted = true;
    const syncClipboardActivity = () => {
      const clipboardBusy = getClipboardActivity() !== 'idle';
      this.setState(state => state.clipboardBusy === clipboardBusy ? null : { clipboardBusy });
    };
    this.unsubscribeClipboard = subscribeClipboardActivity(syncClipboardActivity);
    document.addEventListener('copy', this.handleNativeCopy);
    syncClipboardActivity();
  }

  public componentWillUnmount() {
    this.mounted = false;
    this.copyRequest = undefined;
    this.unsubscribeClipboard?.();
    document.removeEventListener('copy', this.handleNativeCopy);
    discardStaleClipboardWrite();
  }

  public static getDerivedStateFromError(error: Error): Pick<State, 'hasError' | 'error'> {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleNativeCopy = () => {
    if (!this.state.hasError) return;
    this.copyRequest = undefined;
    this.setState({ copyStatus: 'idle' });
    discardStaleClipboardWrite();
  };

  private handleCopyError = () => {
    const error = this.state.error;
    if (!error || this.copyRequest) return;
    const request = {};
    this.copyRequest = request;
    const isCurrent = () => this.mounted && this.copyRequest === request && this.state.error === error;
    this.setState({ copyStatus: 'pending' });
    queueClipboardWrite({
      text: error.toString(),
      isCurrent,
      finished: (success) => {
        if (!isCurrent()) return;
        this.copyRequest = undefined;
        this.setState({ copyStatus: success ? 'success' : 'failed' });
      },
    });
  };

  public render() {
    if (this.state.hasError) {
      const { clipboardBusy, copyStatus } = this.state;
      return (
        <div className="flex flex-col items-center justify-center h-screen bg-background text-text-primary p-8">
          <div className="bg-raised p-8 rounded-overlay border border-border-color max-w-lg w-full text-center">
            <h1 className="text-2xl font-bold mb-4 text-error">Something went wrong</h1>
            <p className="text-text-secondary mb-6">
              The application encountered an unexpected error.
            </p>
            
            <div className="bg-sunken p-4 rounded-control border border-border-color mb-6 text-left overflow-auto max-h-40">
              <code className="text-xs text-error font-mono select-text">
                {this.state.error?.toString() || 'Unknown error'}
              </code>
            </div>

            <div className="flex gap-4 justify-center">
              <Button onClick={this.handleReload} variant="primary">
                Reload App
              </Button>
              <Button onClick={this.handleCopyError} variant="secondary">
                Copy Error
              </Button>
            </div>
            <div role="status" className="text-sm text-text-secondary">
              {copyStatus === 'pending' && <p className="mt-3">Copying error…</p>}
              {copyStatus === 'success' && <p className="mt-3">Error copied.</p>}
              {copyStatus === 'failed' && <p className="mt-3">Could not copy the error. Select the error text to copy it manually.</p>}
              {clipboardBusy && <p className="mt-3">A pending app write can replace manually copied text. Wait for it to finish before copying or pasting.</p>}
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
