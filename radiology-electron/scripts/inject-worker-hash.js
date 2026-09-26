#!/usr/bin/env node
/**
 * inject-worker-hash.js
 *
 * Computes the LF-normalised SHA-256 hash of python/inference_worker.py and
 * writes it into src/main/index.ts so the integrity check never mismatches
 * after a worker edit.
 *
 * Modes:
 *   node scripts/inject-worker-hash.js            writer (build-time): restamps the pin
 *   node scripts/inject-worker-hash.js --check    check-only: never writes; exit 0 when the
 *                                                 committed pin matches the worker file,
 *                                                 exit 1 on mismatch (stale pin or tamper)
 *   node scripts/inject-worker-hash.js --verify   alias of --check
 *
 * Run automatically as part of the build pipeline (see package.json).
 * `npm run dev` needs no hook: the committed pin is the source of truth, and
 * `--check` verifies it without touching the tree.
 */

const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..');
const WORKER_PATH = join(ROOT, 'python', 'inference_worker.py');
const INDEX_PATH  = join(ROOT, 'src', 'main', 'index.ts');

const PIN_PATTERN = /const EXPECTED_PYTHON_WORKER_HASH\s*=\s*"([0-9a-f]*)";/;
const checkOnly = process.argv.slice(2).some((a) => a === '--check' || a === '--verify');

// Compute hash (LF-normalised, same algorithm as runtime verification)
let raw;
try {
  raw = readFileSync(WORKER_PATH);
} catch (err) {
  console.error(`[inject-worker-hash] ERROR: cannot read worker file ${WORKER_PATH}: ${err.message}`);
  process.exit(1);
}
const normalised = raw.toString('utf8').replace(/\r\n/g, '\n');
const hash = createHash('sha256').update(normalised).digest('hex');

// Patch src/main/index.ts
const src = readFileSync(INDEX_PATH, 'utf8');
const match = src.match(PIN_PATTERN);

if (!match) {
  console.error('[inject-worker-hash] ERROR: Could not find EXPECTED_PYTHON_WORKER_HASH constant in src/main/index.ts. Check that the constant exists.');
  process.exit(1);
}

const current = match[1];

if (checkOnly) {
  // Never write in check mode - the tree must stay byte-identical.
  if (current === hash) {
    console.log(`[inject-worker-hash] Hash unchanged: ${hash}`);
    process.exit(0);
  }
  console.error(`[inject-worker-hash] CHECK FAILED: pin mismatch. Committed pin: ${current}, actual worker hash: ${hash}. Re-run without --check to restamp, or restore the worker file.`);
  process.exit(1);
}

if (current === hash) {
  console.log(`[inject-worker-hash] Hash unchanged: ${hash}`);
  process.exit(0);
}

const updated = src.replace(PIN_PATTERN, `const EXPECTED_PYTHON_WORKER_HASH = "${hash}";`);
writeFileSync(INDEX_PATH, updated, 'utf8');
console.log(`[inject-worker-hash] Updated EXPECTED_PYTHON_WORKER_HASH -> ${hash}`);
