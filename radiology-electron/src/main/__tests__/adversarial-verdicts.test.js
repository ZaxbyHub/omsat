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

const { fileVerdict, expectRejected, runVerifyScript } = require(path.join(APP_DIR, 'scripts', 'adversarial-test.js'));

// Every tracked asset the verifier declares, read at HEAD.
const TRACKED_ASSET_ROOTS = [
  'data',
  'python/inference_worker.py',
  'python/requirements.txt',
  'python/test_inference.py',
  // ATTACK 12 reads the worker integrity pin from main's source.
  'src/main/index.ts',
];
// inject-worker-hash.js supplies the pin pattern adversarial-test.js uses.
const SCRIPTS_UNDER_TEST = [
  'scripts/adversarial-test.js',
  'scripts/verify-backend-assets.js',
  'scripts/inject-worker-hash.js',
];
const OPENVINO_BIN = 'data/models/medasr-openvino/openvino_model.bin';

// Attacks that must run (never skip) on the isolated copy. ATTACK 4 needs a
// symlink, which Windows refuses without developer mode, so it may skip.
const MAY_SKIP = new Set(['ATTACK 4: Symlink to non-existent target']);

// Files the verifier must list as verified on a clean copy: the attacks plant
// over these, so a verifier that rejected them anyway would "block" every
// attack for the wrong reason.
const BASELINE_VERIFIED = [
  'python/inference_worker.py',
  'python/requirements.txt',
  'data/vocabulary/abbreviations.json',
  'data/models/medasr-openvino/openvino_model.xml',
];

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
  // The app directory is nested one level down so ATTACK 11 (runs the
  // verifier from ..) stays inside this test's own temp root.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adversarial-verdicts-'));
  tmpRoots.push(root);
  const app = path.join(root, 'app');

  const listed = git(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...TRACKED_ASSET_ROOTS])
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  expect(listed).toContain('python/inference_worker.py');
  expect(listed).toContain('data/vocabulary/abbreviations.json');
  expect(listed).toContain('src/main/index.ts');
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

