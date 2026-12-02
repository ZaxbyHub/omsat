import { describe, it, expect, beforeEach } from 'vitest';
import { chunkSeparator, joinTranscript } from '../src/lib/transcriptJoin';
import { useAppStore } from '../src/stores/appStore';

describe('transcript chunk join', () => {
  it('separates word chunks with one space', () => {
    expect(joinTranscript('No fracture.', 'Normal alignment.')).toBe('No fracture. Normal alignment.');
  });

  it('starts an empty transcript without a space', () => {
    expect(joinTranscript('', 'Findings: normal.')).toBe('Findings: normal.');
  });

  it('attaches punctuation and line breaks to the previous chunk', () => {
    expect(joinTranscript('No fracture', '. Next')).toBe('No fracture. Next');
    expect(joinTranscript('No fracture', ', no mass')).toBe('No fracture, no mass');
    expect(joinTranscript('Normal.', '\n\nImpression: x')).toBe('Normal.\n\nImpression: x');
  });

  it('keeps one mark when both chunks carry it at the seam', () => {
    expect(joinTranscript('BP 148/90.', '. Heart rate 72.')).toBe('BP 148/90. Heart rate 72.');
    expect(joinTranscript('a,', ', b')).toBe('a, b');
    expect(joinTranscript('Normal.', '.')).toBe('Normal.');
  });

  it('lets a sentence end replace a weaker mark at the seam', () => {
    expect(joinTranscript('No mass,', '. Next')).toBe('No mass. Next');
    expect(joinTranscript('Is it normal:', '? Yes')).toBe('Is it normal? Yes');
    expect(joinTranscript('Is it normal.', '? Yes')).toBe('Is it normal? Yes');
    expect(joinTranscript('Stop.', '! Now')).toBe('Stop! Now');
    expect(joinTranscript('Is it normal?', '. Yes')).toBe('Is it normal? Yes');
    expect(joinTranscript('Normal.', ', next')).toBe('Normal. next');
  });

  it('adds no space after an opening bracket or slash', () => {
    expect(joinTranscript('pressure (', 'seated)')).toBe('pressure (seated)');
    expect(joinTranscript('120/', '80')).toBe('120/80');
    expect(joinTranscript('120', '/80')).toBe('120/80');
  });

  it('adds no space after existing whitespace and ignores an empty chunk', () => {
    expect(chunkSeparator('Plan:\n', 'Rest.')).toBe('');
    expect(joinTranscript('Normal.', '')).toBe('Normal.');
    expect(joinTranscript('Normal.', '   ')).toBe('Normal.');
  });

  it('attaches a mark or line break even when the transcript ends with spaces', () => {
    expect(joinTranscript('No fracture ', '. Next')).toBe('No fracture. Next');
    expect(joinTranscript('No fracture \t', ', no mass')).toBe('No fracture, no mass');
    expect(joinTranscript('Normal. ', '\n\nImpression: x')).toBe('Normal.\n\nImpression: x');
    expect(joinTranscript('No fracture ', 'Next')).toBe('No fracture Next');
  });

  it('drops the leading spaces a legacy caller adds', () => {
    expect(joinTranscript('a', ' b')).toBe('a b');
  });
});

describe('appStore.appendTranscript', () => {
  beforeEach(() => useAppStore.setState({ transcript: '' }));

  it('builds a transcript from rendered chunks', () => {
    const { appendTranscript } = useAppStore.getState();
    appendTranscript('Findings: no fracture');
    appendTranscript('. Alignment normal.');
    appendTranscript('\n\nImpression: normal.');
    appendTranscript('Follow up.');
    expect(useAppStore.getState().transcript).toBe(
      'Findings: no fracture. Alignment normal.\n\nImpression: normal. Follow up.'
    );
  });
});
