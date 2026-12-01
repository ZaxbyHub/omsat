// Training Mode clicks whitespace-split words, so a word at the end of a
// sentence or before a comma arrives as "fracture." or "fracture,". The worker
// matches vocabulary keys on word boundaries, so a key with its punctuation
// attached never matches again. Keys are stored without edge punctuation, and
// the in-place splice keeps the punctuation around the corrected word.

const EDGE = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su;

export function splitEdgePunctuation(word: string): { lead: string; core: string; trail: string } {
  const m = EDGE.exec(word);
  if (!m || !m[2]) return { lead: '', core: word, trail: '' };
  return { lead: m[1], core: m[2], trail: m[3] };
}

export function spokenKey(word: string): string {
  return splitEdgePunctuation(word).core;
}
