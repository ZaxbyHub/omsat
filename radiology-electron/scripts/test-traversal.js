const path = require('path');

// Containment logic mirrored from index.ts's validatePythonPath (which uses
// path.relative + the startsWith('..') traversal guard) - see
// security-test-startup.js TEST 3, which pins the real source constructs.
function validatePath(base, candidatePath) {
  const resolvedPath = path.resolve(base, candidatePath);
  const normalizedBase = path.resolve(base);
  const relPath = path.relative(normalizedBase, resolvedPath);
  const isAllowed = !relPath.startsWith('..') && !relPath.startsWith('..\\');
  return { resolvedPath, relPath, isAllowed };
}

console.log('Testing path.relative() containment logic:');
console.log('');

const tests = [
  { base: 'C:\\home', p: '..%2f..%2f..%2fetc%2fpasswd', desc: 'URL-encoded single %2f', expect: 'REJECTED' },
  { base: 'C:\\home', p: '..%252f..%252f..%252fetc%252fpasswd', desc: 'Double-encoded %252f', expect: 'REJECTED' },
  { base: 'C:\\home', p: '..\\..\\..\\etc\\passwd', desc: 'Regular backslash traversal', expect: 'REJECTED' },
  { base: 'C:\\home', p: '../../../etc/passwd', desc: 'Regular forward slash traversal', expect: 'REJECTED' },
  { base: 'C:\\home', p: 'valid\\python.exe', desc: 'Valid subdirectory', expect: 'ACCEPTED' },
  { base: 'C:\\home', p: 'python.exe', desc: 'Valid file in base', expect: 'ACCEPTED' },
];

let failures = 0;
for (const tc of tests) {
  const result = validatePath(tc.base, tc.p);
  const status = result.isAllowed ? 'ACCEPTED' : 'REJECTED';
  const ok = status === tc.expect;
  if (!ok) failures++;
  console.log(`${tc.desc}:`);
  console.log(`  Input: ${tc.p}`);
  console.log(`  Relative path: ${result.relPath}`);
  console.log(`  Result: ${status} (expected ${tc.expect}) ${ok ? '✓' : '✗ MISMATCH'}`);
  console.log('');
}

if (failures > 0) {
  console.error(`✗ ${failures} traversal case(s) did not match expected containment behavior`);
  process.exit(1);
}

console.log('✓ All traversal cases matched expected containment behavior');
process.exit(0);
