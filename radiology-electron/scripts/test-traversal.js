const path = require('path');

// Simulating the new code (lines 198-207)
function validatePath(base, candidatePath) {
  const resolvedPath = path.resolve(base, candidatePath);
  const normalizedBase = path.resolve(base);
  const relPath = path.relative(normalizedBase, resolvedPath);
  const isAllowed = !relPath.startsWith('..') && !relPath.startsWith('..\\');
  return { resolvedPath, relPath, isAllowed };
}

console.log('Testing new path.relative() logic:');
console.log('');

const tests = [
  { base: 'C:\\home', path: '..%2f..%2f..%2fetc%2fpasswd', desc: 'URL-encoded single %2f' },
  { base: 'C:\\home', path: '..%252f..%252f..%252fetc%252fpasswd', desc: 'Double-encoded %252f' },
  { base: 'C:\\home', path: '..\\..\\..\\etc\\passwd', desc: 'Regular backslash traversal' },
  { base: 'C:\\home', path: '../../../etc/passwd', desc: 'Regular forward slash traversal' },
  { base: 'C:\\home', path: 'valid\\python.exe', desc: 'Valid subdirectory' },
  { base: 'C:\\home', path: 'python.exe', desc: 'Valid file in base' },
];

tests.forEach(tc => {
  const result = validatePath(tc.base, tc.path);
  const status = result.isAllowed ? 'ACCEPTED' : 'REJECTED';
  console.log(`${tc.desc}:`);
  console.log(`  Input: ${tc.path}`);
  console.log(`  Relative path: ${result.relPath}`);
  console.log(`  Result: ${status}`);
  console.log('');
});
