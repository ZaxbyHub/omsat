import React, { Component, ErrorInfo, ReactNode } from 'react';
import { Button } from './Button';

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
    if (this.state.error) {
      navigator.clipboard.writeText(this.state.error.toString());
    }
  };

  public render() {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center h-screen bg-background text-text-primary p-8">
          <div className="bg-surface p-8 rounded-xl border border-border-color shadow-lg max-w-lg w-full text-center">
            <h1 className="text-2xl font-bold mb-4 text-red-500">Something went wrong</h1>
            <p className="text-text-secondary mb-6">
              The application encountered an unexpected error.
            </p>
            
            <div className="bg-background p-4 rounded-md border border-border-color mb-6 text-left overflow-auto max-h-40">
              <code className="text-xs text-red-400 font-mono">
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
