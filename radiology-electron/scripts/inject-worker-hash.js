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
 *
 * Require-safe: the executable body only runs when invoked directly; tests
 * may require() this file and use PIN_PATTERN / validateCapturedPin.
 */

const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..');
const WORKER_PATH = join(ROOT, 'python', 'inference_worker.py');
const INDEX_PATH  = join(ROOT, 'src', 'main', 'index.ts');

// The capture is bounded to exactly 64 hex chars: an empty or truncated pin
// must never match (and therefore never silently restamp) - a malformed pin
// is a hard error, not a rewrite trigger.
const PIN_PATTERN = /const EXPECTED_PYTHON_WORKER_HASH\s*=\s*"([0-9a-f]{64})";/;

/**
 * Strict pin validator: true only for exactly-64 lowercase-hex captures.
 * Exported so the gate is testable without executing the writer.
 */
function validateCapturedPin(pin) {
  return typeof pin === 'string' && /^[0-9a-f]{64}$/.test(pin);
}

function workerHash() {
  // Compute hash (LF-normalised, same algorithm as runtime verification)
  let raw;
  try {
    raw = readFileSync(WORKER_PATH);
  } catch (err) {
    console.error(`[inject-worker-hash] ERROR: cannot read worker file ${WORKER_PATH}: ${err.message}`);
    process.exit(1);
  }
  const normalised = raw.toString('utf8').replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalised).digest('hex');
}

function main() {
  const checkOnly = process.argv.slice(2).some((a) => a === '--check' || a === '--verify');
  const hash = workerHash();

  // Patch src/main/index.ts
  const src = readFileSync(INDEX_PATH, 'utf8');
  const match = src.match(PIN_PATTERN);

  if (!match) {
    // Distinguish "constant missing" from "constant present but malformed":
    // an empty or short pin is a corrupt state that must fail loudly instead
    // of being silently treated as a normal restamp trigger.
    const loosePattern = /const EXPECTED_PYTHON_WORKER_HASH\s*=\s*"([0-9a-f]*)";/;
    if (loosePattern.test(src)) {
      const idx = src.search(loosePattern);
      const line = idx === -1 ? 1 : src.slice(0, idx).split('\n').length;
      console.error(`[inject-worker-hash] ERROR: EXPECTED_PYTHON_WORKER_HASH at src/main/index.ts:${line} is not a 64-hex pin (empty or truncated). Fix the pin to the real worker hash; refusing to rewrite.`);
      process.exit(1);
    }
    console.error('[inject-worker-hash] ERROR: Could not find EXPECTED_PYTHON_WORKER_HASH constant in src/main/index.ts. Check that the constant exists.');
    process.exit(1);
  }

  const current = match[1];
  if (!validateCapturedPin(current)) {
    console.error(`[inject-worker-hash] ERROR: captured pin has invalid length (expected 64 hex chars, got ${current.length}).`);
    process.exit(1);
  }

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
}

if (require.main === module) {
  main();
}

module.exports = { PIN_PATTERN, validateCapturedPin };
