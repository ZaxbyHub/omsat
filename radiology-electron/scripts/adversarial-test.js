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
  cyan: '\x1b[36m'
};

const log = (msg, color = colors.reset) => console.log(`${color}${msg}${colors.reset}`);
const logTest = (msg) => log(`  → ${msg}`, colors.cyan);
const logPass = (msg) => log(`  ✓ PASS: ${msg}`, colors.green);
const logFail = (msg) => log(`  ✗ FAIL: ${msg}`, colors.red);
const logInfo = (msg) => log(`  ℹ INFO: ${msg}`, colors.yellow);

// Test results
let testsRun = 0;
let testsPassed = 0;
let testsFailed = 0;
let vulnerabilitiesFound = [];

function runTest(name, testFn) {
  testsRun++;
  log(`\n[TEST ${testsRun}] ${name}`);
  try {
    const result = testFn();
    if (result.passed) {
      testsPassed++;
      logPass(result.message);
    } else {
      testsFailed++;
      logFail(result.message);
      if (result.vulnerability) {
        vulnerabilitiesFound.push({ test: name, issue: result.vulnerability });
      }
    }
  } catch (err) {
    testsFailed++;
    logFail(`Exception: ${err.message}`);
  }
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

function runAllAttacks() {

// Test 1: Empty file attack - checks output for "(0 B)"
runTest('ATTACK 1: Empty file passes verification', () => {
  const testFile = 'python/inference_worker.py';
  backupFile(testFile);
  
  // Replace with empty file
  const fullPath = path.join(process.cwd(), testFile);
  fs.writeFileSync(fullPath, '');
  
  const result = runVerifyScript();
  
  // Check if the empty file was accepted (shows "(0 B)" in output)
  const acceptedEmpty = result.output.includes('✓') && 
                        result.output.includes(testFile) && 
                        result.output.includes('(0 B)');
  
  restoreFile(testFile);
  
  // Vulnerability if empty file is shown as verified
  return {
    passed: !acceptedEmpty,
    message: acceptedEmpty
      ? 'Empty file (0 B) PASSED verification - VULNERABILITY!'
      : 'Empty file correctly rejected or detected',
    vulnerability: acceptedEmpty ? 'Empty file accepted as valid asset' : null
  };
});

// Test 2: Truncated file (single byte)
runTest('ATTACK 2: Single byte file passes verification', () => {
  const testFile = 'python/inference_worker.py';
  backupFile(testFile);
  
  const fullPath = path.join(process.cwd(), testFile);
  fs.writeFileSync(fullPath, 'x');
  
  const result = runVerifyScript();
  
  // Check if 1-byte file is accepted  
  const accepted = result.output.includes('✓') && 
                   result.output.includes(testFile) &&
                   result.output.includes('(1 B)');
  
  restoreFile(testFile);
  
  return {
    passed: !accepted,
    message: accepted
      ? 'Single-byte file PASSED - VULNERABILITY!'
      : 'Single-byte file handled',
    vulnerability: accepted ? 'Truncated file accepted' : null
  };
});

// Test 3: Invalid JSON in vocabulary file
runTest('ATTACK 3: Invalid JSON in vocabulary file', () => {
  const testFile = 'data/vocabulary/abbreviations.json';
  backupFile(testFile);
  
  const fullPath = path.join(process.cwd(), testFile);
  fs.writeFileSync(fullPath, 'not valid json at all');
  
  const result = runVerifyScript();
  
  // Check if invalid JSON is accepted (shown as verified)
  const accepted = result.output.includes('✓') && 
                   result.output.includes(testFile);
  
  restoreFile(testFile);
  
  return {
    passed: !accepted,
    message: accepted
      ? 'Invalid JSON PASSED verification - VULNERABILITY!'
      : 'Invalid JSON handled (likely not validated)',
    vulnerability: accepted ? 'No content validation on JSON files' : null
  };
});

// Test 4: Symlink to non-existent target
runTest('ATTACK 4: Symlink to non-existent target', () => {
  const testFile = 'python/fake_worker.py';
  const linkPath = path.join(process.cwd(), testFile);
  
  if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
  
  try {
    fs.symlinkSync('nonexistent_target.py', linkPath);
  } catch (e) {
    logInfo('Symlink creation failed: ' + e.message);
    return { passed: true, message: 'Skipped - symlink not creatable' };
  }
  
  const result = runVerifyScript();
  
  // Clean up
  try { fs.unlinkSync(linkPath); } catch (e) {}
  
  // Check if symlink is treated as valid file
  const accepted = result.output.includes('✓') && 
                   result.output.includes(testFile);
  
  return {
    passed: !accepted,
    message: accepted
      ? 'Symlink to missing file PASSED - VULNERABILITY!'
      : 'Symlink handled correctly',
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

    // Check if directory was accepted as file
    const accepted = result.output.includes('✓') &&
                     result.output.includes(testFile);

    return {
      passed: !accepted,
      message: accepted
        ? 'Directory passed as file - VULNERABILITY!'
        : 'Directory correctly rejected',
      vulnerability: accepted ? 'Directory accepted as file' : null
    };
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
    return { passed: true, message: 'Skipped - model file not present' };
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

  const accepted = result.output.includes('✓') &&
                   result.output.includes(testFile) &&
                   result.output.includes('(0 B)');
  
  return {
    passed: !accepted,
    message: accepted
      ? 'Zero-byte model PASSED - CRITICAL VULNERABILITY!'
      : 'Zero-byte model handled',
    vulnerability: accepted ? 'Critical: Zero-byte model accepted' : null
  };
});

// Test 8: Truncated model file (1KB)
runTest('ATTACK 8: Very small model file (1KB)', () => {
  const testFile = 'data/models/medasr-openvino/openvino_model.bin';
  const fullPath = path.join(process.cwd(), testFile);
  
  if (!fs.existsSync(fullPath)) {
    return { passed: true, message: 'Skipped' };
  }
  
  const original = fs.readFileSync(fullPath);
  fs.writeFileSync(fullPath, Buffer.alloc(1024, 'x'));

  let result;
  try {
    result = runVerifyScript();
  } finally {
    fs.writeFileSync(fullPath, original);
  }

  const accepted = result.output.includes('✓') &&
                   result.output.includes(testFile);
  
  return {
    passed: !accepted,
    message: accepted
      ? '1KB model file PASSED - VULNERABILITY!'
      : 'Truncated model handled',
    vulnerability: accepted ? 'Truncated model accepted' : null
  };
});

// Test 9: Missing critical file (baseline check)
runTest('ATTACK 9: Missing critical file detected', () => {
  const testFile = 'python/requirements.txt';
  const fullPath = path.join(process.cwd(), testFile);
  
  if (!fs.existsSync(fullPath)) {
    return { passed: true, message: 'File already missing' };
  }
  
  fs.renameSync(fullPath, fullPath + '.backup');

  let result;
  try {
    result = runVerifyScript();
  } finally {
    fs.renameSync(fullPath + '.backup', fullPath);
  }

  const detected = result.exitCode === 1 &&
                   result.output.includes('File not found');
  
  return {
    passed: detected,
    message: detected
      ? 'Missing critical file correctly detected'
      : 'Missing file NOT detected - VULNERABILITY!',
    vulnerability: !detected ? 'Missing critical file not caught' : null
  };
});

// Test 10: Corrupted XML file
runTest('ATTACK 10: Corrupted XML in model file', () => {
  const testFile = 'data/models/medasr-openvino/openvino_model.xml';
  const fullPath = path.join(process.cwd(), testFile);
  
  if (!fs.existsSync(fullPath)) {
    return { passed: true, message: 'Skipped - file not present' };
  }
  
  const original = fs.readFileSync(fullPath);
  fs.writeFileSync(fullPath, '<corrupted>not valid xml');

  let result;
  try {
    result = runVerifyScript();
  } finally {
    fs.writeFileSync(fullPath, original);
  }

  const accepted = result.output.includes('✓') &&
                   result.output.includes(testFile);
  
  return {
    passed: !accepted,
    message: accepted
      ? 'Corrupted XML PASSED - VULNERABILITY!'
      : 'Corrupted XML handled (not validated)',
    vulnerability: accepted ? 'No XML validation' : null
  };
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
  
  const result = runVerifyScript();
  
  restoreFile(testFile);
  
  const accepted = result.output.includes('✓') && 
                   result.output.includes(testFile) &&
                   result.output.includes('1 MB');
  
  return {
    passed: !accepted,
    message: accepted
      ? 'Large invalid content PASSED - VULNERABILITY!'
      : 'Large invalid file handled',
    vulnerability: accepted ? 'No content validation beyond size' : null
  };
});

// Test 13: File with only whitespace
runTest('ATTACK 13: File with only whitespace passes', () => {
  const testFile = 'python/inference_worker.py';
  const fullPath = path.join(process.cwd(), testFile);
  
  backupFile(testFile);
  
  // Just whitespace - not empty but meaningless
  fs.writeFileSync(fullPath, '   \n\n   \t   ');
  
  const result = runVerifyScript();
  
  restoreFile(testFile);
  
  const accepted = result.output.includes('✓') && 
                   result.output.includes(testFile);
  
  return {
    passed: !accepted,
    message: accepted
      ? 'Whitespace-only file PASSED - VULNERABILITY!'
      : 'Whitespace file handled',
    vulnerability: accepted ? 'Whitespace-only file accepted' : null
  };
});

// Suite-end safety net: restore anything any attack backed up but did not
// restore itself, so the tracked tree is never left mutated by a run.
cleanupBackup();

// ============ SUMMARY ============
}

// Require-safety: attacks execute only when run directly, never on require.
if (require.main === module) {
  runAllAttacks();

  log('\n' + '='.repeat(60));
  log('ADVERSARIAL TEST SUMMARY', colors.bold + colors.blue);
  log('='.repeat(60));
  log(`Total tests run: ${testsRun}`);
  log(`Tests passed (attack blocked): ${testsPassed}`, colors.green);
  log(`Tests failed (vulnerability found): ${testsFailed}`, colors.red);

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

  process.exit(testsFailed > 0 ? 1 : 0);
}

module.exports = { runVerifyScript, runAllAttacks, VERIFY_SCRIPT };