function runVerifier(app) {
  const r = spawnSync(process.execPath, [path.join(app, 'scripts', 'verify-backend-assets.js')], {
    cwd: app,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.error) throw r.error;
  return r.stdout + r.stderr;
}

function baselineVerdicts(app) {
  const output = runVerifier(app);
  return Object.fromEntries(BASELINE_VERIFIED.map((rel) => [rel, fileVerdict(output, rel).status]));
}

function patchVerifyFile(app, body) {
  const verifier = path.join(app, 'scripts', 'verify-backend-assets.js');
  const src = fs.readFileSync(verifier, 'utf8');
  const anchor = 'function verifyFile(fileSpec, category) {';
  expect(src).toContain(anchor);
  fs.writeFileSync(verifier, src.replace(anchor, `${anchor}
  ${body}`));
}

const ALL_VERIFIED = Object.fromEntries(BASELINE_VERIFIED.map((rel) => [rel, 'verified']));

describe('adversarial asset suite verdicts (issue #75)', () => {
  it('the verifier lists the attacked files as verified on a clean copy', { timeout: 120_000 }, () => {
    const app = makeIsolatedTree();
    expect(baselineVerdicts(app)).toEqual(ALL_VERIFIED);
  });

  it('a verifier that rejects everything fails the baseline', { timeout: 120_000 }, () => {
    const app = makeIsolatedTree();
    patchVerifyFile(
      app,
      "return { success: false, path: fileSpec.path, category: category.name, critical: category.critical, error: 'rejected by mutant' };",
    );
    const verdicts = baselineVerdicts(app);
    for (const rel of BASELINE_VERIFIED) expect(verdicts[rel], rel).toBe('rejected');
  });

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
    expect(fs.lstatSync(path.join(app, 'python', 'requirements.txt')).isFile()).toBe(true);
    expect(fs.statSync(path.join(app, OPENVINO_BIN)).size).toBe(200 * 1024);
  });

  it('a verifier that accepts everything turns the attacks red', { timeout: 300_000 }, () => {
    const app = makeIsolatedTree();
    // Every declared file is reported verified, whatever its content.
    patchVerifyFile(app, "return { success: true, path: fileSpec.path, category: category.name, size: '1 B' };");

    const { status, results } = runSuite(app);
    const byName = Object.fromEntries(results.map((r) => [r.name.split(':')[0], r.status]));
    for (const attack of [
      'ATTACK 1', 'ATTACK 2', 'ATTACK 3', 'ATTACK 5', 'ATTACK 7', 'ATTACK 8',
      'ATTACK 9', 'ATTACK 10', 'ATTACK 11', 'ATTACK 13',
    ]) {
      expect(byName[attack], attack).toBe('failed');
    }
    // The symlink attack runs wherever the host can create a symlink, and a
    // skip must name a host-support error.
    const symlink = results.find((r) => r.name.startsWith('ATTACK 4'));
    if (symlink.status === 'skipped') {
      expect(symlink.message).toMatch(/\((EPERM|EACCES|ENOSYS|ENOTSUP|EOPNOTSUPP)\)/);
    } else {
      expect(symlink.status).toBe('failed');
    }
    expect(status).toBe(1);
  });

  it('a stale worker integrity pin turns ATTACK 12 red', { timeout: 300_000 }, () => {
    const app = makeIsolatedTree();
    const indexTs = path.join(app, 'src', 'main', 'index.ts');
    const src = fs.readFileSync(indexTs, 'utf8');
    const pinned = /(const EXPECTED_PYTHON_WORKER_HASH\s*=\s*")[0-9a-f]{64}(";)/;
    expect(src).toMatch(pinned);
    fs.writeFileSync(indexTs, src.replace(pinned, `$1${'0'.repeat(64)}$2`));

    const { status, results } = runSuite(app);
    const attack12 = results.find((r) => r.name.startsWith('ATTACK 12'));
    expect(attack12.status).toBe('failed');
    expect(status).toBe(1);
  });

  // The pin refuses nothing unless main enforces it at spawn: removing the
  // verify call, or the abort in the invalid-script branch, must turn
  // ATTACK 12 red even though the pin itself is still correct.
  it.each([
    ['the spawn no longer verifies the worker', (src) =>
      src.replace('await verifyWorkerScriptIntegrity(scriptPath);', 'true;')],
    ['the invalid-script branch no longer aborts', (src) => {
      const opener = 'if (!isScriptValid) {';
      const start = src.indexOf(opener);
      const ret = src.indexOf('return;', start);
      return src.slice(0, ret) + '/* no abort */' + src.slice(ret + 'return;'.length);
    }],
    ['the abort is commented out', (src) => {
      const start = src.indexOf('if (!isScriptValid) {');
      const ret = src.indexOf('return;', start);
      return src.slice(0, ret) + '// return;' + src.slice(ret + 'return;'.length);
    }],
    ['the verify call is commented out', (src) =>
      src.replace(
        'const isScriptValid = await verifyWorkerScriptIntegrity(scriptPath);',
        'const isScriptValid = true; // const isScriptValid = await verifyWorkerScriptIntegrity(scriptPath);',
      )],
    ['the abort only runs inside if (false) { }', (src) => {
      const start = src.indexOf('if (!isScriptValid) {');
      const ret = src.indexOf('return;', start);
      return src.slice(0, ret) + 'if (false) { return; }' + src.slice(ret + 'return;'.length);
    }],
    ['the abort is guarded by an unbraced if (false)', (src) => {
      const start = src.indexOf('if (!isScriptValid) {');
      const ret = src.indexOf('return;', start);
      return src.slice(0, ret) + 'if (false) return;' + src.slice(ret + 'return;'.length);
    }],
    ['the mismatch return only runs inside if (false) { }', (src) => {
      const start = src.indexOf('if (hash !== EXPECTED_PYTHON_WORKER_HASH) {');
      const ret = src.indexOf('return false;', start);
      return src.slice(0, ret) + 'if (false) { return false; }' + src.slice(ret + 'return false;'.length);
    }],
    ['the hash comparison is removed', (src) =>
      src.replace('if (hash !== EXPECTED_PYTHON_WORKER_HASH) {', 'if (false) {')],
    ['a hash mismatch is accepted', (src) => {
      const start = src.indexOf('if (hash !== EXPECTED_PYTHON_WORKER_HASH) {');
      const ret = src.indexOf('return false;', start);
      return src.slice(0, ret) + 'return true;' + src.slice(ret + 'return false;'.length);
    }],
  ])('ATTACK 12 is red when %s', { timeout: 300_000 }, (_label, mutate) => {
    const app = makeIsolatedTree();
    const indexTs = path.join(app, 'src', 'main', 'index.ts');
    const src = fs.readFileSync(indexTs, 'utf8');
    const mutated = mutate(src);
    expect(mutated).not.toBe(src);
    fs.writeFileSync(indexTs, mutated);

    const { status, results } = runSuite(app);
    const attack12 = results.find((r) => r.name.startsWith('ATTACK 12'));
    expect(attack12.status).toBe('failed');
    expect(attack12.message).toMatch(/does not enforce the worker pin/);
    expect(status).toBe(1);
  });

  it('a declared asset path outside the app turns ATTACK 6 red', { timeout: 300_000 }, () => {
    const app = makeIsolatedTree();
    const verifier = path.join(app, 'scripts', 'verify-backend-assets.js');
    const src = fs.readFileSync(verifier, 'utf8');
    const anchor = "{ path: 'python/requirements.txt', type: 'requirements' }";
    expect(src).toContain(anchor);
    fs.writeFileSync(verifier, src.replace(anchor, `${anchor},\n      { path: 'python/../../escape.txt', type: 'requirements' }`));

    const { status, results } = runSuite(app);
    const attack6 = results.find((r) => r.name.startsWith('ATTACK 6'));
    expect(attack6.status).toBe('failed');
    expect(attack6.message).toContain('python/../../escape.txt');
    expect(status).toBe(1);
  });

  it('an absolute declared asset path turns ATTACK 6 red', { timeout: 300_000 }, () => {
    const app = makeIsolatedTree();
    const verifier = path.join(app, 'scripts', 'verify-backend-assets.js');
    const src = fs.readFileSync(verifier, 'utf8');
    const anchor = "{ path: 'python/requirements.txt', type: 'requirements' }";
    const outside = path.join(path.dirname(app), 'outside.txt').replace(/\\/g, '/');
    fs.writeFileSync(verifier, src.replace(anchor, `${anchor},\n      { path: ${JSON.stringify(outside)}, type: 'requirements' }`));

    const { results } = runSuite(app);
    const attack6 = results.find((r) => r.name.startsWith('ATTACK 6'));
    expect(attack6.status).toBe('failed');
    expect(attack6.message).toContain(outside);
  });

  it('a CRLF working copy of the worker still matches the pin (ATTACK 12 normalizes)', { timeout: 300_000 }, () => {
    // git show gives LF bytes; a Windows checkout has CRLF. main hashes the
    // LF-normalized text, so ATTACK 12 must too.
    const app = makeIsolatedTree();
    const worker = path.join(app, 'python', 'inference_worker.py');
    const lf = fs.readFileSync(worker, 'utf8').replace(/\r\n/g, '\n');
    fs.writeFileSync(worker, lf.replace(/\n/g, '\r\n'));

    const { results } = runSuite(app);
    const attack12 = results.find((r) => r.name.startsWith('ATTACK 12'));
    expect(attack12.status, attack12.message).toBe('passed');
  });

  it('a rejection for the wrong reason does not block ATTACKs 9 and 11', { timeout: 300_000 }, () => {
    // Every file rejected, but never as "File not found": the missing-file
    // and wrong-directory attacks must not count that as their block.
    const app = makeIsolatedTree();
    patchVerifyFile(
      app,
      "return { success: false, path: fileSpec.path, category: category.name, critical: category.critical, error: 'rejected by mutant' };",
    );
    const { results } = runSuite(app);
    const byName = Object.fromEntries(results.map((r) => [r.name.split(':')[0], r.status]));
    expect(byName['ATTACK 9']).toBe('failed');
    expect(byName['ATTACK 11']).toBe('failed');
  });

  it('a verifier that prints rejections but exits 0 blocks nothing', { timeout: 300_000 }, () => {
    const app = makeIsolatedTree();
    const verifier = path.join(app, 'scripts', 'verify-backend-assets.js');
    const src = fs.readFileSync(verifier, 'utf8');
    const shebang = '#!/usr/bin/env node\n';
    const body = src.replace(/\r\n/g, '\n');
    expect(body.startsWith(shebang)).toBe(true);
    const forceZero =
      'const __exit = process.exit.bind(process); process.exit = () => __exit(0);\n' +
      "process.on('exit', () => { process.exitCode = 0; });\n";
    fs.writeFileSync(verifier, shebang + forceZero + body.slice(shebang.length));

    const { status, results } = runSuite(app);
    const byName = Object.fromEntries(results.map((r) => [r.name.split(':')[0], r.status]));
    for (const attack of ['ATTACK 1', 'ATTACK 2', 'ATTACK 3', 'ATTACK 5', 'ATTACK 9', 'ATTACK 10', 'ATTACK 11', 'ATTACK 13']) {
      expect(byName[attack], attack).toBe('failed');
    }
    // Failed for the right reason: the verifier still printed its rejection
    // line, and only the exit status was wrong.
    const attack1 = results.find((r) => r.name.startsWith('ATTACK 1:'));
    expect(attack1.message).toMatch(/is "rejected" with exit 0/);
    expect(status).toBe(1);
  });

  it('a second run in one process restores only what it backed up itself', { timeout: 600_000 }, () => {
    // Run 1 backs up python/requirements.txt (ATTACKs 4 and 5). It is then
    // deleted, so run 2 cannot back it up (both attacks report a dirty
    // tree); a backup left over from run 1 would bring the file back at
    // run 2's cleanup.
    const app = makeIsolatedTree();
    const driver = path.join(path.dirname(app), 'two-runs.js');
    const req = 'python/requirements.txt';
    fs.writeFileSync(
      driver,
      [
        "const fs = require('fs');",
        "const a = require('./app/scripts/adversarial-test.js');",
        'const first = a.runAllAttacks();',
        `fs.unlinkSync(${JSON.stringify(req)});`,
        'const second = a.runAllAttacks();',
        'console.log(JSON.stringify({',
        "  first5: first.find((r) => r.name.startsWith('ATTACK 5')).status,",
        "  second5: second.find((r) => r.name.startsWith('ATTACK 5')).status,",
        `  present: fs.existsSync(${JSON.stringify(req)}),`,
        '}));',
      ].join('\n'),
    );
    const r = spawnSync(process.execPath, [driver], { cwd: app, encoding: 'utf8', timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    if (r.error) throw r.error;
    const last = r.stdout.trim().split(/\r?\n/).pop();
    expect(JSON.parse(last)).toEqual({ first5: 'passed', second5: 'failed', present: false });
  });

  it('a verifier killed by its timeout is never read as a rejection', { timeout: 60_000 }, () => {
    const result = runVerifyScript(APP_DIR, { timeout: 1 });
    expect(result.spawnFailure).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.killed).toBeTruthy();
    // Even with a rejection line in its partial output, no exit 1 means no block.
    const withLine = { ...result, output: '✗ python/inference_worker.py: File not found' };
    expect(expectRejected(withLine, 'python/inference_worker.py', 'killed').passed).toBe(false);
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
