// Browser composition lives in the active textarea until it is settled.
const activeCompositions = new Set<() => void>();

export function registerTranscriptComposition(settle: () => void) {
  activeCompositions.add(settle);
  return () => { activeCompositions.delete(settle); };
}

export function isTranscriptComposing() {
  return activeCompositions.size > 0;
}

export function settleTranscriptCompositions() {
  for (const settle of activeCompositions) settle();
}
