// Static file server for the visual smoke (issue #64): serves the production renderer
// build (out/renderer) on 127.0.0.1 only. No proxying, no network beyond loopback.
// Usage: node e2e/visual/serve.mjs   (port from OMSAT_SMOKE_PORT, default 4319)
import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../out/renderer');
const PORT = Number(process.env.OMSAT_SMOKE_PORT || 4319);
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

if (!existsSync(join(ROOT, 'index.html'))) {
  console.error(`serve: ${ROOT}/index.html is missing - run "npm run build" first`);
  process.exit(1);
}

createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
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
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => {
  console.log(`serve: out/renderer on http://127.0.0.1:${PORT}`);
});
