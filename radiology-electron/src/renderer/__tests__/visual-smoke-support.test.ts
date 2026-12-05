/**
 * Unit tests for the visual smoke's support code (issue #64, review R2-2 / R2-3):
 * the static server (e2e/visual/serve.mjs) against a temp ROOT on an ephemeral loopback
 * port, and the route guard's origin check (e2e/visual/origin.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocalUrl } from '../../../e2e/visual/origin';

const here = dirname(fileURLToPath(import.meta.url));
const SERVE = resolve(here, '../../../e2e/visual/serve.mjs');

/** GET a raw request target (no client-side URL normalisation); resolves the status code. */
function status(port: number, target: string): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const req = request({ host: '127.0.0.1', port, path: target, method: 'GET' }, (res) => {
      res.resume();
      resolveStatus(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

/** Try a file symlink, then (Windows without privilege) a directory junction; null if neither works. */
function makeEscapeLink(dir: string, root: string): string | null {
  try {
    symlinkSync(join(dir, 'secret.txt'), join(root, 'link.txt'), 'file');
    return '/link.txt';
  } catch {
    /* EPERM on Windows without symlink privilege: fall through to a junction */
  }
  try {
    mkdirSync(join(dir, 'outdir'));
    writeFileSync(join(dir, 'outdir', 'secret.txt'), 'outside the root');
    symlinkSync(join(dir, 'outdir'), join(root, 'linkdir'), 'junction');
    return '/linkdir/secret.txt';
  } catch {
    return null;
  }
}

describe('e2e/visual/serve.mjs', () => {
  let dir: string;
  let server: Server;
  let port: number;
  let escapeTarget: string | null = null;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'omsat-serve-')));
    const root = join(dir, 'root');
    mkdirSync(root);
    writeFileSync(join(root, 'index.html'), '<!doctype html>ok');
    writeFileSync(join(dir, 'secret.txt'), 'outside the root');
    escapeTarget = makeEscapeLink(dir, root);
    const mod = (await import(/* @vite-ignore */ `file:///${SERVE.split('\\').join('/')}`)) as {
      createStaticServer: (root: string) => Server;
    };
    server = mod.createStaticServer(root);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves a file under the root, and / as index.html', async () => {
    expect(await status(port, '/index.html')).toBe(200);
    expect(await status(port, '/')).toBe(200);
  });

  it('answers a malformed percent-encoding with 400 instead of crashing', async () => {
    expect(await status(port, '/%')).toBe(400);
    expect(await status(port, '/%E0%A4%A')).toBe(400);
    expect(await status(port, '/index.html')).toBe(200); // still alive
  });

  it('rejects a NUL in the path with 400', async () => {
    expect(await status(port, '/a%00b')).toBe(400);
    expect(await status(port, '/index.html%00.png')).toBe(400);
  });

  it('refuses traversal out of the root', async () => {
    for (const target of ['/..%2fsecret.txt', '/%2e%2e%2fsecret.txt', '/..%5csecret.txt', '/%2e%2e/%2e%2e/secret.txt']) {
      expect([403, 404], target).toContain(await status(port, target));
    }
    expect(await status(port, '/..%2fsecret.txt')).toBe(403);
  });

  it('403s a symlink/junction inside the root that points outside it', (ctx) => {
    if (escapeTarget === null) ctx.skip(); // neither symlink nor junction could be created here
    return status(port, escapeTarget as string).then((code) => expect(code).toBe(403));
  });

  it('404s a missing file', async () => {
    expect(await status(port, '/nope.js')).toBe(404);
  });
});

describe('e2e/visual/origin.ts isLocalUrl (route guard)', () => {
  const base = 'http://127.0.0.1:4319';

  it('accepts the same origin, data: and blob:', () => {
    expect(isLocalUrl('http://127.0.0.1:4319/index.html', base)).toBe(true);
    expect(isLocalUrl('http://127.0.0.1:4319', base)).toBe(true);
    expect(isLocalUrl('data:text/plain;base64,AAAA', base)).toBe(true);
    expect(isLocalUrl('blob:http://127.0.0.1:4319/uuid', base)).toBe(true);
  });

  it('rejects a blob: URL whose embedded origin is not base', () => {
    expect(isLocalUrl('blob:https://evil.example/uuid', base)).toBe(false);
    expect(isLocalUrl('blob:null/uuid', base)).toBe(false);
    expect(isLocalUrl('blob:', base)).toBe(false);
  });

  it('rejects look-alike origins that a startsWith check would let through', () => {
    expect(isLocalUrl('http://127.0.0.1:43190/x', base)).toBe(false);
    expect(isLocalUrl('http://127.0.0.1:4319@evil.example/', base)).toBe(false);
    expect(isLocalUrl('http://127.0.0.1:4319.evil.example/', base)).toBe(false);
    expect(isLocalUrl('https://127.0.0.1:4319/', base)).toBe(false);
    expect(isLocalUrl('http://evil.example/', base)).toBe(false);
  });

  it('rejects unparseable input', () => {
    expect(isLocalUrl('not a url', base)).toBe(false);
    expect(isLocalUrl('', base)).toBe(false);
    expect(isLocalUrl('//127.0.0.1:4319/x', base)).toBe(false);
  });
});
