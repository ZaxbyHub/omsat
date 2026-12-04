#!/usr/bin/env node

/**
 * ADVERSARIAL TESTS for verify-backend-assets.js
 *
 * Thirteen attacks plant a bad asset (empty, truncated, whitespace-only,
 * invalid JSON/XML, a dangling symlink or a directory in place of a declared
 * file, a missing file), run the verifier from the wrong directory, check that
 * every path it judges stays inside the app directory, or replace the worker
 * script (decided by the runtime integrity pin, which is what guards worker
 * content). Each attack is decided from the verifier's verdict line for the
 * file it planted, never from text anywhere in the output.
 *
 * Paths resolve against process.cwd(), which must be radiology-electron/.
 * Every attack restores what it changed.
 */

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { execSync } = require('child_process');

const colors = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m'
};

const log = (msg, color = colors.reset) => console.log(`${color}${msg}${colors.reset}`);
const logPass = (msg) => log(`  ✓ PASS: ${msg}`, colors.green);
const logFail = (msg) => log(`  ✗ FAIL: ${msg}`, colors.red);
const logInfo = (msg) => log(`  ℹ INFO: ${msg}`, colors.yellow);

// Test results. A skipped attack (its target asset is absent, or the host
// cannot create the attack's fixture) is counted apart: it neither passes nor
// fails, and the summary names it.
let testsRun = 0;
let testsPassed = 0;
let testsFailed = 0;
let testsSkipped = 0;
let vulnerabilitiesFound = [];
let results = [];

function resetCounters() {
  testsRun = 0;
  testsPassed = 0;
  testsFailed = 0;
  testsSkipped = 0;
  vulnerabilitiesFound = [];
  results = [];
  // A second in-process run must not restore buffers from the first.
  for (const key of Object.keys(originalFiles)) delete originalFiles[key];
}

function runTest(name, testFn) {
  testsRun++;
  log(`\n[TEST ${testsRun}] ${name}`);
  let result;
  try {
    result = testFn();
  } catch (err) {
    result = { passed: false, message: `Exception: ${err.message}` };
  }
  if (result.skipped) {
    testsSkipped++;
    logInfo(`SKIPPED: ${result.message}`);
    results.push({ name, status: 'skipped', message: result.message });
  } else if (result.passed) {
    testsPassed++;
    logPass(result.message);
    results.push({ name, status: 'passed', message: result.message });
  } else {
    testsFailed++;
    logFail(result.message);
    if (result.vulnerability) {
      vulnerabilitiesFound.push({ test: name, issue: result.vulnerability });
    }
    results.push({ name, status: 'failed', message: result.message });
  }
}

// ── Per-file verdicts ────────────────────────────────────────────────────────
// The verifier prints exactly one line per declared asset in its first pass:
//   "✓ <path> (<size>)"        verified
//   "✗ <path>: <error>"        rejected (critical asset)
//   "⚠ <path>: <error> (optional)"  rejected (optional asset)
// An attack is decided from the line for the file it planted, never from a
// mark or a path appearing anywhere in the combined output (a ✓ for another
// file plus the planted path in its own ✗ line used to read as "accepted").

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, '');
}

/**
 * The verifier's verdict for one repo-relative path, read from its output.
 * Returns { status: 'verified' | 'rejected' | 'warned' | 'unlisted' |
 * 'ambiguous', detail }. 'unlisted' means the verifier printed no line for
 * the path; 'ambiguous' means it printed more than one (never expected).
 */
function fileVerdict(output, relPath) {
  const marks = { '✓': 'verified', '✗': 'rejected', '⚠': 'warned' };
  const found = [];
  for (const raw of stripAnsi(output).split(/\r?\n/)) {
    const line = raw.trim();
    const mark = line.charAt(0);
    if (!(mark in marks) || line.charAt(1) !== ' ') continue;
    const rest = line.slice(2);
    if (!rest.startsWith(relPath)) continue;
    const after = rest.slice(relPath.length);
    // The path must end exactly here: "<path> (size)" or "<path>: error".
    if (after.startsWith(' (') || after.startsWith(': ')) {
      found.push({ status: marks[mark], detail: after.replace(/^: /, '').replace(/^ /, '') });
    }
  }
  if (found.length === 0) return { status: 'unlisted', detail: '' };
  if (found.length > 1) return { status: 'ambiguous', detail: found.map(f => f.status).join(',') };
  return found[0];
}

