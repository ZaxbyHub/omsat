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

  it('keeps signs, decimal points and percent signs that belong to a number', () => {
    expect(spokenKey('-5')).toBe('-5');
    expect(spokenKey('.5')).toBe('.5');
    expect(spokenKey('-.5,')).toBe('-.5');
    expect(spokenKey('−5,')).toBe('−5');
    expect(spokenKey('–.5,')).toBe('–.5');
    expect(splitEdgePunctuation('(−.5%),')).toEqual({ lead: '(', core: '−.5%', trail: '),' });
    expect(spokenKey('–finding,')).toBe('finding');
    expect(spokenKey('5%.')).toBe('5%');
    expect(spokenKey('5.')).toBe('5');
    expect(new Set(['-5', '.5', '5%', '5'].map(spokenKey)).size).toBe(4);
    expect(splitEdgePunctuation('(-5%),')).toEqual({ lead: '(', core: '-5%', trail: '),' });
  });

  it('keeps combining marks with their letter', () => {
    const decomposed = 'café.';
    expect(splitEdgePunctuation(decomposed)).toEqual({ lead: '', core: 'café', trail: '.' });
  });

  it('matches the worker key rule (python/test_format_tokens.py)', () => {
    const cases: Array<[string, string]> = [
      ['\u201cfracture\u201d', 'fracture'],
      ['fracture\u2026', 'fracture'],
      ['[mass]', 'mass'],
      ['*mass*', 'mass'],
      ['\u00bfqu\u00e9?', 'qu\u00e9'],
      ['cafe\u0301.', 'cafe\u0301'],
      ['-', '-'],
      ['+5', '+5'],
      ['-.5,', '-.5'],
      ['(-5%),', '-5%'],
      ['120/80.', '120/80'],
      ['left-sided', 'left-sided'],
    ];
    for (const [word, key] of cases) expect(spokenKey(word), word).toBe(key);
  });

  it('returns the punctuation to put back around the correction', () => {
    expect(splitEdgePunctuation('(fracture),')).toEqual({ lead: '(', core: 'fracture', trail: '),' });
  });
});
