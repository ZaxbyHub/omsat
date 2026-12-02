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
 * diagnostic naming the offending path. A pass is all-or-nothing: every
 * selected artifact is staged into a private temp dir and verified there
 * before ANY is installed, and the staged bytes are the bytes installed. By default EVERY fetchable asset is
 * verified and installed in one pass; --only <asset> restricts the pass to
 * the named asset(s) so the public model.int8.onnx is installable alone
 * (plain --from/--url require every fetchable asset's source, including the
 * no-known-public-mirror openvino_model.bin). Assets without a recorded hash
 * are REFUSED, never installed unverified - record their hash in the golden
 * manifest first (models/MODEL_MANIFEST.md "Provisioning Sources" names the
 * recorded source of every fetchable asset).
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
  },
  {
    // sherpa-onnx maintainer's int8 export of the MedASR CTC model; the
    // source URL is recorded in models/MODEL_MANIFEST.md "Provisioning
    // Sources" (no known public mirror for openvino_model.bin)
    path: 'data/models/medasr-onnx/model.int8.onnx',
    sha256: '2c20f03265ee6144c566fd18b0f7bbb4f0d005d11ce9440dd641920210f4c33a'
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
    '  --only <asset> Install only the named asset (repo-relative path or basename,',
    '                 repeatable); every other fetchable asset is skipped. Use this to',
    '                 provision the public model.int8.onnx alone — plain --from/--url',
    '                 verify and install EVERY fetchable asset, which requires the',
    '                 no-known-public-mirror openvino_model.bin in the source too.',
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

// Phase 1: copy the source into the private temp dir and verify THAT copy,
// so the bytes hashed are exactly the bytes later installed (the source can
// change after it is read; the staged copy cannot).
function stageVerified(sourcePath, asset, stageDir) {
  const staged = path.join(stageDir, path.basename(asset.path));
  if (path.resolve(sourcePath) !== path.resolve(staged)) {
    fs.copyFileSync(sourcePath, staged);
  }
  const actual = sha256File(staged);
  if (actual !== asset.sha256) {
    fail(`SHA256 verification failed for ${asset.path}: source ${sourcePath} has sha256 ${actual}, expected ${asset.sha256} (mismatch - refusing to install tampered or stale content; nothing was installed)`);
  }
  return { asset, staged, sha256: actual };
}

// Phase 2, run only after EVERY selected asset verified: write each through a
// .partial file and rename it into place, so a target is never half-written.
function installStaged({ asset, staged, sha256 }) {
  const target = path.join(ROOT, asset.path);
  const partial = `${target}.partial`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(staged, partial);
  fs.renameSync(partial, target);
  console.log(`[fetch-assets] installed ${asset.path} (sha256 ${sha256})`);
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
  const onlySelectors = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--from') {
      fromDir = args[++i];
    } else if (args[i] === '--url') {
      urlBase = args[++i];
    } else if (args[i] === '--only') {
      const value = args[++i];
      if (!value || value.startsWith('--')) {
        fail('--only requires a value: the fetchable asset to install, by repo-relative path or basename (e.g. --only model.int8.onnx)');
      }
      onlySelectors.push(value);
    }
  }

  if (!fromDir && !urlBase) {
    console.error(usage());
    fail('no source given: pass --from <dir> (air-gapped) or --url <base> (explicit dev-time network fetch)');
  }
  if (fromDir && urlBase) {
    fail('--from and --url are mutually exclusive');
  }

  // --only selects a subset of the fetchable list; a selector that matches
  // nothing is refused by name (typo protection — never a silent no-op).
  let selected = assets;
  if (onlySelectors.length > 0) {
    const seen = new Set();
    selected = [];
    for (const selector of onlySelectors) {
      const matches = assets.filter((a) => a.path === selector || path.basename(a.path) === selector);
      if (matches.length === 0) {
        fail(`--only selector ${selector} matches no fetchable asset (known: ${assets.map((a) => a.path).join(', ')})`);
      }
      for (const match of matches) {
        if (!seen.has(match.path)) {
          seen.add(match.path);
          selected.push(match);
        }
      }
    }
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
      for (const asset of selected) {
        const sourcePath = path.join(fromDir, path.basename(asset.path));
        if (!fs.existsSync(sourcePath)) {
          fail(`no verifiable source for ${asset.path}: ${sourcePath} not found in --from directory (source path missing; nothing was installed)`);
        }
      }
    }
    // All-or-nothing: every selected asset is staged and verified before any
    // of them is installed, so a later failure never leaves earlier assets
    // installed from a partial pass.
    const verified = selected.map((asset) => stageVerified(
      fromDir ? path.join(fromDir, path.basename(asset.path)) : fetchFromUrl(urlBase, asset, tmpDir),
      asset,
      tmpDir
    ));
    verified.forEach(installStaged);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`[fetch-assets] ${selected.length} asset(s) verified and installed`);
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
