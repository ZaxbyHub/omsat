#!/usr/bin/env node
/**
 * inject-worker-hash.js
 *
 * Computes the LF-normalised SHA-256 hash of python/inference_worker.py and
 * writes it into src/main/index.ts so the integrity check never mismatches
 * after a worker edit.
 *
 * Run automatically as part of the build pipeline (see package.json).
 */

const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..');
const WORKER_PATH = join(ROOT, 'python', 'inference_worker.py');
const INDEX_PATH  = join(ROOT, 'src', 'main', 'index.ts');

// Compute hash (LF-normalised, same algorithm as runtime verification)
const raw = readFileSync(WORKER_PATH);
const normalised = raw.toString('utf8').replace(/\r\n/g, '\n');
const hash = createHash('sha256').update(normalised).digest('hex');

// Patch src/main/index.ts
const src = readFileSync(INDEX_PATH, 'utf8');
const updated = src.replace(
  /const EXPECTED_PYTHON_WORKER_HASH\s*=\s*"[0-9a-f]*";/,
  `const EXPECTED_PYTHON_WORKER_HASH = "${hash}";`
);

if (updated === src) {
  const match = src.match(/const EXPECTED_PYTHON_WORKER_HASH\s*=\s*"([0-9a-f]*)";/);
  if (!match) {
    console.error('[inject-worker-hash] ERROR: Could not find EXPECTED_PYTHON_WORKER_HASH constant in src/main/index.ts. Check that the constant exists.');
    process.exit(1);
  }

  const current = match[1];
  if (current === hash) {
    console.log(`[inject-worker-hash] Hash unchanged: ${hash}`);
  } else {
    console.error(`[inject-worker-hash] ERROR: Hash mismatch detected. Current: ${current}, Expected: ${hash}. Manual intervention required.`);
    process.exit(1);
  }
} else {
  writeFileSync(INDEX_PATH, updated, 'utf8');
  console.log(`[inject-worker-hash] Updated EXPECTED_PYTHON_WORKER_HASH -> ${hash}`);
}
