import { describe, it, expect } from 'vitest';
import { spokenKey, splitEdgePunctuation } from '../src/lib/vocabKey';

describe('Training Mode vocabulary key', () => {
  it('strips sentence and clause punctuation from the clicked word', () => {
    expect(spokenKey('fracture.')).toBe('fracture');
    expect(spokenKey('fracture,')).toBe('fracture');
    expect(spokenKey('(seated)')).toBe('seated');
    expect(spokenKey('Findings:')).toBe('Findings');
  });

  it('keeps inner punctuation and plain words', () => {
    expect(spokenKey('left-sided')).toBe('left-sided');
    expect(spokenKey('120/80.')).toBe('120/80');
    expect(spokenKey('hepatic')).toBe('hepatic');
  });

  it('leaves a word made only of punctuation unchanged', () => {
    expect(spokenKey('-')).toBe('-');
  });

  it('returns the punctuation to put back around the correction', () => {
    expect(splitEdgePunctuation('(fracture),')).toEqual({ lead: '(', core: 'fracture', trail: '),' });
  });
});
