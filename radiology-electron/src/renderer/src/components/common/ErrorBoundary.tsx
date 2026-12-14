import { Component, ErrorInfo, ReactNode } from 'react';
import { Button } from '../../ui';
import { discardStaleClipboardWrite, queueClipboardWrite } from '../../lib/clipboardWrites';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null
  };

  private mounted = false;

  public componentDidMount() {
    this.mounted = true;
  }

  public componentWillUnmount() {
    this.mounted = false;
    discardStaleClipboardWrite();
  }

  public static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleCopyError = () => {
    const error = this.state.error;
    if (!error) return;
    queueClipboardWrite({
      text: error.toString(),
      isCurrent: () => this.mounted && this.state.error === error,
    });
  };

  public render() {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center h-screen bg-background text-text-primary p-8">
          <div className="bg-raised p-8 rounded-overlay border border-border-color max-w-lg w-full text-center">
            <h1 className="text-2xl font-bold mb-4 text-error">Something went wrong</h1>
            <p className="text-text-secondary mb-6">
              The application encountered an unexpected error.
            </p>
            
            <div className="bg-sunken p-4 rounded-control border border-border-color mb-6 text-left overflow-auto max-h-40">
              <code className="text-xs text-error font-mono">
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
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