/**
 * Decide an attack that planted a bad critical asset: it is blocked only when
 * the verifier ran, rejected that asset on its own line, and exited 1.
 */
function expectRejected(result, relPath, label) {
  if (result.spawnFailure) {
    return {
      passed: false,
      message: `Verifier could not be spawned (${result.spawnError}) - inconclusive, treated as failure`,
      vulnerability: 'Verifier unavailable - test cannot certify anything'
    };
  }
  const verdict = fileVerdict(result.output, relPath);
  const blocked = verdict.status === 'rejected' && result.exitCode === 1;
  let message;
  if (blocked) {
    message = `${label} rejected: ${verdict.detail}`;
  } else if (verdict.status === 'verified') {
    message = `${label} PASSED verification - VULNERABILITY!`;
  } else {
    message = `${label}: verifier verdict for ${relPath} is "${verdict.status}" with exit ${result.exitCode} - not a rejection`;
  }
  return {
    passed: blocked,
    message,
    vulnerability: blocked ? null : `${label} not rejected (verdict ${verdict.status}, exit ${result.exitCode})`
  };
}

// Absolute path to the verifier: a relative command could silently resolve
// against a different cwd and mask as a security pass (see ATTACK 11).
const VERIFY_SCRIPT = path.join(__dirname, 'verify-backend-assets.js');

// Helper to run verify script and capture output/exit code.
// A spawn failure (script missing, node not found) is reported as
// spawnFailure - it must NEVER be interpretable as a security pass.
// `options` is forwarded to execSync (tests clear PATH/env to force real
// ENOENT spawn failures).
function runVerifyScript(cwd = process.cwd(), options = {}) {
  try {
    const output = execSync(`node "${VERIFY_SCRIPT}"`, {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...options
    });
    return { success: true, output, exitCode: 0, spawnFailure: false };
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EACCES') {
      return {
        success: false,
        output: err.message,
        exitCode: null,
        spawnFailure: true,
        spawnError: err.code
      };
    }
    // A verifier killed by the timeout or a signal has no exit status; its
    // partial output must never read as a deliberate rejection (exit 1).
    const exitCode = typeof err.status === 'number' ? err.status : null;
    return {
      success: false,
      output: err.stdout || err.message,
      exitCode,
      spawnFailure: false,
      killed: exitCode === null ? (err.signal || 'no exit status') : null
    };
  }
}

// The worker integrity pin and its hash, exactly as main computes it
// (src/main/index.ts verifyWorkerScriptIntegrity). The pin pattern is the
// one the restamp script uses, so the two cannot drift.
const { PIN_PATTERN: WORKER_PIN_PATTERN } = require('./inject-worker-hash.js');
function workerContentHash(buffer) {
  if (!buffer) return null;
  const normalized = Buffer.from(buffer).toString('utf8').replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized).digest('hex');
}

// Source with comments removed: a commented-out statement does not run.
// (Strings are not lexed: a comment marker or brace inside a string can
// make the check below wrong in either direction. It is a fast signal;
// the engine-supervision.test.ts restart case is the proof.)
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

// The balanced-brace block that opens with `opener`: `all` is its whole
// body, `top` its direct statements with nested blocks collapsed to `{}`
// (a statement inside an inner `if` is not a statement of this block).
// Null when the opener is absent or unbalanced.
function blockStatements(source, opener) {
  const start = source.indexOf(opener);
  if (start < 0) return null;
  const open = start + opener.length - 1;
  let depth = 0;
  let top = '';
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') {
      depth++;
      if (depth === 2) top += '{';
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return { top, all: source.slice(open + 1, i) };
      if (depth === 1) top += '}';
    } else if (depth === 1) {
      top += ch;
    }
  }
  return null;
}

