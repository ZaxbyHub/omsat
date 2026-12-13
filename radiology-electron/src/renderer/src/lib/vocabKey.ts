// Training Mode clicks whitespace-split words, so a word at the end of a
// sentence or before a comma arrives as "fracture." or "fracture,". The worker
// matches vocabulary keys on word boundaries, so a key with its punctuation
// attached never matches again. Keys are stored without edge punctuation, and
// the in-place splice keeps the punctuation around the corrected word.
//
// Edge characters that are part of a value stay in the key: a sign or decimal
// point directly before a digit ("-5", ".5", "-.5") and a percent sign directly
// after one ("5%"); otherwise all of them would collapse to the key "5" and a
// correction would rewrite every standalone 5. Combining marks belong to the
// letter they follow ("café" keeps its accent).

const CORE = /[\p{L}\p{N}\p{M}]/u;
const DIGIT = /\p{N}/u;

export function splitEdgePunctuation(word: string): { lead: string; core: string; trail: string } {
  const chars = Array.from(word);
  let start = chars.findIndex((c) => CORE.test(c));
  if (start < 0) return { lead: '', core: word, trail: '' };
  let end = chars.length - 1;
  while (end > start && !CORE.test(chars[end])) end -= 1;
  if (DIGIT.test(chars[start])) {
    if (start > 0 && chars[start - 1] === '.') start -= 1;
    if (start > 0 && (chars[start - 1] === '-' || chars[start - 1] === '+' || chars[start - 1] === '−' || chars[start - 1] === '–')) start -= 1;
  }
  if (DIGIT.test(chars[end]) && chars[end + 1] === '%') end += 1;
  return {
    lead: chars.slice(0, start).join(''),
    core: chars.slice(start, end + 1).join(''),
    trail: chars.slice(end + 1).join(''),
  };
}

export function spokenKey(word: string): string {
  return splitEdgePunctuation(word).core;
}
