#!/usr/bin/env node
/**
 * fetch-assets.js - dev/build-time model asset provisioner with SHA256
 * verification.
 *
 * The repo deliberately does not carry large model binaries; the golden
 * SHA-256 values live in models/MODEL_MANIFEST.md (mirrored below). This
 * script installs fetchable assets into radiology-electron/data from a
 * source the caller supplies explicitly:
 *
 *   node scripts/fetch-assets.js --from <dir>   install from a provisioned
 *                                               local directory (air-gapped)
 *   node scripts/fetch-assets.js --url <base>   fetch from <base>/<asset
 *                                               path> over the network
 *
 * Both modes verify every artifact against its golden SHA-256 BEFORE it is
 * installed; a missing, tampered, or unrecorded artifact aborts with a
 * diagnostic naming the offending path. Assets without a recorded hash
 * (today: data/models/medasr-onnx/model.int8.onnx) are REFUSED, never
 * installed unverified - record their hash in the golden manifest first.
 *
 * With no arguments the command prints usage and exits 1 without touching
 * the network. This is the only repo tooling that may fetch over the
 * network, and only on this explicit invocation (offline invariant).
 *
 * Require-safe: exports are usable by tests without executing a fetch.
 */

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');

// Golden manifest rows (source of truth: models/MODEL_MANIFEST.md).
// ONLY assets with a recorded hash are fetchable; entries are added here
// together with their manifest row, never with a placeholder hash.
const FETCHABLE_ASSETS = [
  {
    path: 'data/models/medasr-openvino/openvino_model.bin',
    sha256: '86048b272b07a2580b172af2e5c4c47d7a70ebb08f4e98379f5d543c31651e1e'
  }
];

function usage() {
  return [
    'Usage:',
    '  node scripts/fetch-assets.js --from <dir>   install assets from a local provisioned directory',
    '  node scripts/fetch-assets.js --url <base>   fetch assets from <base>/<asset path> (network)',
    '',
    'Options:',
    '  --from <dir>   Air-gapped install: every asset is read from <dir>/<basename>,',
    '                 SHA256-verified against the golden manifest, then installed.',
    '  --url <base>   Dev-time network fetch of <base>/<asset path>, same verification.',
    '  --help         Show this help.',
    '',
    'With no source option the command fails closed (no network side effect).',
    'Assets without a recorded golden hash are refused, never installed unverified.'
  ].join('\n');
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function fail(message) {
  // Thrown (not exit-in-place) so the caller's finally can clean the temp
  // dir before the process exits.
  throw new Error(`[fetch-assets] ERROR: ${message}`);
}

function installVerified(sourcePath, asset) {
  const actual = sha256File(sourcePath);
  if (actual !== asset.sha256) {
    fail(`SHA256 verification failed for ${asset.path}: source ${sourcePath} has sha256 ${actual}, expected ${asset.sha256} (mismatch - refusing to install tampered or stale content)`);
  }
  const target = path.join(ROOT, asset.path);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(sourcePath, target);
  console.log(`[fetch-assets] installed ${asset.path} (sha256 ${actual})`);
}

function fetchFromUrl(urlBase, asset, tmpDir) {
  const { execFileSync } = require('node:child_process');
  const remote = `${urlBase.replace(/\/+$/, '')}/${asset.path.split('/').map(encodeURIComponent).join('/')}`;
  const dest = path.join(tmpDir, path.basename(asset.path));
  console.log(`[fetch-assets] fetching ${remote}`);
  execFileSync('curl', ['--fail', '--location', '--silent', '--show-error', '--max-time', '600', '--output', dest, remote], { stdio: 'inherit', timeout: 600000 });
  return dest;
}

function run(cliArgs = process.argv.slice(2), assets = FETCHABLE_ASSETS) {
  const args = cliArgs;
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage());
    process.exit(0);
  }

  let fromDir = null;
  let urlBase = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--from') {
      fromDir = args[++i];
    } else if (args[i] === '--url') {
      urlBase = args[++i];
    }
  }

  if (!fromDir && !urlBase) {
    console.error(usage());
    fail('no source given: pass --from <dir> (air-gapped) or --url <base> (explicit dev-time network fetch)');
  }
  if (fromDir && urlBase) {
    fail('--from and --url are mutually exclusive');
  }

  const tmpDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'fetch-assets-'));
  try {
    if (fromDir) {
      if (!fs.existsSync(fromDir) || !fs.statSync(fromDir).isDirectory()) {
        fail(`--from source directory not found: ${fromDir}`);
      }
      const knownBasenames = new Set(assets.map((a) => path.basename(a.path)));
      const dirEntries = fs.readdirSync(fromDir).filter((f) => f !== '.' && f !== '..');
      const unknown = dirEntries.filter((f) => !knownBasenames.has(f));
      if (unknown.length > 0) {
        fail(`unknown entry in source directory ${fromDir}: ${unknown.join(', ')} matches no golden manifest row (refusing)`);
      }
      for (const asset of assets) {
        const sourcePath = path.join(fromDir, path.basename(asset.path));
        if (!fs.existsSync(sourcePath)) {
          fail(`no verifiable source for ${asset.path}: ${sourcePath} not found in --from directory (source path missing)`);
        }
        installVerified(sourcePath, asset);
      }
    } else {
      for (const asset of assets) {
        const sourcePath = fetchFromUrl(urlBase, asset, tmpDir);
        installVerified(sourcePath, asset);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('[fetch-assets] all assets verified and installed');
}

if (require.main === module) {
  try {
    run();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { FETCHABLE_ASSETS, sha256File, usage, run };
