/**
 * Whether a request URL may leave the visual smoke's route guard: data: carries no host and
 * is always allowed; blob: embeds the origin that created it (blob:<origin>/<uuid>), so it is
 * allowed only when that embedded origin equals `base`; anything else must parse to exactly
 * the local origin `base` (a startsWith match would let http://127.0.0.1:43190/ or
 * http://127.0.0.1:4319@evil.example/ through).
 */
export function isLocalUrl(url: string, base: string): boolean {
  if (url.startsWith('data:')) return true;
  try {
    if (url.startsWith('blob:')) return new URL(url.slice(5)).origin === base;
    return new URL(url).origin === base;
  } catch {
    return false;
  }
}
