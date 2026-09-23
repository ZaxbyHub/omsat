/**
 * Pure audio-level helpers shared by the recorder hook and the visualizer.
 *
 * Frozen contract (acceptance check C6, issue #17):
 *  - quantizeLevel maps the raw 0-255 analyser byte level into 8 floor bands
 *    of 32, so steady-state input commits identical state and React skips the
 *    re-render (E-AUDIO-003).
 *  - levelAmplitude is the /255-bounded normalized amplitude in [0, 1]
 *    (D-VIZ-002: the old /100 scaling overshot the half-height bound by 2.55x
 *    at max level).
 */
export function quantizeLevel(level: number): number {
  if (!Number.isFinite(level)) return 0;
  const clamped = Math.min(255, Math.max(0, level));
  return Math.min(255, Math.floor(clamped / 32) * 32);
}

export function levelAmplitude(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.min(1, Math.max(0, level / 255));
}
