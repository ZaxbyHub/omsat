/* VENDORED-FROM trainingapp@ce6b7c6 (patched: see PATCHES.md) */
/** Space-joined IDREF list; caller-provided ids are kept, not overridden. */
export function mergeIds(...ids: Array<string | undefined>): string | undefined {
  const merged = ids.filter(Boolean).join(' ');
  return merged || undefined;
}

/** Join truthy class names. */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

/**
 * True when a ReactNode renders something: unlike a truthiness test this keeps the
 * number 0 (a count) and drops only null / undefined / booleans / the empty string.
 */
export function present(node: unknown): boolean {
  return node !== null && node !== undefined && typeof node !== 'boolean' && node !== '';
}
