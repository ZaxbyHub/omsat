/* VENDORED-FROM trainingapp@ce6b7c6 (patched: see PATCHES.md) */
/**
 * Horizontal collision handling for Tooltip. The tooltip is centred under its
 * trigger with CSS; this returns the px shift (applied as --ui-tooltip-shift)
 * that pulls it back inside the viewport, so showing it never creates
 * horizontal overflow (design-language.md section 3.5 no-horizontal-scroll).
 * `rect` must be measured with no shift applied.
 */
export function computeTooltipShift(
  rect: { left: number; right: number },
  viewportWidth: number,
  margin = 8
): number {
  const width = rect.right - rect.left;
  if (width > viewportWidth - 2 * margin) return margin - rect.left; // cannot fit: pin to the left edge
  if (rect.left < margin) return margin - rect.left;
  if (rect.right > viewportWidth - margin) return viewportWidth - margin - rect.right;
  return 0;
}

/**
 * Collision handling for the 'end' placement (beside the trigger, inline-end side): flip
 * to the start side when the tooltip does not fit at the end. `tip` is the tooltip's
 * rect on the side it currently renders (`side`), `trigger` the trigger's rect; the gap
 * between them is measured, so the CSS spacing is not repeated here. Keeps 'end' when it
 * fits, and when neither side fits, picks the side that overflows less (ties stay at end).
 */
export function computeTooltipSide(
  tip: { left: number; right: number },
  trigger: { left: number; right: number },
  side: 'end' | 'start',
  viewportWidth: number,
  margin = 8
): 'end' | 'start' {
  const width = tip.right - tip.left;
  const gap = side === 'end' ? tip.left - trigger.right : trigger.left - tip.right;
  const endRight = trigger.right + gap + width;
  const startLeft = trigger.left - gap - width;
  const endOverflow = Math.max(0, endRight - (viewportWidth - margin));
  if (endOverflow === 0) return 'end';
  const startOverflow = Math.max(0, margin - startLeft);
  return startOverflow < endOverflow ? 'start' : 'end';
}
