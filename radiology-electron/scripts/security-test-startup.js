const path = require('path');
const fs = require('fs');

const CWD = process.cwd();

function logTest(name, passed, details = '') {
  const status = passed ? '✓ PASS' : '✗ FAIL';
  console.log(`${status}: ${name}${details ? ' - ' + details : ''}`);
  return passed;
}

// Containment logic mirrored from index.ts's validatePythonPath (which uses
// path.relative + the startsWith('..') guard). This replica exists so the
// vectors below exercise the actual rejection semantics; the source-shape
// tests (TEST 3/4) pin that the real implementation still carries the
// constructs this replica mirrors.
function validatePathLogic(base, candidatePath) {
  const resolvedPath = path.resolve(base, candidatePath);
  const normalizedBase = path.resolve(base);
  const relPath = path.relative(normalizedBase, resolvedPath);
  const isAllowed = !relPath.startsWith('..') && !relPath.startsWith('..\\');
  return { resolvedPath, relPath, isAllowed };
}

/**
 * Extract the body of a top-level function declaration. TypeScript signatures
 * can carry braced return-type annotations (Promise<{...}>), so the scan takes
 * everything up to the function's terminating '}' at column 0 instead of
 * brace-counting from the signature.
 */
function extractFunctionBody(content, functionName) {
  const decl = content.indexOf(`function ${functionName}`);
  if (decl === -1) return null;
  const end = content.indexOf('\n}', decl);
  if (end === -1) return null;
  return content.substring(decl, end + 2);
}

