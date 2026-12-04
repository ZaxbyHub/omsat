/**
 * Whether a request URL may leave the visual smoke's route guard: data: / blob: carry no
 * host; anything else must parse to exactly the local origin `base` (a startsWith match
 * would let http://127.0.0.1:43190/ or http://127.0.0.1:4319@evil.example/ through).
 */
export function isLocalUrl(url: string, base: string): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:')) return true;
  try {
    return new URL(url).origin === base;
  } catch {
    return false;
  }
}
