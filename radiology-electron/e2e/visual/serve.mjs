// Static file server for the visual smoke (issue #64): serves the production renderer
// build (out/renderer) on 127.0.0.1 only. No proxying, no network beyond loopback.
// Usage: node e2e/visual/serve.mjs   (port from OMSAT_SMOKE_PORT, default 4319)
import { createServer } from 'node:http';
import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
};

/** The request handler's server for `root` (not yet listening); exported for the unit test. */
export function createStaticServer(ROOT) {
  const realRoot = realpathSync(ROOT);
  const realRootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep; // a drive root already ends in sep
  return createServer((req, res) => {
    let path;
    try {
      path = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
    } catch {
      res.writeHead(400).end(); // malformed percent-encoding
      return;
    }
    if (path.includes('\0')) {
      res.writeHead(400).end();
      return;
    }
    const file = resolve(ROOT, '.' + (path === '/' ? '/index.html' : path));
    // Never serve outside the build directory.
    if (file !== ROOT && !file.startsWith(ROOT + sep)) {
      res.writeHead(403).end();
      return;
    }
    if (!existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    // A symlink/junction inside the root must not lead outside it.
    try {
      const realFile = realpathSync(file);
      if (realFile !== realRoot && !realFile.startsWith(realRootPrefix)) {
        res.writeHead(403).end();
        return;
      }
    } catch (e) {
      res.writeHead(e && e.code === 'ENOENT' ? 404 : 500).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    createReadStream(file).pipe(res);
  });
}

// Only when run as a script (the unit test imports createStaticServer and never gets here).
const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && import.meta.url.startsWith('file:') && sameFile(resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  const DEFAULT_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../out/renderer');
  const PORT = Number(process.env.OMSAT_SMOKE_PORT || 4319);
  if (!existsSync(join(DEFAULT_ROOT, 'index.html'))) {
    console.error(`serve: ${DEFAULT_ROOT}/index.html is missing - run "npm run build" first`);
    process.exit(1);
  }
  createStaticServer(DEFAULT_ROOT).listen(PORT, '127.0.0.1', () => {
    console.log(`serve: out/renderer on http://127.0.0.1:${PORT}`);
  });
}
