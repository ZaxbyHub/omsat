import { useState } from 'react';
import { useAppStore } from '../stores/appStore';

export function TranscriptionPanel() {
  const { transcript, setTranscript } = useAppStore();
  const [copied, setCopied] = useState(false);
  
  const handleCopy = async () => {
    let success = false;
    
    // Try modern Clipboard API first
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(transcript);
        success = true;
      }
    } catch (error) {
      console.log('Clipboard API failed, trying fallback...');
    }
    
    // Fallback to document.execCommand for older browsers/compatibility
    if (!success) {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = transcript;
        textarea.style.position = 'fixed';
        textarea.style.left = '-999999px';
        textarea.style.top = '-999999px';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        
        const result = document.execCommand('copy');
        document.body.removeChild(textarea);
        
        if (result) {
          success = true;
        }
      } catch (fallbackError) {
        console.error('Fallback copy also failed:', fallbackError);
      }
    }
    
    // Show visual feedback on success
    if (success) {
      console.log('Transcript copied to clipboard');
      setCopied(true);
      setTimeout(() => {
        setCopied(false);
      }, 2000);
    } else {
      console.error('Failed to copy to clipboard');
    }
  };

  const handleClear = () => {
    setTranscript('');
  };

  return (
    <div className="h-full flex flex-col min-h-0 p-6">
      {/* Transcription Panel Container */}
      <div className="flex-1 flex flex-col bg-surface rounded-lg shadow-sm border border-border-color p-6 relative">
        
        {/* Floating Copy Button */}
        <button
          onClick={handleCopy}
          disabled={!transcript}
          className="absolute top-4 right-4 px-3 py-1.5 bg-surface hover:bg-border-color text-text-primary text-sm rounded border border-border-color disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {copied ? 'Copied!' : 'Copy'}
        </button>

        {/* Transcript content */}
        <div className="flex-1 overflow-auto mt-8">
          {transcript ? (
            <pre className="font-mono text-base text-text-primary whitespace-pre-wrap leading-relaxed">
              {transcript}
            </pre>
          ) : (
            <p className="text-text-secondary">Ready to transcribe...</p>
          )}
        </div>

        {/* Footer - Word count */}
        <div className="flex items-center justify-between mt-4 pt-4 border-t border-border-color">
          <span className="text-sm text-text-secondary">
            Words: {transcript.trim().split(/\s+/).filter((word) => word.length > 0).length}
          </span>
          <span className="text-sm text-text-secondary">
            Characters: {transcript.length}
          </span>
        </div>
      </div>

      {/* Clear Button outside panel */}
      <div className="flex justify-end mt-4">
        <button
          onClick={handleClear}
          className="px-4 py-2 bg-surface hover:bg-border-color text-text-primary text-sm rounded border border-border-color transition-colors"
        >
          Clear
        </button>
      </div>
    </div>
  );
}
