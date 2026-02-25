import React, { useState, useEffect } from 'react';

interface LoadingScreenProps {
  status: string;
  message: string;
  percent?: number;
  isFirstRun?: boolean;
}

export function LoadingScreen({ status, message, percent, isFirstRun: propIsFirstRun }: LoadingScreenProps) {
  const [dots, setDots] = useState('');
  const [showFirstRun, setShowFirstRun] = useState(false);
  
  // Animated dots for status message
  useEffect(() => {
    const interval = setInterval(() => {
      setDots(prev => {
        if (prev === '...') return '';
        return prev + '.';
      });
    }, 500);
    return () => clearInterval(interval);
  }, []);
  
  // Detect first run if loading takes > 5 seconds
  useEffect(() => {
    const timer = setTimeout(() => {
      if (!propIsFirstRun && percent !== undefined && percent < 100) {
        setShowFirstRun(true);
      }
    }, 5000);
    return () => clearTimeout(timer);
  }, [propIsFirstRun, percent]);
  
  const isFirstRun = propIsFirstRun || showFirstRun;
  const hasProgress = percent !== undefined && percent >= 0 && percent <= 100;
  
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm transition-all duration-300">
      <div className="bg-surface border border-border-color rounded-xl shadow-2xl p-8 max-w-md w-full mx-4 flex flex-col items-center">
        {/* Medical-style pulse animation */}
        <div className="relative w-16 h-16 mb-6">
          <div className="absolute inset-0 border-4 border-accent-record/20 rounded-full"></div>
          <div className="absolute inset-0 border-4 border-accent-record border-t-transparent rounded-full animate-spin"></div>
          <div className="absolute inset-4 bg-accent-record/10 rounded-full animate-pulse"></div>
        </div>

        <h2 className="text-xl font-bold text-text-primary mb-2 text-center">
          OMSAT-C Engine
        </h2>
        
        {/* Progress bar - determinate when percent provided, indeterminate otherwise */}
        <div className="w-full bg-secondary h-2 rounded-full mb-4 overflow-hidden">
          {hasProgress ? (
            <div 
              className="h-full bg-accent-record transition-all duration-300 ease-out"
              style={{ width: `${percent}%` }}
            ></div>
          ) : (
            <div className="h-full bg-accent-record animate-progress-indeterminate"></div>
          )}
        </div>
        
        {/* Percentage display */}
        {hasProgress && (
          <div className="text-sm text-text-secondary mb-2">
            {percent}%
          </div>
        )}

        <p className="text-text-primary font-medium text-center">
          {status}{dots}
        </p>
        
        <p className="text-text-secondary text-sm text-center mt-2">
          {message}
        </p>

        {/* Error state with Retry button */}
        {status === 'error' && (
          <button
            type="button"
            onClick={() => window.electronAPI.restartBackend()}
            className="px-4 py-2 bg-accent-record text-white rounded-lg text-sm font-medium hover:opacity-80 disabled:opacity-50 disabled:cursor-not-allowed"
            aria-label="Retry starting backend service"
          >
            Retry
          </button>
        )}

        {/* First-run messaging */}
        {isFirstRun && (
          <div className="mt-4 p-3 bg-accent-record/10 border border-accent-record/30 rounded-lg w-full">
            <p className="text-sm text-text-primary font-medium text-center">
              Initial setup: optimizing AI models on this device (one-time)
            </p>
            <p className="text-xs text-text-secondary text-center mt-1">
              This may take 2-5 minutes depending on your hardware
            </p>
          </div>
        )}

        {/* Hints */}
        <div className="mt-6 pt-4 border-t border-border-color w-full">
          <p className="text-xs text-text-secondary text-center italic">
            {isFirstRun
              ? "Please don't close the application during setup"
              : "First run may take a few minutes to initialize models."
            }
          </p>
        </div>
      </div>
    </div>
  );
}
