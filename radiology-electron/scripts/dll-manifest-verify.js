#!/usr/bin/env node
/**
 * dll-manifest-verify.js
 *
 * Shared, REQUIRE-SAFE DLL integrity verification for the bundled Python
 * runtime. bundle-python.js loads this module to verify every DLL it copies
 * into python-runtime/Scripts against the committed dll-manifest.json.
 *
 * Fail-closed semantics (deliberately stricter than the original inline gate,
 * which allowed unknown DLLs and skipped placeholder hashes):
 *   - a manifest entry whose hash is not a 64-hex sha256 (e.g. PLACEHOLDER_HASH)
 *     is REJECTED, never skipped;
 *   - a DLL whose name is not listed in the manifest is REJECTED as unknown,
 *     never allowed;
 *   - a size-0 file or a hash mismatch is REJECTED;
 *   - a correct hash is accepted (empty error array).
 *
 * This module must stay free of destructive calls (no rmSync/execSync/
 * spawnSync/writeFileSync) so that requiring it has no side effects.
 */

const { createHash } = require('node:crypto');
const { readFileSync, existsSync, readdirSync, statSync } = require('node:fs');
const { join } = require('node:path');

const HEX64 = /^[0-9a-f]{64}$/;

function computeSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Load and structurally validate scripts/dll-manifest.json.
 * Throws (fail-closed) when the manifest is absent, unparsable, or carries a
 * placeholder/short hash - a gate must never run against a degraded answer key.
 */
function loadDllManifest(scriptsDir) {
  const manifestPath = join(scriptsDir, 'dll-manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`DLL manifest not found at: ${manifestPath} - run scripts/generate-dll-manifest.js and commit the result`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`DLL manifest at ${manifestPath} is not valid JSON: ${err.message}`);
  }
  if (!manifest || typeof manifest !== 'object' || !manifest.dlls || typeof manifest.dlls !== 'object') {
    throw new Error(`DLL manifest at ${manifestPath} has no "dlls" object`);
  }
  if (Object.keys(manifest.dlls).length === 0) {
    // An empty answer key would make verifyAllDlls vacuously pass an empty
    // runtime directory - a truncated manifest must fail the gate, not pass it.
    throw new Error(`DLL manifest at ${manifestPath} has zero dll entries - refusing to verify against a degenerate answer key`);
  }
  for (const [name, entry] of Object.entries(manifest.dlls)) {
    const hash = entry && entry.hash;
    if (typeof hash !== 'string' || !HEX64.test(hash)) {
      throw new Error(`DLL manifest entry "${name}" has a placeholder or malformed hash (${hash}) - refusing to verify against a degraded answer key`);
    }
  }
  return manifest;
}

/**
 * Verify one DLL against the manifest.
 * Returns an array of error strings; an empty array means accepted.
 */
function verifyDll(dllPath, dllName, manifest) {
  const errors = [];
  const entry = manifest && manifest.dlls ? manifest.dlls[dllName] : undefined;

  if (!entry) {
    errors.push(`${dllName}: not listed in DLL manifest (unknown DLL - fail closed)`);
    return errors;
  }

  const expectedHash = entry.hash;
  if (typeof expectedHash !== 'string' || !HEX64.test(expectedHash)) {
    errors.push(`${dllName}: manifest hash is a placeholder or malformed value (${expectedHash}) - fail closed`);
    return errors;
  }

  if (!existsSync(dllPath)) {
    errors.push(`${dllName}: manifest-listed DLL missing from ${dllPath}`);
    return errors;
  }

  let stats;
  try {
    stats = statSync(dllPath);
  } catch (err) {
    errors.push(`${dllName}: stat failed (${err.message})`);
    return errors;
  }
  if (!stats.isFile()) {
    errors.push(`${dllName}: not a regular file`);
    return errors;
  }
  if (stats.size === 0) {
    errors.push(`${dllName}: empty file`);
    return errors;
  }

  const actualHash = computeSha256(dllPath);
  if (actualHash !== expectedHash) {
    errors.push(`${dllName}: hash mismatch (expected ${expectedHash.substring(0, 16)}..., got ${actualHash.substring(0, 16)}...)`);
  }
  return errors;
}

/**
 * Verify every DLL present in the runtime directory against the manifest and
 * every manifest entry against the directory: extra (unknown) DLLs and
 * missing (listed-but-absent) DLLs are both failures.
 * Returns an aggregated array of error strings.
 */
function verifyAllDlls(runtimeDir, manifest) {
  const allErrors = [];

  if (!existsSync(runtimeDir)) {
    allErrors.push(`Runtime directory not found: ${runtimeDir}`);
    return allErrors;
  }

  let files;
  try {
    files = readdirSync(runtimeDir);
  } catch (err) {
    allErrors.push(`Cannot read runtime directory ${runtimeDir}: ${err.message}`);
    return allErrors;
  }

  const dllFiles = files.filter((file) => file.toLowerCase().endsWith('.dll'));

  for (const dllName of dllFiles) {
    const dllPath = join(runtimeDir, dllName);
    allErrors.push(...verifyDll(dllPath, dllName, manifest));
  }

  // Listed-but-absent entries are also failures (fail-closed both directions).
  const listed = manifest && manifest.dlls ? Object.keys(manifest.dlls) : [];
  for (const dllName of listed) {
    if (!dllFiles.includes(dllName)) {
      allErrors.push(`${dllName}: manifest-listed DLL not present in ${runtimeDir}`);
    }
  }

  return allErrors;
}

module.exports = { loadDllManifest, verifyDll, verifyAllDlls, computeSha256 };
