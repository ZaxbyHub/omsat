/**
 * verify-gates.test.js — acceptance gates for the fail-closed verification
 * chain (issue #19 / F-102, F-107, F-108, F-109, F-110, F-116, F-117, F-119,
 * F-128, F-092).
 *
 * These tests pin the honest behavior of the build/verification tooling:
 * the integrity pin check mode, the platform-honest asset gate, the
 * hash-enforced model verification, the DLL fail-closed gate, the runtime
 * verifier's truthful failure reporting, the build chain order, and the
 * security scripts' spawn-failure discrimination.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);

// vitest's transform does not provide a reliable __dirname; the frozen C12
// driver (and npm scripts) run vitest from radiology-electron/, so derive the
// app root from the working directory and fail loudly if it is wrong.
const APP_DIR = process.cwd();
const REPO_ROOT = path.resolve(APP_DIR, '..');
if (!fs.existsSync(path.join(APP_DIR, 'scripts', 'verify-backend-assets.js'))) {
  throw new Error(`verify-gates.test.js must run from radiology-electron/ (cwd=${APP_DIR})`);
}

const vba = require(path.join(APP_DIR, 'scripts', 'verify-backend-assets.js'));
const fa = require(path.join(APP_DIR, 'scripts', 'fetch-assets.js'));
const dllVerify = require(path.join(APP_DIR, 'scripts', 'dll-manifest-verify.js'));
const adversarial = require(path.join(APP_DIR, 'scripts', 'adversarial-test.js'));

const PYTHON = process.platform === 'win32' ? 'python' : 'python3';

const tmpDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-gates-'));
  tmpDirs.push(dir);
  return dir;
}

let savedCwd = null;
afterEach(() => {
  if (savedCwd) {
    process.chdir(savedCwd);
    savedCwd = null;
  }
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe('worker integrity pin (F-102)', () => {
  // test_stale_pin_detected_by_check_mode: a one-byte-tampered worker file in
  // a temp mirror must make `inject-worker-hash.js --check` exit 1 WITHOUT
  // writing (byte-snapshot guard), and the intact mirror must pass.
  it('test_stale_pin_detected_by_check_mode', { timeout: 120_000 }, () => {
    const mirror = makeTempDir();
    fs.mkdirSync(path.join(mirror, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(mirror, 'python'), { recursive: true });
    fs.mkdirSync(path.join(mirror, 'src', 'main'), { recursive: true });
    fs.copyFileSync(
      path.join(APP_DIR, 'scripts', 'inject-worker-hash.js'),
      path.join(mirror, 'scripts', 'inject-worker-hash.js'),
    );
    fs.copyFileSync(
      path.join(APP_DIR, 'python', 'inference_worker.py'),
      path.join(mirror, 'python', 'inference_worker.py'),
    );
    const indexSrc = fs.readFileSync(path.join(APP_DIR, 'src', 'main', 'index.ts'), 'utf8');
    fs.writeFileSync(path.join(mirror, 'src', 'main', 'index.ts'), indexSrc);

    const run = (cwd) =>
      spawnSync(process.execPath, [path.join(mirror, 'scripts', 'inject-worker-hash.js'), '--check'], {
        cwd,
        encoding: 'utf8',
      });

    // Intact mirror: the committed pin matches -> exit 0.
    const good = run(mirror);
    expect(good.status).toBe(0);

    // Tamper one byte -> check must fail WITHOUT rewriting anything.
    const indexBefore = fs.readFileSync(path.join(mirror, 'src', 'main', 'index.ts'), 'utf8');
    const workerPath = path.join(mirror, 'python', 'inference_worker.py');
    const workerBytes = fs.readFileSync(workerPath);
    workerBytes[0] = workerBytes[0] === 0x23 ? 0x24 : 0x23; // flip first byte
    fs.writeFileSync(workerPath, workerBytes);

    const bad = run(mirror);
    expect(bad.status).toBe(1);
    const indexAfter = fs.readFileSync(path.join(mirror, 'src', 'main', 'index.ts'), 'utf8');
    expect(indexAfter).toBe(indexBefore); // check mode never writes
  });

  it('the committed pin in index.ts equals the LF-normalized worker hash', () => {
    const { createHash } = require('node:crypto');
    const idx = fs.readFileSync(path.join(APP_DIR, 'src', 'main', 'index.ts'), 'utf8');
    const pin = idx.match(/const EXPECTED_PYTHON_WORKER_HASH\s*=\s*"([0-9a-f]+)";/)[1];
    const normalized = fs
      .readFileSync(path.join(APP_DIR, 'python', 'inference_worker.py'))
      .toString('utf8')
      .replace(/\r\n/g, '\n');
    const actual = createHash('sha256').update(normalized).digest('hex');
    expect(pin).toBe(actual);
  });
});

describe('asset gate (F-107, F-119)', () => {
  it('test_platform_path_guard_selects_bin_on_posix', () => {
    expect(vba.pythonRuntimePath('win32')).toBe('python-runtime/Scripts/python.exe');
    expect(vba.pythonRuntimePath('linux')).toBe('python-runtime/bin/python3');
    expect(vba.pythonRuntimePath('darwin')).toBe('python-runtime/bin/python3');
  });

  it('build:installer and build:win chain bundle-python before verify-assets', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
    for (const script of ['build:installer', 'build:win']) {
      const chain = pkg.scripts[script];
      expect(chain, `${script} must exist`).toBeTruthy();
      const iHash = chain.indexOf('inject-worker-hash');
      const iBundle = chain.indexOf('bundle-python');
      const iVerify = chain.indexOf('verify-assets');
      const iBuild = chain.indexOf('npm run build');
      expect(iHash).toBeGreaterThanOrEqual(0);
      expect(iBundle).toBeGreaterThan(iHash);
      expect(iVerify).toBeGreaterThan(iBundle);
      expect(iBuild).toBeGreaterThan(iVerify);
    }
  });

  it('every packaging chain restamps the worker pin (inject-worker-hash) before build', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
    for (const script of ['build:installer', 'build:win', 'build:mac', 'build:linux']) {
      const chain = pkg.scripts[script];
      expect(chain, `${script} must exist`).toBeTruthy();
      const iHash = chain.indexOf('inject-worker-hash');
      const iVerify = chain.indexOf('verify-assets');
      const iBuild = chain.indexOf('npm run build');
      expect(iHash, `${script} must restamp the pin explicitly`).toBeGreaterThanOrEqual(0);
      // PRR-A4: the asset gate itself is part of the restamp-then-verify
      // contract — every chain must verify assets between restamp and build.
      expect(iVerify, `${script} must verify assets explicitly`).toBeGreaterThan(iHash);
      expect(iBuild, `${script} must build only after verification`).toBeGreaterThan(iVerify);
    }
    // The bare build script is the CI compile smoke (issue #22): no prebuild
    // hook may gate it (verify-assets cannot pass on a fresh clone), and it
    // must stay a pure electron-vite build.
    expect(pkg.scripts.prebuild).toBeUndefined();
    expect(pkg.scripts.build).toBe('electron-vite build');
  });

  it('verifyFileSha256 accepts correct hash, rejects flip and malformed hash', () => {
    const dir = makeTempDir();
    const fixture = path.join(dir, 'fixture.bin');
    fs.writeFileSync(fixture, 'gate fixture bytes');
    const { createHash } = require('node:crypto');
    const good = createHash('sha256').update('gate fixture bytes').digest('hex');
    expect(vba.verifyFileSha256(fixture, good)).toBe(true);
    fs.writeFileSync(fixture, 'gate fixture bytes'.replace('g', 'G'));
    expect(vba.verifyFileSha256(fixture, good)).toBe(false);
    expect(vba.verifyFileSha256(fixture, 'PLACEHOLDER')).toBe(false);
    expect(vba.verifyFileSha256(path.join(dir, 'missing.bin'), good)).toBe(false);
  });

  // Gate-path wiring: verifyFile must actually consult KNOWN_MODEL_HASHES so a
  // tampered declared asset fails validation (positive control included).
  // The fixture's expected hash is computed from the bytes actually checked
  // out and wired into the table for the duration of the test: git may hand
  // this text asset out as CRLF (Windows autocrlf) or LF (Linux), so a hash
  // recorded from one checkout's line endings cannot match the other's.
  it('verifyFile fails a hash-tampered declared asset and passes the intact one', () => {
    const { createHash } = require('node:crypto');
    const mirror = makeTempDir();
    const declaredDir = path.join(mirror, 'data', 'vocabulary');
    fs.mkdirSync(declaredDir, { recursive: true });
    const relPath = 'data/vocabulary/radlex-core.json';
    const source = path.join(APP_DIR, relPath);
    const mirrored = path.join(mirror, relPath);

    const category = { name: 'Vocabulary Files', critical: true };
    const fileSpec = { path: relPath, type: 'json' };

    savedCwd = process.cwd();
    process.chdir(mirror);

    fs.copyFileSync(source, mirrored);
    const checkoutBytes = fs.readFileSync(mirrored);
    const wiredHash = createHash('sha256').update(checkoutBytes).digest('hex');
    const savedKnown = vba.KNOWN_MODEL_HASHES[relPath];
    vba.KNOWN_MODEL_HASHES[relPath] = wiredHash;
    try {
      const intact = vba.verifyFile(fileSpec, category);
      expect(intact.success).toBe(true);

      // Value-preserving tamper: stays valid JSON so the hash check (not the
      // JSON structure check) is what fails.
      const text = fs.readFileSync(mirrored, 'utf8');
      fs.writeFileSync(mirrored, text.replace('"version": "1.0"', '"version": "9.9"'));
      expect(fs.readFileSync(mirrored, 'utf8')).not.toBe(text);
      const tampered = vba.verifyFile(fileSpec, category);
      expect(tampered.success).toBe(false);
      expect(tampered.error).toMatch(/SHA256/i);
    } finally {
      if (savedKnown === undefined) {
        delete vba.KNOWN_MODEL_HASHES[relPath];
      } else {
        vba.KNOWN_MODEL_HASHES[relPath] = savedKnown;
      }
    }
  });

  // Release builds ship the sherpa-onnx engine only: the OpenVINO weights have
  // no public non-gated source. Absent is a warning, never a build failure;
  // present must still be hash-verified; sherpa assets stay required.
  describe('OpenVINO weights are optional, sherpa assets are required', () => {
    const OV_BIN = 'data/models/medasr-openvino/openvino_model.bin';
    const SHERPA_ONNX = 'data/models/medasr-onnx/model.int8.onnx';
    const specIn = (categoryKey, relPath) => {
      const category = vba.ASSET_CATEGORIES[categoryKey];
      const spec = (category.files || []).concat(category.patterns || []).find((f) => f.path === relPath);
      expect(spec, relPath + ' must be declared in ' + categoryKey).toBeTruthy();
      return { spec, category };
    };
    const inEmptyMirror = () => {
      const mirror = makeTempDir();
      savedCwd = process.cwd();
      process.chdir(mirror);
      return mirror;
    };

    it('a missing openvino_model.bin is a non-critical warning naming the unavailable fallback engine', () => {
      inEmptyMirror();
      const { spec, category } = specIn('models_critical', OV_BIN);
      const r = vba.verifyFile(spec, category);
      expect(r.success).toBe(false);
      expect(r.critical).toBe(false);
      expect(r.error).toMatch(/OpenVINO fallback engine is unavailable/);
    });

    it('a present openvino_model.bin with the wrong hash is still CRITICAL', () => {
      const mirror = inEmptyMirror();
      const target = path.join(mirror, OV_BIN);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.alloc(200 * 1024, 7)); // above the size floor
      const { spec, category } = specIn('models_critical', OV_BIN);
      const r = vba.verifyFile(spec, category);
      expect(r.success).toBe(false);
      expect(r.critical).toBe(true);
      expect(r.error).toMatch(/SHA256/i);
    });

    it('a present openvino_model.bin matching its manifest hash verifies', () => {
      const { createHash } = require('node:crypto');
      const mirror = inEmptyMirror();
      const target = path.join(mirror, OV_BIN);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const bytes = Buffer.alloc(200 * 1024, 7);
      fs.writeFileSync(target, bytes);
      const saved = vba.KNOWN_MODEL_HASHES[OV_BIN];
      vba.KNOWN_MODEL_HASHES[OV_BIN] = createHash('sha256').update(bytes).digest('hex');
      try {
        const { spec, category } = specIn('models_critical', OV_BIN);
        expect(vba.verifyFile(spec, category).success).toBe(true);
      } finally {
        vba.KNOWN_MODEL_HASHES[OV_BIN] = saved;
      }
    });

    it('a directory or too-small file at the optional path is not downgraded to a warning', () => {
      const mirror = inEmptyMirror();
      const target = path.join(mirror, OV_BIN);
      const { spec, category } = specIn('models_critical', OV_BIN);
      fs.mkdirSync(target, { recursive: true }); // directory masquerading as the file
      const asDir = vba.verifyFile(spec, category);
      expect(asDir.critical).toBe(true);
      fs.rmdirSync(target);
      fs.writeFileSync(target, 'tiny');
      const tiny = vba.verifyFile(spec, category);
      expect(tiny.success).toBe(false);
      expect(tiny.critical).toBe(true);
    });

    it('a missing model.int8.onnx (sherpa weights) is CRITICAL', () => {
      inEmptyMirror();
      const { spec, category } = specIn('models_sherpa_critical', SHERPA_ONNX);
      const r = vba.verifyFile(spec, category);
      expect(r.success).toBe(false);
      expect(r.critical).toBe(true);
      expect(r.error).toMatch(/File not found/);
    });
  });

  it('KNOWN_MODEL_HASHES is a subset of the golden manifest with equal hashes', () => {
    const golden = fs.readFileSync(path.join(REPO_ROOT, 'models', 'MODEL_MANIFEST.md'), 'utf8');
    const rows = new Map(
      [...golden.matchAll(/^\| `([^`]+)` \| [^|]+ \| ([0-9a-f]{64}) \|/gm)].map((m) => [m[1], m[2]]),
    );
    expect(rows.size).toBeGreaterThanOrEqual(5);
    for (const [relPath, hash] of Object.entries(vba.KNOWN_MODEL_HASHES)) {
      const name = path.basename(relPath);
      expect(rows.get(name), `${name} must have a golden row`).toBeTruthy();
      expect(rows.get(name)).toBe(hash);
    }
  });

  it('FETCHABLE_ASSETS is a subset of the golden manifest with equal hashes', () => {
    // The fetch-assets mirror must never drift from the golden rows it
    // claims to verify against (issue #61): every fetchable asset needs a
    // manifest row carrying the identical hash.
    const golden = fs.readFileSync(path.join(REPO_ROOT, 'models', 'MODEL_MANIFEST.md'), 'utf8');
    const rows = new Map(
      [...golden.matchAll(/^\| `([^`]+)` \| [^|]+ \| ([0-9a-f]{64}) \|/gm)].map((m) => [m[1], m[2]]),
    );
    expect(fa.FETCHABLE_ASSETS.length).toBeGreaterThanOrEqual(2);
    for (const asset of fa.FETCHABLE_ASSETS) {
      const name = path.basename(asset.path);
      expect(rows.get(name), `${name} must have a golden row`).toBeTruthy();
      expect(rows.get(name)).toBe(asset.sha256);
    }
  });

  it('every fetched-at-build manifest row is in both mirrors (reverse direction)', () => {
    // The subset checks above cannot see a mirror entry being DELETED: a
    // golden row recorded as "fetched at build" must stay fetchable and
    // hash-enforced by the release gate.
    const golden = fs.readFileSync(path.join(REPO_ROOT, 'models', 'MODEL_MANIFEST.md'), 'utf8');
    const fetched = [...golden.matchAll(/^\| `([^`]+)` \| fetched at build \| ([0-9a-f]{64}) \|/gm)].map((m) => [m[1], m[2]]);
    expect(fetched.map(([n]) => n).sort()).toEqual(['model.int8.onnx', 'openvino_model.bin']);
    const fetchable = new Map(fa.FETCHABLE_ASSETS.map((a) => [path.basename(a.path), a.sha256]));
    const known = new Map(Object.entries(vba.KNOWN_MODEL_HASHES).map(([p, h]) => [path.basename(p), h]));
    for (const [name, hash] of fetched) {
      expect(fetchable.get(name), `${name} must be in FETCHABLE_ASSETS`).toBe(hash);
      expect(known.get(name), `${name} must be in KNOWN_MODEL_HASHES`).toBe(hash);
    }
  });
});

describe('DLL gate (F-108)', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(APP_DIR, 'scripts', 'dll-manifest.json'), 'utf8'),
  );

  it('the committed manifest carries real 64-hex entries', () => {
    const entries = Object.entries(manifest.dlls);
    expect(entries.length).toBeGreaterThanOrEqual(4);
    for (const [name, entry] of entries) {
      expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(name.toLowerCase().endsWith('.dll')).toBe(true);
    }
  });

  it('verifyDll rejects placeholder and unknown entries, accepts correct hash', () => {
    const dir = makeTempDir();
    const fixture = path.join(dir, 'fixture.dll');
    fs.writeFileSync(fixture, 'MZ fake dll fixture');
    const { createHash } = require('node:crypto');
    const good = createHash('sha256').update('MZ fake dll fixture').digest('hex');

    expect(dllVerify.verifyDll(fixture, 'fixture.dll', { dlls: { 'fixture.dll': { hash: 'PLACEHOLDER_HASH' } } }).length).toBeGreaterThan(0);
    expect(dllVerify.verifyDll(fixture, 'fixture.dll', { dlls: {} }).length).toBeGreaterThan(0);
    expect(dllVerify.verifyDll(fixture, 'fixture.dll', { dlls: { 'fixture.dll': { hash: good } } })).toEqual([]);
  });

  it('loadDllManifest rejects an empty (degenerate) answer key', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'dll-manifest.json'), JSON.stringify({ dlls: {} }));
    expect(() => dllVerify.loadDllManifest(dir)).toThrow(/zero dll entries/);
  });

  it('verifyAllDlls fails closed on missing listed DLLs and extra unknown DLLs', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'known.dll'), 'known');
    const { createHash } = require('node:crypto');
    const manifestFixture = {
      dlls: {
        'known.dll': { hash: createHash('sha256').update('known').digest('hex') },
        'absent.dll': { hash: 'a'.repeat(64) },
      },
    };
    const errors = dllVerify.verifyAllDlls(dir, manifestFixture);
    expect(errors.some((e) => e.includes('absent.dll'))).toBe(true);
    fs.writeFileSync(path.join(dir, 'stranger.dll'), 'unknown');
    const errors2 = dllVerify.verifyAllDlls(dir, manifestFixture);
    expect(errors2.some((e) => e.includes('stranger.dll'))).toBe(true);
  });
});

describe('runtime verifier honesty (F-109, F-110, F-128)', () => {
  // Each test drives scripts/verify_runtime.py in-process via an inline python
  // probe (module import + monkeypatch), mirroring the frozen C7 contract.
  function runProbe(probeBody) {
    return spawnSync(PYTHON, ['-c', probeBody], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
  }

  it('test_runtime_import_failure_fails', { timeout: 120_000 }, () => {
    const probe = `
import sys
from pathlib import Path
sys.path.insert(0, "scripts")
import verify_runtime as vr

class FakeFailed:
    returncode = 1
    stdout = ""
    stderr = "ModuleNotFoundError: No module named 'sherpa_onnx'"

vr.subprocess.run = lambda *a, **k: FakeFailed()
vr.get_python_exe = lambda runtime_dir: Path(sys.executable)
result = vr.verify_imports(Path("."))
assert result is False, f"verify_imports returned {result!r} under failing imports"
print("RUNTIME_IMPORT_FAIL_OK")
`;
    const r = runProbe(probe);
    expect(r.stdout).toContain('RUNTIME_IMPORT_FAIL_OK');
    expect(r.status).toBe(0);
  });

  it('test_runtime_artifact_reflects_failure', { timeout: 120_000 }, () => {
    const probe = `
import sys, tempfile
from pathlib import Path
sys.path.insert(0, "scripts")
import verify_runtime as vr

with tempfile.TemporaryDirectory() as td:
    tmp = Path(td)
    (tmp / "placeholder.txt").write_bytes(b"placeholder")
    failing = {
        "directory_exists": True, "executable_ok": False, "dlls_ok": False,
        "site_packages_ok": False, "imports_ok": False, "structure_ok": False,
        "manifest_path": None,
    }
    manifest = vr.generate_manifest(tmp, failing)
    summary = manifest.get("summary", {})
    assert not summary.get("required_dlls_found"), "artifact certified DLLs found"
    assert not summary.get("required_packages_found"), "artifact certified packages found"
    assert not summary.get("imports_ok"), "artifact certified imports ok"
print("RUNTIME_ARTIFACT_OK")
`;
    const r = runProbe(probe);
    expect(r.stdout).toContain('RUNTIME_ARTIFACT_OK');
    expect(r.status).toBe(0);
  });

  it('verify_runtime.py and verify_models.py self-tests pass', { timeout: 180_000 }, () => {
    for (const script of ['verify_runtime.py', 'verify_models.py']) {
      const r = spawnSync(PYTHON, [path.join(REPO_ROOT, 'scripts', script), '--self-test'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 120000,
      });
      expect(r.status, `${script} --self-test failed:\n${r.stdout}\n${r.stderr}`).toBe(0);
    }
  });

  it('verify_runtime.py checks sherpa_onnx (the primary backend)', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'verify_runtime.py'), 'utf8');
    const occurrences = src.match(/sherpa_onnx/g) || [];
    expect(occurrences.length).toBeGreaterThanOrEqual(3);
  });
});

describe('model verifier compare semantics (F-116)', () => {
  it('check_against_golden rejects mismatch, missing, and zero-byte files', { timeout: 120_000 }, () => {
    const probe = `
import hashlib, sys, tempfile
from pathlib import Path
sys.path.insert(0, "scripts")
import verify_models as vm

with tempfile.TemporaryDirectory() as td:
    tmp = Path(td)
    payload = b"model weights fixture"
    good = tmp / "good.bin"
    good.write_bytes(payload)
    good_hash = hashlib.sha256(payload).hexdigest()
    ok, _ = vm.check_against_golden(good, good_hash)
    assert ok, "matching hash rejected"
    bad = tmp / "bad.bin"
    bad.write_bytes(b"x" + payload[1:])
    ok, _ = vm.check_against_golden(bad, good_hash)
    assert not ok, "mismatched hash accepted"
    ok, _ = vm.check_against_golden(tmp / "absent.bin", good_hash)
    assert not ok, "missing file accepted"
    empty = tmp / "empty.bin"
    empty.write_bytes(b"")
    ok, _ = vm.check_against_golden(empty, hashlib.sha256(b"").hexdigest())
    assert not ok, "zero-byte file accepted despite correct hash"
for model in ("medasr-onnx", "medasr-openvino"):
    assert model in vm.EXPECTED_MODELS, f"EXPECTED_MODELS missing {model}"
print("MODELS_CHECK_OK")
`;
    const r = spawnSync(PYTHON, ['-c', probe], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60000 });
    expect(r.stdout).toContain('MODELS_CHECK_OK');
    expect(r.status).toBe(0);
  });
});

describe('security scripts honesty (F-117)', () => {
  it('security-test-startup.js has no literal results.push(true) and fresh anchors', () => {
    const src = fs.readFileSync(path.join(APP_DIR, 'scripts', 'security-test-startup.js'), 'utf8');
    expect(src).not.toMatch(/results\.push\(true\)/);
    expect(src).not.toContain('lines 198-207');
  });

  it('runVerifyScript distinguishes spawn failure from a real failed run', { timeout: 60_000 }, () => {
    const r = adversarial.runVerifyScript(path.join(os.tmpdir(), 'definitely-missing-dir-1932'));
    expect(r.spawnFailure).toBe(true);
    expect(r.exitCode).toBeNull();
  });

  it('ATTACK 11 sees a diagnostic-carrying failure from the wrong directory', { timeout: 60_000 }, () => {
    const dir = makeTempDir();
    const r = adversarial.runVerifyScript(dir);
    expect(r.spawnFailure).toBe(false);
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain('VERIFICATION FAILED');
  });

  it('test-traversal.js exits 0 with real assertions', { timeout: 60_000 }, () => {
    const r = spawnSync(process.execPath, [path.join(APP_DIR, 'scripts', 'test-traversal.js')], {
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(r.status).toBe(0);
  });
});

describe('reproducible offline build gates (issue #20)', () => {
  // test_empty_hash_rejected: an empty or truncated worker-hash pin is
  // corrupt state - the gate must reject it and never treat it as a silent
  // restamp trigger.
  it('test_empty_hash_rejected', () => {
    const inject = require(path.join(APP_DIR, 'scripts', 'inject-worker-hash.js'));
    expect(inject.validateCapturedPin('')).toBe(false);
    expect(inject.validateCapturedPin('abc123')).toBe(false);
    expect(inject.validateCapturedPin('A'.repeat(64))).toBe(false);
    expect(inject.validateCapturedPin('a'.repeat(64))).toBe(true);
    expect(inject.PIN_PATTERN.test('const EXPECTED_PYTHON_WORKER_HASH = "";')).toBe(false);
    expect(inject.PIN_PATTERN.test(`const EXPECTED_PYTHON_WORKER_HASH = "${'a'.repeat(64)}";`)).toBe(true);
  });

  // test_empty_pin_rejected_by_check_mode (Copilot r4118755886 follow-up /
  // review TC-005): the --check runner itself must refuse an EMPTIED pin
  // end-to-end (exit 1 with the diagnostic), never silently rewriting it.
  it('test_empty_pin_rejected_by_check_mode', { timeout: 120_000 }, () => {
    const mirror = makeTempDir();
    fs.mkdirSync(path.join(mirror, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(mirror, 'python'), { recursive: true });
    fs.mkdirSync(path.join(mirror, 'src', 'main'), { recursive: true });
    fs.copyFileSync(
      path.join(APP_DIR, 'scripts', 'inject-worker-hash.js'),
      path.join(mirror, 'scripts', 'inject-worker-hash.js'),
    );
    fs.copyFileSync(
      path.join(APP_DIR, 'python', 'inference_worker.py'),
      path.join(mirror, 'python', 'inference_worker.py'),
    );
    const indexSrc = fs.readFileSync(path.join(APP_DIR, 'src', 'main', 'index.ts'), 'utf8');
    const emptied = indexSrc.replace(
      /const EXPECTED_PYTHON_WORKER_HASH\s*=\s*"[0-9a-f]{64}";/,
      'const EXPECTED_PYTHON_WORKER_HASH = "";',
    );
    expect(emptied).not.toBe(indexSrc);
    fs.writeFileSync(path.join(mirror, 'src', 'main', 'index.ts'), emptied);
    const indexBefore = fs.readFileSync(path.join(mirror, 'src', 'main', 'index.ts'), 'utf8');

    const r = spawnSync(
      process.execPath,
      [path.join(mirror, 'scripts', 'inject-worker-hash.js'), '--check'],
      { cwd: mirror, encoding: 'utf8' },
    );

    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/not a 64-hex pin/);
    // Check mode must never write.
    expect(fs.readFileSync(path.join(mirror, 'src', 'main', 'index.ts'), 'utf8')).toBe(indexBefore);
  });

  // test_requirements_txt_survives_adversarial_run: ATTACK 5 is the deletion
  // vector against a tracked file - after the full suite, the file must
  // exist with its original content and the scoped tree must be exactly as
  // clean as it was before the run (review PRR-004a'/PRR-004b: fail loudly
  // when git itself is unusable, and compare before/after instead of
  // demanding an absolutely-empty status so unrelated pre-existing dirt
  // cannot fail the gate for the wrong reason).
  it('test_requirements_txt_survives_adversarial_run', { timeout: 600_000 }, () => {
    const target = path.join(APP_DIR, 'python', 'requirements.txt');
    const before = fs.readFileSync(target);
    const statusBefore = spawnSync('git', ['status', '--porcelain', '--', '.'], { cwd: APP_DIR, encoding: 'utf8' });
    expect(statusBefore.error).toBeUndefined();
    expect(statusBefore.status).toBe(0);
    try {
      adversarial.runAllAttacks();
      expect(fs.existsSync(target)).toBe(true);
      expect(fs.readFileSync(target)).toEqual(before);
      const statusAfter = spawnSync('git', ['status', '--porcelain', '--', '.'], { cwd: APP_DIR, encoding: 'utf8' });
      expect(statusAfter.error).toBeUndefined();
      expect(statusAfter.status).toBe(0);
      expect(statusAfter.stdout).toBe(statusBefore.stdout);
    } finally {
      // Hard safety net: never leave the tracked file deleted, or replaced by
      // a link or directory (ATTACK 4 plants a symlink, ATTACK 5 a
      // directory), on failure. lstat so a dangling link is seen, not
      // followed and written through.
      let stat = null;
      try { stat = fs.lstatSync(target); } catch { stat = null; }
      if (!stat || !stat.isFile()) {
        if (stat) fs.rmSync(target, { recursive: true, force: true });
        fs.writeFileSync(target, before);
      }
    }
  });
});

describe('fetch-assets gates (issue #20 / review PRR-001, Copilot r4118755886)', () => {
  const fa = require(path.join(APP_DIR, 'scripts', 'fetch-assets.js'));
  const PROBE_REL = path.join('data', 'models', 'test-fetch-probe');
  const probeDir = () => path.join(APP_DIR, PROBE_REL);

  afterEach(() => {
    fs.rmSync(probeDir(), { recursive: true, force: true });
  });

  // Fail-closed contract: no source option -> usage on stderr + exit 1,
  // no network side effect.
  it('test_no_source_fails_closed', () => {
    const r = spawnSync(process.execPath, [path.join(APP_DIR, 'scripts', 'fetch-assets.js')], {
      cwd: APP_DIR,
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toMatch(/Usage:/);
    expect(r.stdout + r.stderr).toMatch(/--from/);
  });

  // A --from directory containing an entry that matches no golden row is
  // refused by name (this is also the C9 frozen driver's leg 2).
  it('test_unknown_entry_rejected', { timeout: 60_000 }, () => {
    const fixture = makeTempDir();
    fs.writeFileSync(path.join(fixture, 'asset.bin'), 'not a golden asset');
    const r = spawnSync(process.execPath, [path.join(APP_DIR, 'scripts', 'fetch-assets.js'), '--from', fixture], {
      cwd: APP_DIR,
      encoding: 'utf8',
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/unknown entry/);
  });

  // The SHA-comparator itself (never executed by any other automated test):
  // a source whose bytes do NOT hash to the declared golden value must be
  // refused and nothing may be installed.
  it('test_sha_mismatch_refused_and_nothing_installed', () => {
    const fixture = makeTempDir();
    fs.writeFileSync(path.join(fixture, 'probe.bin'), 'tampered-or-wrong-content');
    const assets = [{ path: path.join(PROBE_REL, 'probe.bin').split(path.sep).join('/'), sha256: '0'.repeat(64) }];
    expect(() => fa.run(['--from', fixture], assets)).toThrow(/SHA256 verification failed/);
    expect(fs.existsSync(path.join(probeDir(), 'probe.bin'))).toBe(false);
  });

  // And the positive half of the same gate: content whose hash MATCHES the
  // declared value is installed byte-exactly.
  it('test_installs_after_sha_verification', () => {
    const fixture = makeTempDir();
    const content = Buffer.from('verified-provisioning-content-v1');
    fs.writeFileSync(path.join(fixture, 'probe.bin'), content);
    const assets = [{ path: path.join(PROBE_REL, 'probe.bin').split(path.sep).join('/'), sha256: fa.sha256File(path.join(fixture, 'probe.bin')) }];
    fa.run(['--from', fixture], assets);
    expect(fs.readFileSync(path.join(probeDir(), 'probe.bin'))).toEqual(content);
  });

  // --only typo protection: a selector matching no fetchable asset is
  // refused by name, never a silent no-op install of nothing (issue #61).
  it('test_only_selector_unknown_refused', () => {
    const assets = [
      { path: path.join(PROBE_REL, 'probe.bin').split(path.sep).join('/'), sha256: '0'.repeat(64) },
    ];
    expect(() => fa.run(['--only', 'nonexistent.bin', '--from', '.'], assets)).toThrow(
      /--only selector nonexistent\.bin matches no fetchable asset/,
    );
  });

  // --only standalone provisioning: the public ONNX flow must not require
  // the no-known-public-mirror OpenVINO binary. A directory holding only the
  // selected asset installs exactly that asset; without --only the same
  // directory is refused for the absent sibling (issue #61, critic finding).
  it('test_only_installs_selected_asset_without_requiring_siblings', () => {
    const fixture = makeTempDir();
    const content = Buffer.from('standalone-onnx-provisioning-v1');
    fs.writeFileSync(path.join(fixture, 'onnx.bin'), content);
    const relOnnx = path.join(PROBE_REL, 'onnx.bin').split(path.sep).join('/');
    const relOv = path.join(PROBE_REL, 'ov.bin').split(path.sep).join('/');
    const assets = [
      { path: relOv, sha256: '1'.repeat(64) },
      { path: relOnnx, sha256: fa.sha256File(path.join(fixture, 'onnx.bin')) },
    ];
    // Without --only: the absent sibling aborts and nothing installs.
    expect(() => fa.run(['--from', fixture], assets)).toThrow(/no verifiable source for .*ov\.bin/);
    expect(fs.existsSync(path.join(probeDir(), 'onnx.bin'))).toBe(false);
    // With --only: the single present asset installs byte-exactly.
    fa.run(['--only', 'onnx.bin', '--from', fixture], assets);
    expect(fs.readFileSync(path.join(probeDir(), 'onnx.bin'))).toEqual(content);
    expect(fs.existsSync(path.join(probeDir(), 'ov.bin'))).toBe(false);
  });

  // All-or-nothing, whatever the order: a pass whose LATER asset fails
  // (missing or tampered) installs none of the earlier, valid ones.
  it('test_pass_is_all_or_nothing_in_any_order', () => {
    const fixture = makeTempDir();
    fs.writeFileSync(path.join(fixture, 'good.bin'), 'good-content');
    fs.writeFileSync(path.join(fixture, 'bad.bin'), 'tampered-content');
    const rel = (n) => path.join(PROBE_REL, n).split(path.sep).join('/');
    const good = { path: rel('good.bin'), sha256: fa.sha256File(path.join(fixture, 'good.bin')) };
    // Valid asset first, tampered second.
    expect(() => fa.run(['--from', fixture], [good, { path: rel('bad.bin'), sha256: '2'.repeat(64) }])).toThrow(
      /SHA256 verification failed for .*bad\.bin/,
    );
    expect(fs.existsSync(path.join(probeDir(), 'good.bin'))).toBe(false);
    // Valid asset first, missing second.
    fs.rmSync(path.join(fixture, 'bad.bin'));
    expect(() => fa.run(['--from', fixture], [good, { path: rel('bad.bin'), sha256: '2'.repeat(64) }])).toThrow(
      /no verifiable source for .*bad\.bin/,
    );
    expect(fs.existsSync(path.join(probeDir(), 'good.bin'))).toBe(false);
    // A successful pass leaves no .partial file behind.
    fa.run(['--from', fixture], [good]);
    expect(fs.readFileSync(path.join(probeDir(), 'good.bin'), 'utf8')).toBe('good-content');
    expect(fs.readdirSync(probeDir()).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('test_only_argument_edges', () => {
    const fixture = makeTempDir();
    fs.writeFileSync(path.join(fixture, 'onnx.bin'), 'only-edge-content');
    const relOnnx = path.join(PROBE_REL, 'onnx.bin').split(path.sep).join('/');
    const assets = [{ path: relOnnx, sha256: fa.sha256File(path.join(fixture, 'onnx.bin')) }];
    // --only with no value, or followed by another flag, is refused.
    expect(() => fa.run(['--from', fixture, '--only'], assets)).toThrow(/--only requires a value/);
    expect(() => fa.run(['--only', '--from', fixture], assets)).toThrow(/--only requires a value/);
    // An unknown selector is refused before any network side effect in --url
    // mode (the URL points at a closed local port and is never contacted).
    expect(() => fa.run(['--only', 'nope.bin', '--url', 'http://127.0.0.1:9'], assets)).toThrow(
      /--only selector nope\.bin matches no fetchable asset/,
    );
    // The same asset named by basename and by path installs once.
    fa.run(['--only', 'onnx.bin', '--only', relOnnx, '--from', fixture], assets);
    expect(fs.readFileSync(path.join(probeDir(), 'onnx.bin'), 'utf8')).toBe('only-edge-content');
  });

  // Install-phase failures (after every asset verified) roll back too.
  it('test_install_phase_failure_restores_every_target', () => {
    const fixture = makeTempDir();
    fs.writeFileSync(path.join(fixture, 'a.bin'), 'new-a');
    fs.writeFileSync(path.join(fixture, 'b.bin'), 'new-b');
    const rel = (n) => path.join(PROBE_REL, n).split(path.sep).join('/');
    const assets = ['a.bin', 'b.bin'].map((n) => ({ path: rel(n), sha256: fa.sha256File(path.join(fixture, n)) }));
    fs.mkdirSync(probeDir(), { recursive: true });
    const target = (n) => path.join(probeDir(), n);
    const leftovers = () => fs.readdirSync(probeDir()).filter((f) => f.endsWith('.partial'));

    // Copy-phase failure: b's .partial path is occupied by a directory.
    fs.mkdirSync(`${target('b.bin')}.partial`);
    fs.writeFileSync(path.join(`${target('b.bin')}.partial`, 'x'), 'x');
    expect(() => fa.run(['--from', fixture], assets)).toThrow(/install failed .*restored/);
    expect(fs.existsSync(target('a.bin'))).toBe(false);
    expect(fs.existsSync(`${target('a.bin')}.partial`)).toBe(false);
    fs.rmSync(`${target('b.bin')}.partial`, { recursive: true });

    // Swap-phase failure after a was already swapped in: both targets exist
    // with old content and b cannot be moved aside (its .prev path is a
    // non-empty directory). a must be restored to its old content.
    fs.writeFileSync(target('a.bin'), 'old-a');
    fs.writeFileSync(target('b.bin'), 'old-b');
    fs.mkdirSync(`${target('b.bin')}.prev`);
    fs.writeFileSync(path.join(`${target('b.bin')}.prev`, 'x'), 'x');
    expect(() => fa.run(['--from', fixture], assets)).toThrow(/install failed .*restored/);
    expect(fs.readFileSync(target('a.bin'), 'utf8')).toBe('old-a');
    expect(fs.readFileSync(target('b.bin'), 'utf8')).toBe('old-b');
    expect(fs.existsSync(`${target('a.bin')}.prev`)).toBe(false);
    expect(leftovers()).toEqual([]);
    fs.rmSync(`${target('b.bin')}.prev`, { recursive: true });

    // And the same pass succeeds once nothing is in the way, with no .prev left.
    fa.run(['--from', fixture], assets);
    expect(fs.readFileSync(target('a.bin'), 'utf8')).toBe('new-a');
    expect(fs.readFileSync(target('b.bin'), 'utf8')).toBe('new-b');
    expect(fs.readdirSync(probeDir()).filter((f) => f.endsWith('.prev') || f.endsWith('.partial'))).toEqual([]);
  });

  it('test_duplicate_basenames_refused', () => {
    const assets = [
      { path: path.join(PROBE_REL, 'x', 'same.bin').split(path.sep).join('/'), sha256: '3'.repeat(64) },
      { path: path.join(PROBE_REL, 'y', 'same.bin').split(path.sep).join('/'), sha256: '4'.repeat(64) },
    ];
    expect(() => fa.run(['--from', makeTempDir()], assets)).toThrow(/share the basename same\.bin/);
  });
});
