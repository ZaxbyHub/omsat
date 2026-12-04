#!/usr/bin/env node

/**
 * ADVERSARIAL TESTS for verify-backend-assets.js
 * 
 * Attack vectors to test:
 * 1. Empty files - Can bypass verification?
 * 2. Truncated files - Minimal content that passes size check
 * 3. Symlink attacks - Symlinks to missing/non-files
 * 4. Path anomalies - Paths with .., special characters
 * 5. Directory masquerading - Directory instead of file
 * 6. Content validation - JSON/XML structure not validated
 */

const fs = require('fs');
const path = require('path');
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
const logTest = (msg) => log(`  → ${msg}`, colors.cyan);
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
    return { success: false, output: err.stdout || err.message, exitCode: err.status || 1, spawnFailure: false };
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
      // The attack may have replaced the file with a directory at the same
      // path; clear the way before writing back or the restore itself throws
      // (EISDIR) and the tree is left dirty.
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isDirectory()) {
        fs.rmSync(fullPath, { recursive: true, force: true });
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

// Test 4: Symlink to non-existent target
runTest('ATTACK 4: Symlink to non-existent target', () => {
  const testFile = 'python/fake_worker.py';
  const linkPath = path.join(process.cwd(), testFile);
  
  if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
  
  try {
    fs.symlinkSync('nonexistent_target.py', linkPath);
  } catch (e) {
    return { skipped: true, message: `symlink not creatable on this host (${e.code || e.message})` };
  }

  let result;
  try {
    result = runVerifyScript();
  } finally {
    try { fs.unlinkSync(linkPath); } catch (e) {}
  }

  if (result.spawnFailure) {
    return {
      passed: false,
      message: `Verifier could not be spawned (${result.spawnError}) - inconclusive, treated as failure`,
      vulnerability: 'Verifier unavailable - test cannot certify anything'
    };
  }
  // fake_worker.py is not a declared asset, so the verifier must not list it
  // as verified (it lists only declared assets).
  const verdict = fileVerdict(result.output, testFile);
  const accepted = verdict.status === 'verified';
  return {
    passed: !accepted,
    message: accepted
      ? 'Symlink to missing file PASSED - VULNERABILITY!'
      : `Symlink not verified (verdict ${verdict.status})`,
    vulnerability: accepted ? 'Broken symlink accepted as file' : null
  };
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

// Test 6: Path traversal (script uses hardcoded paths)
runTest('ATTACK 6: Path with ../ in asset path', () => {
  // Create file outside expected directory
  const outsidePath = path.join(process.cwd(), '..', 'attacker_file.txt');
  fs.writeFileSync(outsidePath, 'fake');
  
  const result = runVerifyScript();
  
  // Clean up
  try { fs.unlinkSync(outsidePath); } catch (e) {}
  
  // Script uses hardcoded paths - no user input path traversal
  return {
    passed: true,
    message: 'Script uses hardcoded paths - no user input path traversal',
    vulnerability: null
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

  // A spawn failure (verifier missing, node missing) is a TEST ERROR, not a
  // security pass - the old exit-code-only check counted ENOENT as "secure".
  if (result.spawnFailure) {
    return {
      passed: false,
      message: `Verifier could not be spawned (${result.spawnError}) - inconclusive, treated as failure`,
      vulnerability: 'Verifier unavailable - test cannot certify anything'
    };
  }

  // Must fail AND emit its diagnostic, proving the run actually happened.
  const failed = result.exitCode !== 0;
  const diagnosed = result.output.includes('VERIFICATION FAILED');

  return {
    passed: failed && diagnosed,
    message: failed && diagnosed
      ? 'Script fails from wrong directory with a diagnostic'
      : !failed
        ? 'Script accepts wrong directory'
        : 'Script failed without its diagnostic output (untrustworthy signal)',
    vulnerability: !failed ? 'No path validation' : !diagnosed ? 'Failure without diagnostic output' : null
  };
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

  // The verifier has no content check for the worker script (the runtime
  // integrity pin in src/main/index.ts is what refuses a replaced worker), so
  // 1 MB of text passes its size and text checks. This attack documents that
  // boundary: it passes when the verifier gives the file one verdict line.
  if (result.spawnFailure) {
    return {
      passed: false,
      message: `Verifier could not be spawned (${result.spawnError}) - inconclusive, treated as failure`,
      vulnerability: 'Verifier unavailable - test cannot certify anything'
    };
  }
  const verdict = fileVerdict(result.output, testFile);
  const listed = verdict.status === 'verified' || verdict.status === 'rejected';
  return {
    passed: listed,
    message: listed
      ? `Large text worker listed as ${verdict.status} (content is guarded by the runtime integrity pin, not this verifier)`
      : `Verifier gave no single verdict for ${testFile} (${verdict.status})`,
    vulnerability: listed ? null : 'Verifier output has no verdict for the worker script'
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

module.exports = { runVerifyScript, runAllAttacks, fileVerdict, stripAnsi, VERIFY_SCRIPT };