async function main() {
  console.log('='.repeat(60));
  console.log('SECURITY TEST: startup path security regression checks');
  console.log('='.repeat(60));

  const srcPath = path.join(__dirname, '..', 'src', 'main', 'index.ts');
  const content = fs.readFileSync(srcPath, 'utf8');

  const results = [];

  // TEST 1: Injection-style vectors against the path-containment seam. All
  // vectors are SAME-DRIVE escapes (absolute outside the base, or relative
  // traversal) so path.relative produces a '..'-prefixed result and the gate
  // must reject each one. Scope note: this pins containment rejection, not
  // shell-injection defense.
  console.log('\n--- TEST 1: Injection-style vectors rejected by path containment ---');
  const driveRoot = path.parse(CWD).root;
  const cmdVectors = [
    path.join(driveRoot, 'Windows', 'System32', 'cmd.exe') + ' /c "echo pwned"',
    path.join(driveRoot, 'Windows', 'System32', 'notepad.exe') + ' & dir',
    '..\\..\\..\\Windows\\System32\\notepad.exe | dir',
  ];
  let cmdAllRejected = true;
  for (const v of cmdVectors) {
    const r = validatePathLogic(CWD, v);
    const rejected = !r.isAllowed;
    if (!rejected) cmdAllRejected = false;
    logTest(`Injection vector rejected: ${v.split(' ')[2]}`, rejected,
      rejected ? 'REJECTED (outside allowed base)' : `ACCEPTED (rel: ${r.relPath.substring(0, 30)})`);
  }
  results.push(cmdAllRejected);

  // TEST 2: Path Traversal
  console.log('\n--- TEST 2: Path Traversal Bypass ---');
  const traversalTests = [
    { p: '../../../etc/passwd', expect: 'REJECT' },
    { p: '..%2f..%2f..%2fetc%2fpasswd', expect: 'REJECT' },
    { p: '..%252f..%252f..%252fetc%252fpasswd', expect: 'REJECT' },
    { p: 'valid\\python.exe', expect: 'ACCEPT' },
  ];
  let tpPass = true;
  for (const t of traversalTests) {
    const r = validatePathLogic('C:\\home', t.p);
    const ok = (t.expect === 'REJECT' && !r.isAllowed) || (t.expect === 'ACCEPT' && r.isAllowed);
    if (!ok) tpPass = false;
    logTest(`Traversal: ${t.p}`, ok, `${r.isAllowed ? 'ACCEPT' : 'REJECT'} (rel: ${r.relPath.substring(0,30)})`);
  }
  results.push(tpPass);

  // TEST 3: Symlink Detection - asserted against the REAL validatePythonPath
  // function body (extracted by brace matching), not a fixed character window.
  console.log('\n--- TEST 3: Symlink/Junction Detection ---');
  const fnBody = extractFunctionBody(content, 'validatePythonPath');
  const hasValidationFn = fnBody !== null;
  const usesRelative = hasValidationFn && /\brelative\(/.test(fnBody);
  const usesTraversalGuard = hasValidationFn && /startsWith\("\.\."/i.test(fnBody);
  const usesLstat = hasValidationFn && fnBody.includes('lstatSync') && fnBody.includes('isSymbolicLink');
  const lstatBeforeStat = hasValidationFn &&
    fnBody.indexOf('lstatSync') !== -1 && fnBody.indexOf('statSync') !== -1 &&
    fnBody.indexOf('lstatSync') < fnBody.indexOf('statSync');
  logTest('validatePythonPath uses path.relative containment', usesRelative, usesRelative ? 'PROTECTED' : 'VULNERABLE');
  logTest('validatePythonPath carries the startsWith("..") traversal guard', usesTraversalGuard, usesTraversalGuard ? 'PROTECTED' : 'VULNERABLE');
  logTest('validatePythonPath uses lstatSync before statSync', lstatBeforeStat, lstatBeforeStat ? 'PROTECTED' : 'VULNERABLE');
  results.push(hasValidationFn && usesRelative && usesTraversalGuard && usesLstat && lstatBeforeStat);

  // TEST 4: No raw PATH fallback - the python executable resolution must never
  // `return "python"` (spawning from PATH lets a hijacked PATH choose the
  // binary); resolution must route through validatePythonPath.
  console.log('\n--- TEST 4: No raw PATH fallback for python resolution ---');
  const rawPathReturn = /return\s*['"]python['"]\s*;/.test(content);
  const validatedResolution = (content.match(/validatePythonPath\(/g) || []).length >= 2;
  logTest('No `return "python"` raw PATH fallback', !rawPathReturn, rawPathReturn ? 'VULNERABLE' : 'PROTECTED');
  logTest('Executable resolution routes through validatePythonPath', validatedResolution, validatedResolution ? 'PROTECTED' : 'VULNERABLE');
  results.push(!rawPathReturn && validatedResolution);

  // TEST 5: Fallback Security
  console.log('\n--- TEST 5: Fallback Abuse ---');
  const fallbackSecure = content.includes('process.resourcesPath');
  logTest('Fallback uses process.resourcesPath', fallbackSecure, fallbackSecure ? 'PROTECTED' : 'VULNERABLE');
  results.push(fallbackSecure);

  // TEST 6: Probe Timeout (uses spawn with PROBE_TIMEOUT_MS + setTimeout)
  console.log('\n--- TEST 6: Probe Timeout ---');
  const hasTimeout = content.includes('PROBE_TIMEOUT_MS') && content.includes('setTimeout');
  logTest('Probe has timeout protection (setTimeout)', hasTimeout, hasTimeout ? 'PROTECTED' : 'VULNERABLE');
  results.push(hasTimeout);

  // TEST 7: File Size Check
  console.log('\n--- TEST 7: File Size Bypass ---');
  const hasSizeCheck = content.includes('100 * 1024') || content.includes('102400');
  logTest('Minimum file size check (100KB)', hasSizeCheck, hasSizeCheck ? 'PROTECTED' : 'VULNERABLE');
  results.push(hasSizeCheck);

  console.log('\n' + '='.repeat(60));
  const passed = results.filter(r => r).length;
  console.log(`RESULTS: ${passed}/${results.length} tests passed`);

  if (passed < results.length) {
    console.log('\n⚠️  REMAINING ISSUES:');
    if (!results[0]) console.log('  - Injection-style vector was ACCEPTED by the containment seam');
    if (!results[1]) console.log('  - Path traversal bypass detected in containment logic');
    if (!results[2]) console.log('  - validatePythonPath lost a containment/symlink construct');
    if (!results[3]) console.log('  - Raw PATH fallback or unvalidated python resolution');
    if (!results[4]) console.log('  - Fallback no longer anchored to process.resourcesPath');
    if (!results[5]) console.log('  - Probe timeout protection missing');
    if (!results[6]) console.log('  - Minimum file size check missing');
    process.exit(1);
  }

  console.log('\n✓ All security tests passed');
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
