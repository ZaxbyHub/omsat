/**
 * adversarial-verdicts.test.js — the adversarial asset suite's verdicts are
 * real (issue #75, audit D-07).
 *
 * scripts/adversarial-test.js plants a bad asset, runs the asset verifier and
 * decides the attack from the verifier's verdict line for the planted file.
 * These tests run the whole suite in an isolated copy of the app tree (so they
 * never race verify-gates.test.js, which runs the attacks in place on the real
 * tree) and assert every attack's own verdict, not just that files survive.
 *
 * The copy takes the attacked assets from git HEAD rather than the working
 * tree: the in-place run rewrites python/inference_worker.py and others while
 * the parallel suite is running, so a working-tree copy could capture an
 * attacked file. The two scripts under test come from the working tree.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

const APP_DIR = process.cwd();
if (!fs.existsSync(path.join(APP_DIR, 'scripts', 'adversarial-test.js'))) {
  throw new Error(`adversarial-verdicts.test.js must run from radiology-electron/ (cwd=${APP_DIR})`);
}

const { fileVerdict } = require(path.join(APP_DIR, 'scripts', 'adversarial-test.js'));

// Every tracked asset the verifier declares, read at HEAD.
const TRACKED_ASSET_ROOTS = [
  'data',
  'python/inference_worker.py',
  'python/requirements.txt',
  'python/test_inference.py',
];
const SCRIPTS_UNDER_TEST = ['scripts/adversarial-test.js', 'scripts/verify-backend-assets.js'];
const OPENVINO_BIN = 'data/models/medasr-openvino/openvino_model.bin';

// Attacks that must run (never skip) on the isolated copy. ATTACK 4 needs a
// symlink, which Windows refuses without developer mode, so it may skip.
const MAY_SKIP = new Set(['ATTACK 4: Symlink to non-existent target']);

const tmpRoots = [];
afterAll(() => {
  for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true });
});

function git(args) {
  const r = spawnSync('git', args, { cwd: APP_DIR, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString()}`);
  return r.stdout;
}

/** Build an isolated copy of the app tree; returns the copy's app directory. */
function makeIsolatedTree() {
  // The app directory is nested one level down so ATTACK 6 (writes ../) and
  // ATTACK 11 (runs from ..) stay inside this test's own temp root.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adversarial-verdicts-'));
  tmpRoots.push(root);
  const app = path.join(root, 'app');

  const listed = git(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...TRACKED_ASSET_ROOTS])
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  expect(listed).toContain('python/inference_worker.py');
  expect(listed).toContain('data/vocabulary/abbreviations.json');
  for (const rel of listed) {
    const dest = path.join(app, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, git(['show', `HEAD:./${rel}`]));
  }
  for (const rel of SCRIPTS_UNDER_TEST) {
    const dest = path.join(app, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(APP_DIR, rel), dest);
  }
  // A stand-in for the fetched-at-build OpenVINO weights, above the
  // verifier's 100 KB floor, so ATTACK 7 and ATTACK 8 run instead of skipping.
  fs.writeFileSync(path.join(app, OPENVINO_BIN), Buffer.alloc(200 * 1024, 7));
  return app;
}

function runSuite(app) {
  const r = spawnSync(process.execPath, [path.join(app, 'scripts', 'adversarial-test.js'), '--json'], {
    cwd: app,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  const line = r.stdout.split(/\r?\n/).find((l) => l.startsWith('ADVERSARIAL-RESULTS-JSON '));
  if (!line) throw new Error(`no ADVERSARIAL-RESULTS-JSON line (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  const results = JSON.parse(line.slice('ADVERSARIAL-RESULTS-JSON '.length));
  return { status: r.status, results, stdout: r.stdout };
}

describe('adversarial asset suite verdicts (issue #75)', () => {
  it('every attack is blocked on a clean isolated copy of the tree', { timeout: 300_000 }, () => {
    const app = makeIsolatedTree();
    const { status, results, stdout } = runSuite(app);

    expect(results).toHaveLength(13);
    const failed = results.filter((r) => r.status === 'failed');
    expect(failed, stdout).toEqual([]);
    const skipped = results.filter((r) => r.status === 'skipped' && !MAY_SKIP.has(r.name));
    expect(skipped, stdout).toEqual([]);
    expect(status).toBe(0);

    // The copy is left exactly as built: every attack restored what it changed.
    expect(fs.existsSync(path.join(app, 'python', 'requirements.txt'))).toBe(true);
    expect(fs.statSync(path.join(app, OPENVINO_BIN)).size).toBe(200 * 1024);
  });

  it('a verifier that accepts everything turns the attacks red', { timeout: 300_000 }, () => {
    const app = makeIsolatedTree();
    const verifier = path.join(app, 'scripts', 'verify-backend-assets.js');
    const src = fs.readFileSync(verifier, 'utf8');
    const anchor = 'function verifyFile(fileSpec, category) {';
    expect(src).toContain(anchor);
    // Every declared file is reported verified, whatever its content.
    fs.writeFileSync(
      verifier,
      src.replace(
        anchor,
        `${anchor}\n  return { success: true, path: fileSpec.path, category: category.name, size: '1 B' };`,
      ),
    );

    const { status, results } = runSuite(app);
    const byName = Object.fromEntries(results.map((r) => [r.name.split(':')[0], r.status]));
    for (const attack of ['ATTACK 1', 'ATTACK 2', 'ATTACK 3', 'ATTACK 5', 'ATTACK 7', 'ATTACK 8', 'ATTACK 9', 'ATTACK 10', 'ATTACK 13']) {
      expect(byName[attack], attack).toBe('failed');
    }
    expect(status).toBe(1);
  });
});

describe('fileVerdict reads the verdict line for exactly one path', () => {
  const W = 'python/inference_worker.py';

  it('a ✓ for another file plus the planted path in its own ✗ line is a rejection', () => {
    // The base oracle (any ✓ anywhere + the path anywhere) called this "accepted".
    const out = [
      '\x1b[32m✓ python/requirements.txt (1.20 KB)\x1b[0m',
      `\x1b[31m✗ ${W}: File too small: 0 B (minimum: 100 B)\x1b[0m`,
      `[CRITICAL] ${W}: File too small: 0 B (minimum: 100 B)`,
    ].join('\n');
    expect(fileVerdict(out, W)).toEqual({ status: 'rejected', detail: 'File too small: 0 B (minimum: 100 B)' });
  });

  it('a verified line is read as verified', () => {
    expect(fileVerdict(`✓ ${W} (12.00 KB)\r\n`, W).status).toBe('verified');
  });

  it('a longer path sharing the prefix is not the planted file', () => {
    expect(fileVerdict(`✓ ${W}.bak (12.00 KB)`, W).status).toBe('unlisted');
  });

  it('an optional asset warning is read as warned', () => {
    expect(fileVerdict(`⚠ ${W}: File not found (optional)`, W).status).toBe('warned');
  });

  it('two verdict lines for one path are ambiguous, never a pass', () => {
    expect(fileVerdict(`✓ ${W} (1 B)\n✗ ${W}: File not found`, W).status).toBe('ambiguous');
  });

  it('no line for the path is unlisted', () => {
    expect(fileVerdict('✓ python/requirements.txt (1 B)', W).status).toBe('unlisted');
  });
});