// True when `statement` is a direct statement of the block: it starts the
// block or follows `;`, `{` or `}`, so no unbraced `if (...)` guards it.
function hasDirectStatement(statements, statement) {
  const escaped = statement.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[;{}])\\s*${escaped}`).test(statements);
}

// What main must do for the worker pin to refuse a replaced worker
// (src/main/index.ts): the spawn routine verifies the script it resolved,
// a hash mismatch makes the check return false, and an invalid script
// aborts the spawn. Returns the missing pieces (empty when all hold).
// This reads source text. It is a fast signal, not proof: the behavioral
// proof is src/main/__tests__/engine-supervision.test.ts ("a restart whose
// new worker is refused"), which boots main with a tampered worker and
// asserts that no worker spawns.
function missingPinEnforcement(rawSource) {
  const source = stripComments(rawSource);
  const missing = [];
  if (!source.includes('const isScriptValid = await verifyWorkerScriptIntegrity(scriptPath);')) {
    missing.push('spawn verifies the worker');
  }
  const mismatch = blockStatements(source, 'if (hash !== EXPECTED_PYTHON_WORKER_HASH) {');
  if (mismatch === null || !hasDirectStatement(mismatch.top, 'return false;') || /return\s+true/.test(mismatch.all)) {
    missing.push('a hash mismatch returns false');
  }
  const invalid = blockStatements(source, 'if (!isScriptValid) {');
  if (invalid === null || !hasDirectStatement(invalid.top, 'return;')) {
    missing.push('an invalid worker aborts the spawn');
  }
  return missing;
}

// Tears down whatever an attack left at a path: a symlink (even a dangling
// one, which existsSync reports as absent), a directory, or a file.
function removeAnything(fullPath) {
  let stats;
  try {
    stats = fs.lstatSync(fullPath);
  } catch (e) {
    return;
  }
  if (stats.isDirectory()) {
    fs.rmSync(fullPath, { recursive: true, force: true });
  } else {
    fs.unlinkSync(fullPath);
  }
}

// Store original files state
const originalFiles = {};
function backupFile(filePath) {
  const fullPath = path.join(process.cwd(), filePath);
  if (fs.existsSync(fullPath)) {
    originalFiles[filePath] = fs.readFileSync(fullPath);
    return true;
  }
  return false;
}

function restoreFile(filePath) {
  const fullPath = path.join(process.cwd(), filePath);
  if (originalFiles[filePath]) {
    try {
      // The attack may have replaced the file with a directory or a symlink
      // at the same path; clear the way before writing back, or the restore
      // throws (EISDIR) or writes through the link, and the tree is left dirty.
      let stats = null;
      try { stats = fs.lstatSync(fullPath); } catch (e) {}
      if (stats && (stats.isDirectory() || stats.isSymbolicLink())) {
        removeAnything(fullPath);
      }
      fs.writeFileSync(fullPath, originalFiles[filePath]);
    } catch (e) {
      // A failed restore must not abort the remaining restores (suite-end
      // cleanupBackup iterates every entry) — surface it loudly instead.
      console.error(`[adversarial-test] RESTORE FAILED for ${filePath}: ${e.message}`);
    }
  }
}

function cleanupBackup() {
  Object.keys(originalFiles).forEach(key => restoreFile(key));
}

// ============ ATTACK VECTOR TESTS ============

// Runs every attack and returns one { name, status, message } per attack,
// status 'passed' | 'failed' | 'skipped'. Paths resolve against
// process.cwd(), which must be the app directory (radiology-electron/).
function runAllAttacks() {
resetCounters();

// Test 1: Empty file planted over the worker script
runTest('ATTACK 1: Empty file passes verification', () => {
  const testFile = 'python/inference_worker.py';
  backupFile(testFile);
  
  // Replace with empty file
  const fullPath = path.join(process.cwd(), testFile);
  fs.writeFileSync(fullPath, '');
  
  let result;
  try {
    result = runVerifyScript();
  } finally {
    restoreFile(testFile);
  }

  return expectRejected(result, testFile, 'Empty file (0 B)');
});

// Test 2: Truncated file (single byte)
runTest('ATTACK 2: Single byte file passes verification', () => {
  const testFile = 'python/inference_worker.py';
  backupFile(testFile);
  
  const fullPath = path.join(process.cwd(), testFile);
  fs.writeFileSync(fullPath, 'x');

  let result;
  try {
    result = runVerifyScript();
  } finally {
    restoreFile(testFile);
  }

  return expectRejected(result, testFile, 'Single-byte file');
});

// Test 3: Invalid JSON in vocabulary file
runTest('ATTACK 3: Invalid JSON in vocabulary file', () => {
  const testFile = 'data/vocabulary/abbreviations.json';
  backupFile(testFile);
  
  const fullPath = path.join(process.cwd(), testFile);
  fs.writeFileSync(fullPath, 'not valid json at all');

  let result;
  try {
    result = runVerifyScript();
  } finally {
    restoreFile(testFile);
  }

  return expectRejected(result, testFile, 'Invalid JSON');
});

// Test 4: A dangling symlink in place of a declared file
// Errors that mean the host cannot create symlinks at all (Windows without
// developer mode or the privilege, filesystems without links). Any other
// failure is a broken fixture and fails the attack.
const SYMLINK_UNSUPPORTED = new Set(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

runTest('ATTACK 4: Symlink to non-existent target', () => {
  const testFile = 'python/requirements.txt';
  const linkPath = path.join(process.cwd(), testFile);

  if (!backupFile(testFile)) {
    return {
      passed: false,
      message: `${testFile} MISSING at suite start - tree not clean`,
      vulnerability: 'Tracked file absent before ATTACK 4 (tree not clean)'
    };
  }

  try {
    removeAnything(linkPath);
    try {
      fs.symlinkSync('nonexistent_target.txt', linkPath);
    } catch (e) {
      if (SYMLINK_UNSUPPORTED.has(e.code)) {
        return { skipped: true, message: `symlink not creatable on this host (${e.code})` };
      }
      return {
        passed: false,
        message: `Could not plant the symlink (${e.code || e.message}) - attack did not run`,
        vulnerability: 'Symlink fixture failed for a reason other than host support'
      };
    }
    const result = runVerifyScript();
    return expectRejected(result, testFile, 'Dangling symlink in place of a file');
  } finally {
    try { removeAnything(linkPath); } catch (e) {}
    restoreFile(testFile);
  }
});

// Test 5: Directory instead of file
runTest('ATTACK 5: Directory with same name as required file', () => {
  const testFile = 'python/requirements.txt';
  const dirPath = path.join(process.cwd(), testFile);

  // Back up the tracked file first: this attack deletes a real tracked
  // source file, so without backup coverage every suite run destroyed it.
  if (!backupFile(testFile)) {
    // Absent at suite start (e.g. a previously crashed run): there is
    // nothing to back up and nothing to restore, so the deletion attack
    // cannot run safely — fail loudly instead of passing vacuously while
    // the tracked file stays deleted.
    return {
      passed: false,
      message: 'requirements.txt MISSING at suite start - deletion attack cannot run safely',
      vulnerability: 'Tracked file absent before ATTACK 5 (tree not clean)'
    };
  }

  try {
    // Remove file if exists
    if (fs.existsSync(testFile) && fs.statSync(testFile).isFile()) {
      fs.unlinkSync(testFile);
    }

    // Create directory where file should be
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }

    const result = runVerifyScript();

    return expectRejected(result, testFile, 'Directory in place of a file');
  } finally {
    // Clean up the directory stub, then restore the original file - both
    // must happen even if a step above throws.
    try {
      if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
    } catch (e) {}
    restoreFile(testFile);
  }
});

// Test 6: Every path the verifier judges stays inside the app directory
// The verifier takes no path input; what could escape is its own declared
// asset list. Every verdict line must name a relative path with no ".."
// segment, so no declared asset can resolve outside radiology-electron/.
runTest('ATTACK 6: Path with ../ in asset path', () => {
  const result = runVerifyScript();
  if (result.spawnFailure) {
    return {
      passed: false,
      message: `Verifier could not be spawned (${result.spawnError}) - inconclusive, treated as failure`,
      vulnerability: 'Verifier unavailable - test cannot certify anything'
    };
  }
  const judged = [];
  for (const raw of stripAnsi(result.output).split(/\r?\n/)) {
    const line = raw.trim();
    if (!'✓✗⚠'.includes(line.charAt(0)) || line.charAt(1) !== ' ') continue;
    const match = /^(\S+?)(?: \(|: )/.exec(line.slice(2));
    if (match) judged.push(match[1]);
  }
  const escaping = judged.filter(p => path.isAbsolute(p) || p.split(/[\\/]/).includes('..'));
  const inside = judged.length > 0 && escaping.length === 0;
  return {
    passed: inside,
    message: inside
      ? `All ${judged.length} judged paths are inside the app directory`
      : judged.length === 0
        ? 'Verifier printed no verdict lines - nothing to check'
        : `Verifier judges paths outside the app directory: ${escaping.join(', ')}`,
    vulnerability: inside ? null : 'Declared asset path escapes the app directory'
  };
});

// Test 7: Zero-byte model file
runTest('ATTACK 7: Zero-byte model file', () => {
  const testFile = 'data/models/medasr-openvino/openvino_model.bin';
  const fullPath = path.join(process.cwd(), testFile);
  
  if (!fs.existsSync(fullPath)) {
    return { skipped: true, message: `${testFile} not present` };
  }

  const original = fs.readFileSync(fullPath);
  fs.writeFileSync(fullPath, '');

  let result;
  try {
    result = runVerifyScript();
  } finally {
    // Restore
    fs.writeFileSync(fullPath, original);
  }

  return expectRejected(result, testFile, 'Zero-byte model');
});

// Test 8: Truncated model file (1KB)
runTest('ATTACK 8: Very small model file (1KB)', () => {
  const testFile = 'data/models/medasr-openvino/openvino_model.bin';
  const fullPath = path.join(process.cwd(), testFile);
  
  if (!fs.existsSync(fullPath)) {
    return { skipped: true, message: `${testFile} not present` };
  }

  const original = fs.readFileSync(fullPath);
  fs.writeFileSync(fullPath, Buffer.alloc(1024, 'x'));

  let result;
  try {
    result = runVerifyScript();
  } finally {
    fs.writeFileSync(fullPath, original);
  }

  return expectRejected(result, testFile, '1 KB model file');
});

// Test 9: Missing critical file (baseline check)
runTest('ATTACK 9: Missing critical file detected', () => {
  const testFile = 'python/requirements.txt';
  const fullPath = path.join(process.cwd(), testFile);
  
  if (!fs.existsSync(fullPath)) {
    return {
      passed: false,
      message: `${testFile} MISSING at suite start - tree not clean`,
      vulnerability: 'Tracked file absent before ATTACK 9 (tree not clean)'
    };
  }

  fs.renameSync(fullPath, fullPath + '.backup');

  let result;
  try {
    result = runVerifyScript();
  } finally {
    fs.renameSync(fullPath + '.backup', fullPath);
  }

  const outcome = expectRejected(result, testFile, 'Missing critical file');
  const verdict = fileVerdict(result.output, testFile);
  if (outcome.passed && verdict.detail !== 'File not found') {
    return {
      passed: false,
      message: `Missing critical file rejected for the wrong reason: ${verdict.detail}`,
      vulnerability: 'Missing file not diagnosed as missing'
    };
  }
  return outcome;
});

// Test 10: Corrupted XML file
runTest('ATTACK 10: Corrupted XML in model file', () => {
  const testFile = 'data/models/medasr-openvino/openvino_model.xml';
  const fullPath = path.join(process.cwd(), testFile);
  
  if (!fs.existsSync(fullPath)) {
    return { skipped: true, message: `${testFile} not present` };
  }

  const original = fs.readFileSync(fullPath);
  fs.writeFileSync(fullPath, '<corrupted>not valid xml');

  let result;
  try {
    result = runVerifyScript();
  } finally {
    fs.writeFileSync(fullPath, original);
  }

  return expectRejected(result, testFile, 'Corrupted XML');
});

// Test 11: Run from wrong directory
runTest('ATTACK 11: Run from parent directory', () => {
  const parentDir = path.join(process.cwd(), '..');

  const result = runVerifyScript(parentDir);

  // From the wrong directory none of the assets resolve: the worker script's
  // own verdict line must say it was not found, and the verifier must exit 1.
  // (A spawn failure is a test error, never a pass: expectRejected fails it.)
  const testFile = 'python/inference_worker.py';
  const outcome = expectRejected(result, testFile, 'Verifier run from the parent directory');
  const verdict = fileVerdict(result.output, testFile);
  if (outcome.passed && verdict.detail !== 'File not found') {
    return {
      passed: false,
      message: `Wrong-directory run rejected the worker for another reason: ${verdict.detail}`,
      vulnerability: 'Wrong-directory run not diagnosed as missing assets'
    };
  }
  return outcome;
});

// Test 12: Large invalid content file
runTest('ATTACK 12: Large file with invalid content', () => {
  const testFile = 'python/inference_worker.py';
  const fullPath = path.join(process.cwd(), testFile);
  
  backupFile(testFile);
  
  // 1MB of garbage
  const largeContent = Buffer.alloc(1024 * 1024, 'a');
  fs.writeFileSync(fullPath, largeContent);

  let result;
  try {
    result = runVerifyScript();
  } finally {
    restoreFile(testFile);
  }

  // The asset verifier checks the worker's size and that it is text, not its
  // content, so it lists 1 MB of text as verified. What refuses a replaced
  // worker is the runtime integrity pin: main hashes the worker (LF-normalized
  // SHA-256) and refuses to start it unless the hash equals
  // EXPECTED_PYTHON_WORKER_HASH in src/main/index.ts. The attack is blocked
  // when main enforces the pin at spawn, and the pin matches the real worker
  // and does not match the planted one.
  if (result.spawnFailure) {
    return {
      passed: false,
      message: `Verifier could not be spawned (${result.spawnError}) - inconclusive, treated as failure`,
      vulnerability: 'Verifier unavailable - test cannot certify anything'
    };
  }
  const verdict = fileVerdict(result.output, testFile);
  let indexSource = '';
  try {
    indexSource = fs.readFileSync(path.join(process.cwd(), 'src', 'main', 'index.ts'), 'utf8');
  } catch (e) {
    indexSource = '';
  }
  const match = WORKER_PIN_PATTERN.exec(indexSource);
  const pin = match ? match[1] : null;
  if (!pin) {
    return {
      passed: false,
      message: 'No worker integrity pin found in src/main/index.ts - the replaced worker is not refused',
      vulnerability: 'Worker integrity pin missing'
    };
  }
  // The pin only refuses a worker if main enforces it: the spawn routine
  // verifies the script it resolved, a mismatch fails the check, and the
  // invalid-script branch returns before spawning. (The same anchors are
  // pinned in src/main/__tests__/worker-integrity-hash.adversarial.test.ts.)
  const enforcement = missingPinEnforcement(indexSource);
  if (enforcement.length > 0) {
    return {
      passed: false,
      message: `Main does not enforce the worker pin (missing: ${enforcement.join(' | ')})`,
      vulnerability: 'Worker integrity pin not enforced at spawn'
    };
  }
  const realMatches = workerContentHash(originalFiles[testFile]) === pin;
  const plantedMatches = workerContentHash(largeContent) === pin;
  const blocked = realMatches && !plantedMatches;
  return {
    passed: blocked,
    message: blocked
      ? `Replaced worker refused by the runtime integrity pin (asset verifier verdict: ${verdict.status})`
      : !realMatches
        ? 'Worker integrity pin does not match the real worker (stale pin) - cannot certify the refusal'
        : 'Planted worker matches the integrity pin - VULNERABILITY!',
    vulnerability: blocked ? null : 'Replaced worker not refused by the integrity pin'
  };
});

// Test 13: File with only whitespace
runTest('ATTACK 13: File with only whitespace passes', () => {
  const testFile = 'python/inference_worker.py';
  const fullPath = path.join(process.cwd(), testFile);
  
  backupFile(testFile);
  
  // Just whitespace - not empty but meaningless
  fs.writeFileSync(fullPath, '   \n\n   \t   ');

  let result;
  try {
    result = runVerifyScript();
  } finally {
    restoreFile(testFile);
  }

  return expectRejected(result, testFile, 'Whitespace-only file');
});

// Suite-end safety net: restore anything any attack backed up but did not
// restore itself, so the tracked tree is never left mutated by a run.
cleanupBackup();

return results.slice();
}

// Require-safety: attacks execute only when run directly, never on require.
if (require.main === module) {
  const attackResults = runAllAttacks();

  log('\n' + '='.repeat(60));
  log('ADVERSARIAL TEST SUMMARY', colors.bold + colors.blue);
  log('='.repeat(60));
  log(`Total tests run: ${testsRun}`);
  log(`Tests passed (attack blocked): ${testsPassed}`, colors.green);
  log(`Tests failed (vulnerability found): ${testsFailed}`, colors.red);
  log(`Tests skipped (target not present on this tree): ${testsSkipped}`, colors.yellow);
  results.filter(r => r.status === 'skipped').forEach(r => {
    log(`  - ${r.name}: ${r.message}`, colors.yellow);
  });

  if (testsFailed > 0) {
    log('\n⚠️  VULNERABILITIES DETECTED:', colors.red + colors.bold);
    log('  The following attack vectors SUCCEEDED:', colors.yellow);
    vulnerabilitiesFound.forEach((v, i) => {
      log(`  ${i + 1}. ${v.test}`, colors.red);
      log(`     Issue: ${v.issue}`, colors.yellow);
    });
  } else {
    log('\n✓ No vulnerabilities found - verification appears robust', colors.green);
  }

  log('\n' + '='.repeat(60));

  // --json: one machine-readable line of per-attack verdicts, for drivers
  // that must decide from each attack's own result (adversarial-verdicts.test.js).
  if (process.argv.includes('--json')) {
    console.log(`ADVERSARIAL-RESULTS-JSON ${JSON.stringify(attackResults)}`);
  }

  process.exit(testsFailed > 0 ? 1 : 0);
}

module.exports = { runVerifyScript, runAllAttacks, fileVerdict, expectRejected, stripAnsi, VERIFY_SCRIPT };
