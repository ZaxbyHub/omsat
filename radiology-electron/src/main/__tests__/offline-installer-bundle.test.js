/**
 * offline-installer-bundle.test.js — what the offline Windows installer
 * must carry that a build host silently provides.
 *
 * 1. VC++ runtime gate (scripts/vc-runtime.js): every VC++ runtime DLL that a
 *    bundled .dll/.pyd/.exe imports must be inside the bundle, because a clean
 *    Windows machine has no VC++ redistributable (a build host always has
 *    msvcp140.dll in System32, so nothing at runtime on the host can notice).
 * 2. bundle-python.js makes the runtime relocatable (no pyvenv.cfg) and wires
 *    the gate in.
 * 3. The HAI-DEF model licence notice ships as plain files in the install.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const APP_DIR = process.cwd();
if (!fs.existsSync(path.join(APP_DIR, 'scripts', 'vc-runtime.js'))) {
  throw new Error(`offline-installer-bundle.test.js must run from radiology-electron/ (cwd=${APP_DIR})`);
}
const vc = require(path.join(APP_DIR, 'scripts', 'vc-runtime.js'));
const yaml = require('js-yaml');

const tmpDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offline-bundle-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

/**
 * A minimal PE32+ image: one section mapped at RVA 0x1000 (file offset
 * 0x200) holding an import descriptor table for `imports` and a delay-load
 * descriptor table for `delayImports`, followed by the DLL name strings.
 */
function makePe(imports, delayImports = []) {
  const buf = Buffer.alloc(0x800);
  buf.writeUInt16LE(0x5a4d, 0); // MZ
  buf.writeUInt32LE(0x40, 0x3c); // e_lfanew
  const pe = 0x40;
  buf.writeUInt32LE(0x00004550, pe); // PE\0\0
  buf.writeUInt16LE(0x8664, pe + 4); // x64
  buf.writeUInt16LE(1, pe + 6); // one section
  buf.writeUInt16LE(240, pe + 20); // optional header size (PE32+)
  const opt = pe + 24;
  buf.writeUInt16LE(0x20b, opt);
  const dataDirs = opt + 112;
  const sec = opt + 240;
  buf.writeUInt32LE(0x600, sec + 8); // virtual size
  buf.writeUInt32LE(0x1000, sec + 12); // virtual address
  buf.writeUInt32LE(0x600, sec + 16); // raw size
  buf.writeUInt32LE(0x200, sec + 20); // raw offset
  const rvaToOff = (rva) => rva - 0x1000 + 0x200;
  let nameRva = 0x1400;
  const writeName = (name) => {
    const rva = nameRva;
    buf.write(`${name}\0`, rvaToOff(rva), 'latin1');
    nameRva += name.length + 1;
    return rva;
  };
  // Import descriptors (20 bytes, Name at +12) at RVA 0x1000.
  buf.writeUInt32LE(0x1000, dataDirs + 1 * 8);
  imports.forEach((name, i) => buf.writeUInt32LE(writeName(name), rvaToOff(0x1000) + i * 20 + 12));
  // Delay-load descriptors (32 bytes, DllNameRVA at +4) at RVA 0x1200.
  if (delayImports.length > 0) {
    buf.writeUInt32LE(0x1200, dataDirs + 13 * 8);
    delayImports.forEach((name, i) => {
      buf.writeUInt32LE(1, rvaToOff(0x1200) + i * 32); // attributes (non-zero entry)
      buf.writeUInt32LE(writeName(name), rvaToOff(0x1200) + i * 32 + 4);
    });
  }
  return buf;
}

describe('listPeImports', () => {
  it('reads the import and delay-load tables', () => {
    const names = vc.listPeImports(makePe(['KERNEL32.dll', 'MSVCP140.dll'], ['VCOMP140.DLL']));
    expect(names).toEqual(['KERNEL32.dll', 'MSVCP140.dll', 'VCOMP140.DLL']);
  });

  it('returns nothing for a file that is not a PE image', () => {
    expect(vc.listPeImports(Buffer.from('#!/bin/sh\necho hi\n'))).toEqual([]);
    expect(vc.listPeImports(Buffer.alloc(0))).toEqual([]);
  });
});

describe('findUnbundledVcRuntimeImports', () => {
  it('reports an imported VC++ runtime DLL the bundle lacks, and only those', () => {
    const root = makeTempDir();
    fs.mkdirSync(path.join(root, 'Scripts'));
    fs.mkdirSync(path.join(root, 'Lib', 'site-packages', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Scripts', 'vcruntime140.dll'), makePe(['KERNEL32.dll']));
    fs.writeFileSync(
      path.join(root, 'Lib', 'site-packages', 'pkg', '_ext.cp311-win_amd64.pyd'),
      makePe(['KERNEL32.dll', 'VCRUNTIME140.dll', 'MSVCP140.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'ucrtbase.dll']),
    );
    expect(vc.findUnbundledVcRuntimeImports(root)).toEqual([
      { dll: 'msvcp140.dll', importers: [path.join('Lib', 'site-packages', 'pkg', '_ext.cp311-win_amd64.pyd')] },
    ]);

    // A copy in Scripts/ (the python.exe directory) satisfies the gate.
    fs.writeFileSync(path.join(root, 'Scripts', 'msvcp140.dll'), makePe(['KERNEL32.dll', 'VCRUNTIME140.dll']));
    expect(vc.findUnbundledVcRuntimeImports(root)).toEqual([]);
  });

  it('does not count a copy in an unrelated folder, but does count one beside the importer', () => {
    const root = makeTempDir();
    const pkg = path.join(root, 'Lib', 'site-packages', 'pkg');
    const other = path.join(root, 'Lib', 'site-packages', 'other');
    fs.mkdirSync(path.join(root, 'Scripts'));
    fs.mkdirSync(pkg, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(pkg, '_ext.pyd'), makePe(['MSVCP140.dll']));
    // Present, but where neither the importer nor python.exe will look.
    fs.writeFileSync(path.join(other, 'msvcp140.dll'), makePe(['KERNEL32.dll']));
    expect(vc.findUnbundledVcRuntimeImports(root)).toEqual([
      { dll: 'msvcp140.dll', importers: [path.join('Lib', 'site-packages', 'pkg', '_ext.pyd')] },
    ]);
    // Beside the importer the loader finds it.
    fs.writeFileSync(path.join(pkg, 'msvcp140.dll'), makePe(['KERNEL32.dll']));
    expect(vc.findUnbundledVcRuntimeImports(root)).toEqual([]);
  });

  it('treats the Windows CRT and OS DLLs as provided by Windows', () => {
    for (const name of ['ucrtbase.dll', 'api-ms-win-crt-heap-l1-1-0.dll', 'kernel32.dll', 'msvcrt.dll']) {
      expect(vc.VC_RUNTIME_DLL.test(name)).toBe(false);
    }
    for (const name of [
      'msvcp140.dll', 'MSVCP140_1.dll', 'msvcp140_atomic_wait.dll', 'vcruntime140.dll', 'vcruntime140_1.dll',
      'concrt140.dll', 'vcomp140.dll', 'vccorlib140.dll', 'msvcr120.dll', 'msvcp120.dll', 'vcruntime150.dll',
      'msvcp145.dll', 'vcomp120.dll', 'concrt120.dll',
    ]) {
      expect(vc.VC_RUNTIME_DLL.test(name)).toBe(true);
    }
  });
});

describe('assertX64Pe', () => {
  function writeWithMachine(machine) {
    const file = path.join(makeTempDir(), 'msvcp140.dll');
    const buf = makePe(['KERNEL32.dll']);
    buf.writeUInt16LE(machine, 0x40 + 4);
    fs.writeFileSync(file, buf);
    return file;
  }

  it('accepts an x64 image', () => {
    const file = writeWithMachine(0x8664);
    expect(vc.peMachine(fs.readFileSync(file))).toBe(0x8664);
    expect(() => vc.assertX64Pe(file)).not.toThrow();
  });

  it('rejects x86, ARM64 and non-PE files', () => {
    expect(() => vc.assertX64Pe(writeWithMachine(0x14c))).toThrow(/not an x64 binary.*0x14c/);
    expect(() => vc.assertX64Pe(writeWithMachine(0xaa64))).toThrow(/0xaa64/);
    const junk = path.join(makeTempDir(), 'msvcp140.dll');
    fs.writeFileSync(junk, 'not a pe');
    expect(() => vc.assertX64Pe(junk)).toThrow(/not a PE image/);
  });
});

describe('findVcRedistCrtDir', () => {
  function crt(root, vsVersion, edition, toolset, name) {
    const dir = path.join(root, 'Microsoft Visual Studio', vsVersion, edition, 'VC', 'Redist', 'MSVC', toolset, 'x64', name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('picks the newest toolset across Program Files roots', () => {
    const pf = makeTempDir();
    const pf86 = makeTempDir();
    crt(pf, '2022', 'Enterprise', '14.38.33130', 'Microsoft.VC143.CRT');
    const newest = crt(pf86, '18', 'BuildTools', '14.51.36231', 'Microsoft.VC145.CRT');
    crt(pf86, '18', 'BuildTools', '14.9.1', 'Microsoft.VC145.CRT');
    expect(vc.findVcRedistCrtDir({ ProgramFiles: pf, 'ProgramFiles(x86)': pf86 })).toBe(newest);
  });

  it('honours OMSAT_VC_REDIST_DIR and returns null when nothing is found', () => {
    const dir = makeTempDir();
    expect(vc.findVcRedistCrtDir({ OMSAT_VC_REDIST_DIR: dir })).toBe(dir);
    expect(vc.findVcRedistCrtDir({ OMSAT_VC_REDIST_DIR: path.join(dir, 'missing') })).toBeNull();
    expect(vc.findVcRedistCrtDir({ ProgramFiles: makeTempDir() })).toBeNull();
  });
});

describe('bundle-python.js wiring', () => {
  const src = fs.readFileSync(path.join(APP_DIR, 'scripts', 'bundle-python.js'), 'utf8');

  it('drops pyvenv.cfg so the runtime does not point at the build host Python', () => {
    expect(src).toMatch(/fs\.rmSync\(pyvenvCfg\)/);
  });

  it('copies the VC++ STL set and fails the build on any unbundled VC++ import', () => {
    expect(src).toMatch(/vcRuntime\.findVcRedistCrtDir\(\)/);
    // Every copied DLL must be x64 before it is signature-checked (OMSAT_VC_REDIST_DIR override).
    expect(src).toMatch(/fs\.copyFileSync\(path\.join\(crtDir, name\), dst\);\s*vcRuntime\.assertX64Pe\(dst\);/);
    expect(src).toMatch(/const unbundled = vcRuntime\.findUnbundledVcRuntimeImports\(venvDir\);\s*if \(unbundled\.length > 0\)/);
  });

  it('validates imports with a scrubbed environment and a self-containment check', () => {
    expect(src).toContain('RUNTIME_NOT_SELF_CONTAINED');
    expect(src).toMatch(/execFileSync\(venvPython, \['-c', validationScript, venvDir\], \{[^}]*env: validationEnv,/);
    expect(src).toMatch(/const validationEnv = buildValidationEnv\(isWindows\)/);
  });

  describe('validation environment', () => {
    const bundle = require(path.join(APP_DIR, 'scripts', 'bundle-python.js'));
    const host = {
      SystemRoot: 'C:/Windows',
      PATH: 'C:/Python311;C:/tools',
      PYTHONPATH: 'C:/leak',
      PYTHONHOME: 'C:/Python311',
      USERPROFILE: 'C:/Users/x',
    };

    it('scrubs the host on Windows: System32-only PATH, user site off, no bytecode, no PYTHONPATH/PYTHONHOME', () => {
      const env = bundle.buildValidationEnv(true, host);
      expect(env.PATH).toBe(path.join('C:/Windows', 'System32'));
      expect(env.PYTHONNOUSERSITE).toBe('1');
      expect(env.PYTHONDONTWRITEBYTECODE).toBe('1');
      expect(env).not.toHaveProperty('PYTHONPATH');
      expect(env).not.toHaveProperty('PYTHONHOME');
      expect(env).not.toHaveProperty('USERPROFILE');
    });

    it('does not recreate __pycache__ on other platforms either', () => {
      expect(bundle.buildValidationEnv(false, host).PYTHONDONTWRITEBYTECODE).toBe('1');
    });
  });

  it('keeps dist-info licence files (only RECORD and SOURCES.txt are stripped)', () => {
    expect(src).not.toMatch(/rmSync\(licenseFilesDir/);
  });

  it('ships the interpreter licence in the runtime and in licenses/', () => {
    expect(src).toMatch(/path\.join\(venvDir, 'LICENSE\.txt'\)/);
    expect(src).toMatch(/path\.join\(projectRoot, 'licenses', 'PYTHON-LICENSE\.txt'\)/);
  });
});

describe('HAI-DEF licence notice ships with the installer', () => {
  const REQUIRED_NOTICE =
    'HAI-DEF is provided under and subject to the Health AI Developer Foundations Terms of Use found at https://developers.google.com/health-ai-developer-foundations/terms';

  it('electron-builder copies licenses/ into the install resources', () => {
    const cfg = yaml.load(fs.readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8'));
    const entry = cfg.extraResources.find((e) => e.from === 'licenses');
    expect(entry).toEqual({ from: 'licenses', to: 'licenses', filter: ['**/*'] });
  });

  it('carries the required Notice text, the Terms, the Prohibited Use Policy and the model card', () => {
    const dir = path.join(APP_DIR, 'licenses');
    const notice = fs.readFileSync(path.join(dir, 'NOTICE.txt'), 'utf8');
    expect(notice).toContain(REQUIRED_NOTICE);
    expect(notice).toMatch(/MODIFIED/);
    const terms = fs.readFileSync(path.join(dir, 'HAI-DEF-TERMS-OF-USE.txt'), 'utf8');
    expect(terms).toContain('3.2 Use Restrictions');
    // The Terms themselves quote the notice the Notice file must carry.
    expect(terms.replace(/\s+/g, ' ')).toContain(REQUIRED_NOTICE);
    const policy = fs.readFileSync(path.join(dir, 'HAI-DEF-PROHIBITED-USE-POLICY.txt'), 'utf8');
    expect(policy).toContain('Prohibited Use Policy');
    const card = fs.readFileSync(path.join(dir, 'MODEL-CARD-sherpa-onnx-medasr-ctc-en-int8.md'), 'utf8');
    expect(card).toContain('license_name: health-ai-developer-foundations');
    expect(card).toContain('library_name: sherpa-onnx');
    expect(card).toContain('780221e413159bd82fcbd728632213cdf1b2bc81');
    expect(notice).toMatch(/Visual C\+\+/);
    expect(notice).toMatch(/openvino_model\.bin/);
    expect(notice).toMatch(/PYTHON-LICENSE\.txt/);
    expect(fs.readFileSync(path.join(dir, 'PYTHON-LICENSE.txt'), 'utf8')).toContain('PYTHON SOFTWARE FOUNDATION LICENSE');
  });
});

/**
 * Install-speed design: the runtime's site-packages travel as one deflate
 * .zip (zlib level 6), which electron-builder embeds as-is - it does not
 * re-compress it into its LZMA archive - and the installer unpacks with
 * several worker processes
 * (scripts/runtime_payload.py), and the stdlib/pure packages are zipped in
 * the runtime itself (scripts/runtime_zip_layout.py). The behaviour of both
 * scripts is pinned in python/test_runtime_payload.py and
 * python/test_runtime_zip_layout.py; these pins hold the wiring.
 */
describe('install-speed: runtime payload wiring', () => {
  const builder = yaml.load(fs.readFileSync(path.join(APP_DIR, 'electron-builder.yml'), 'utf8'));
  const nsh = fs.readFileSync(path.join(APP_DIR, 'build', 'installer.nsh'), 'utf8');
  const afterPack = require(path.join(APP_DIR, 'build', 'afterPack.js'));

  it('electron-builder packs the payload after packing and embeds .zip files outside its LZMA archive', () => {
    expect(builder.afterPack).toBe('build/afterPack.js');
    // differentialPackage (default true) forces the 7z route and ignores the
    // installer-side options; the deflate payload must be embedded as-is,
    // not re-compressed into electron-builder's LZMA archive.
    expect(builder.nsis.differentialPackage).toBe(false);
    expect(builder.nsis.preCompressedFileExtensions).toContain('.zip');
    // The electron-builder defaults stay in the list (the option replaces them).
    for (const ext of ['.avi', '.mov', '.m4v', '.mp4', '.m4p', '.qt', '.mkv', '.webm', '.vmdk']) {
      expect(builder.nsis.preCompressedFileExtensions).toContain(ext);
    }
  });

  it('afterPack packs only for a Windows NSIS build, with the runtime interpreter isolated', () => {
    const calls = [];
    const exec = (...args) => calls.push(args);
    const appOutDir = path.join('X:', 'out', 'win-unpacked');
    const win = { electronPlatformName: 'win32', appOutDir, targets: [{ name: 'nsis' }] };
    expect(afterPack.packRuntimePayload(win, exec)).toBe(true);
    expect(calls).toHaveLength(1);
    const runtime = path.join(appOutDir, 'resources', 'python-runtime');
    const [file, args, opts] = calls[0];
    expect(file).toBe(path.join(runtime, 'Scripts', 'python.exe'));
    expect(args).toEqual(['-I', '-B', afterPack.PAYLOAD_SCRIPT, 'pack', runtime]);
    expect(path.basename(afterPack.PAYLOAD_SCRIPT)).toBe('runtime_payload.py');
    expect(fs.existsSync(afterPack.PAYLOAD_SCRIPT)).toBe(true);
    expect(opts.env.PATH).toMatch(/System32$/i);
    expect(opts.env).not.toHaveProperty('PYTHONPATH');

    for (const ctx of [
      { ...win, targets: [{ name: 'dir' }] },
      { ...win, targets: [] },
      { ...win, electronPlatformName: 'darwin' },
      { ...win, electronPlatformName: 'linux', targets: [{ name: 'nsis' }] },
    ]) {
      expect(afterPack.packRuntimePayload(ctx, exec)).toBe(false);
    }
    expect(calls).toHaveLength(1);
  });

  it('a failed pack fails the build', () => {
    const ctx = { electronPlatformName: 'win32', appOutDir: 'X:/o', targets: [{ name: 'nsis' }] };
    const boom = () => { throw new Error('pack exited 1'); };
    expect(() => afterPack.packRuntimePayload(ctx, boom)).toThrow('pack exited 1');
  });

  it('a pre-compressed file outside python-runtime fails the build (the rollback could not remove it)', () => {
    // electron-builder writes every resources/** file with a pre-compressed
    // extension straight into $INSTDIR, outside its app archive; the rollback
    // only covers the runtime tree and $PLUGINSDIR\7z-out.
    const out = makeTempDir();
    const res = path.join(out, 'resources');
    const put = (rel) => {
      fs.mkdirSync(path.dirname(path.join(res, rel)), { recursive: true });
      fs.writeFileSync(path.join(res, rel), 'x');
    };
    put('python-runtime/omsat-runtime-payload.zip');
    put('python-runtime/Lib/site-packages/omsat-pure-packages.zip');
    put('data/models/readme.txt');
    put('app.asar');
    put('node_modules/skipped.zip'); // electron-builder skips node_modules too
    const exts = builder.nsis.preCompressedFileExtensions;
    expect(afterPack.preCompressedOutsideRuntime(out, exts)).toEqual([]);
    put('data/clips/demo.zip');
    put('data/intro.mp4');
    expect(afterPack.preCompressedOutsideRuntime(out, exts).sort()).toEqual(
      [path.join('resources', 'data', 'clips', 'demo.zip'), path.join('resources', 'data', 'intro.mp4')].sort(),
    );
    const calls = [];
    const ctx = { electronPlatformName: 'win32', appOutDir: out, targets: [{ name: 'nsis' }],
      packager: { config: builder } };
    expect(() => afterPack.packRuntimePayload(ctx, (...a) => calls.push(a))).toThrow(/demo\.zip.*cannot roll it back/);
    expect(calls).toHaveLength(0);
    // Without a configured list, electron-builder's defaults apply (.mp4 is one).
    expect(() => afterPack.packRuntimePayload({ ...ctx, packager: undefined }, () => {})).toThrow(/intro\.mp4/);
  });

  it('a pre-compressed file in python-runtime that the rollback list does not name fails the build', () => {
    const out = makeTempDir();
    const runtime = path.join(out, 'resources', 'python-runtime');
    const put = (rel) => {
      fs.mkdirSync(path.dirname(path.join(runtime, rel)), { recursive: true });
      fs.writeFileSync(path.join(runtime, rel), 'x');
    };
    put('omsat-runtime-payload.zip');
    put('Lib/python311-stdlib.zip');
    put('Lib/site-packages/node_modules/skipped.zip');
    // "I": written by the installer itself, always removed. An "F" line is
    // removed only when the unpacker proved it wrote the file, so it does not
    // cover a file the installer embeds (Lib\extra.zip below).
    const list = ['I omsat-runtime-payload.zip', 'I Lib\\python311-stdlib.zip', 'F Lib\\extra.zip',
      'D Lib\\site-packages'];
    fs.writeFileSync(path.join(runtime, afterPack.ROLLBACK_LIST), Buffer.from(list.map((l) => `${l}\r\n`).join(''), 'utf16le'));
    const exts = builder.nsis.preCompressedFileExtensions;
    expect(afterPack.unlistedPreCompressedInRuntime(out, exts)).toEqual([]);
    put('DLLs/clip.mp4'); // not named: would be left behind by a failed install
    put('Lib/extra.zip');
    expect(afterPack.unlistedPreCompressedInRuntime(out, exts).sort()).toEqual(
      [path.join('resources', 'python-runtime', 'DLLs', 'clip.mp4'),
        path.join('resources', 'python-runtime', 'Lib', 'extra.zip')].sort(),
    );
    const ctx = { electronPlatformName: 'win32', appOutDir: out, targets: [{ name: 'nsis' }], packager: { config: builder } };
    expect(() => afterPack.packRuntimePayload(ctx, () => {})).toThrow(/clip\.mp4.*not in python-runtime\/omsat-runtime-files\.txt/);
    // Same list name as the script that writes it.
    const pySrc = fs.readFileSync(path.join(APP_DIR, 'scripts', 'runtime_payload.py'), 'utf8');
    expect(pySrc.match(/^ROLLBACK_LIST = "([^"]+)"$/m)[1]).toBe(afterPack.ROLLBACK_LIST);
  });

  it('the installer unpacks with the bundled interpreter, bounded by a timeout, and rolls back on a non-zero result', () => {
    const body = nsh.match(/!macro customInstall\b([\s\S]*?)!macroend/)[1];
    expect(body).toContain('File "/oname=$PLUGINSDIR\\omsat_runtime_payload.py" "${PROJECT_DIR}\\scripts\\runtime_payload.py"');
    expect(body).toMatch(/nsExec::ExecToLog \/TIMEOUT=\$\{OMSAT_UNPACK_TIMEOUT_MS\} '"\$\{OMSAT_RUNTIME_DIR\}\\Scripts\\python\.exe" -I -B "\$PLUGINSDIR\\omsat_runtime_payload\.py" unpack "\$\{OMSAT_RUNTIME_DIR\}" --owner-token "\$PLUGINSDIR"'\s*Pop \$0/);
    expect(nsh).toContain('!define OMSAT_RUNTIME_DIR "$INSTDIR\\resources\\python-runtime"');
    // A hung unpacker must still reach the rollback. nsExec's /TIMEOUT counts
    // from the last output line, and the unpacker's deadline starts right
    // after its first line, so the Python deadline (and its cleanup) must fit
    // inside it.
    const timeoutMs = Number(nsh.match(/!define OMSAT_UNPACK_TIMEOUT_MS (\d+)/)[1]);
    const pyTimeoutS = Number(fs.readFileSync(path.join(APP_DIR, 'scripts', 'runtime_payload.py'), 'utf8')
      .match(/^DEFAULT_TIMEOUT_S = (\d+)$/m)[1]);
    expect(timeoutMs).toBeGreaterThan(pyTimeoutS * 1000);
    expect(timeoutMs).toBeLessThanOrEqual((pyTimeoutS + 300) * 1000);
    // Any result other than exactly "0" (incl. "error"/"timeout" from nsExec) fails.
    const failure = body.match(/\$\{If\} \$0 != "0"([\s\S]*?)SetErrorLevel 2\s*Abort /)[1];
    expect(failure).toContain('DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"');
    expect(failure).toContain('DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"');
    expect(failure).toContain('Delete "$newDesktopLink"');
    expect(failure).toContain('Delete "$newStartMenuLink"');
    expect(failure.indexOf('SetOutPath "$TEMP"')).toBeLessThan(failure.indexOf('RMDir "$INSTDIR"'));
  });

  it('the rollback never deletes a directory recursively (the install folder may be a shared folder such as Documents)', () => {
    const body = nsh.match(/!macro customInstall\b([\s\S]*?)!macroend/)[1];
    const failure = body.match(/\$\{If\} \$0 != "0"([\s\S]*?)SetErrorLevel 2\s*Abort /)[1];
    // No recursive delete of $INSTDIR, and no run of the electron-builder
    // uninstaller, whose uninstall section ends in RMDir /r $INSTDIR.
    expect(failure).not.toMatch(/RMDir \/r "?\$INSTDIR"?\s/);
    expect(failure).not.toMatch(/ExecWait|UNINSTALL_FILENAME\}" \/S/);
    // No recursive delete anywhere in the rollback (a user file under
    // resources\python-runtime must survive too) or in the helpers it calls.
    expect(failure).not.toMatch(/RMDir\s+\/r/i);
    expect(failure).not.toMatch(/\bRMDir\b[^\n]*\/REBOOTOK[^\n]*\/r/i);
    for (const name of ['omsatRemoveListed', 'omsatRemoveCopied']) {
      expect(nsh.match(new RegExp(`Function ${name}([\\s\\S]*?)FunctionEnd`))[1]).not.toMatch(/RMDir\s+\/r/i);
    }
    // Runtime files: exactly those the build-time list names, listed by the
    // same constant runtime_payload.py writes, before the app archive's files
    // (the list itself ships in the app archive).
    const pySrc = fs.readFileSync(path.join(APP_DIR, 'scripts', 'runtime_payload.py'), 'utf8');
    const listName = pySrc.match(/^ROLLBACK_LIST = "([^"]+)"$/m)[1];
    expect(nsh).toContain(`!define OMSAT_ROLLBACK_LIST "${listName}"`);
    expect(failure.indexOf('Call omsatRemoveListed')).toBeGreaterThan(-1);
    expect(failure.indexOf('Call omsatRemoveListed')).toBeLessThan(failure.indexOf('Call omsatRemoveCopied'));
    // After an nsExec timeout, wait for the orphaned workers to exit first.
    expect(failure).toMatch(/\$\{If\} \$0 == "timeout"\s*(;[^\n]*\n\s*)*Sleep \d+\s*\$\{EndIf\}[\s\S]*Call omsatRemoveListed/);
    const listed = nsh.match(/Function omsatRemoveListed([\s\S]*?)FunctionEnd/)[1];
    expect(listed).toContain('FileOpen $R0 "${OMSAT_RUNTIME_DIR}\\${OMSAT_ROLLBACK_LIST}" r');
    expect(listed).toContain('FileReadUTF16LE $R0 $R1');
    // "I" lines (written by the installer itself): always deleted. "F"/"D"
    // lines (the unpack's own files): only when $R4 says the ownership marker
    // holds this run's token, compared case-sensitively. The unpacker writes
    // the marker only after proving none of those paths existed (otherwise it
    // exits 4 having written nothing), so a file it did not write survives.
    expect(listed).toMatch(
      /\$\{If\} \$R2 == "I "\s*Delete "\$\{OMSAT_RUNTIME_DIR\}\\\$R1"\s*\$\{ElseIf\} \$R4 == "1"\s*\$\{If\} \$R2 == "F "\s*Delete "\$\{OMSAT_RUNTIME_DIR\}\\\$R1"\s*\$\{ElseIf\} \$R2 == "D "\s*RMDir "\$\{OMSAT_RUNTIME_DIR\}\\\$R1"\s*\$\{EndIf\}\s*\$\{EndIf\}/,
    );
    expect(listed.match(/\b(Delete|RMDir) /g)).toHaveLength(3);
    expect(listed).toMatch(
      /StrCpy \$R4 "0"\s*ClearErrors\s*FileOpen \$R0 "\$\{OMSAT_RUNTIME_DIR\}\\\$\{OMSAT_OWNED_MARKER\}" r\s*\$\{IfNot\} \$\{Errors\}\s*FileReadUTF16LE \$R0 \$R1\s*FileClose \$R0\s*\$\{If\} \$R1 S== \$PLUGINSDIR\s*StrCpy \$R4 "1"\s*\$\{EndIf\}/,
    );
    expect(listed.match(/StrCpy \$R4 /g)).toHaveLength(2);
    expect(listed.indexOf('StrCpy $R4 "1"')).toBeLessThan(listed.indexOf('${OMSAT_ROLLBACK_LIST}'));
    expect(nsh.match(/!define OMSAT_OWNED_MARKER "([^"]+)"/)[1]).toBe(pySrc.match(/^OWNED_MARKER = "([^"]+)"$/m)[1]);
    const lstatements = listed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith(';'));
    expect(lstatements.slice(0, 5)).toEqual(['Push $R0', 'Push $R1', 'Push $R2', 'Push $R3', 'Push $R4']);
    expect(lstatements.slice(-5)).toEqual(['Pop $R4', 'Pop $R3', 'Pop $R2', 'Pop $R1', 'Pop $R0']);
    // The unpacker's collision exit (runtime_payload.py EXIT_COLLISION) gets
    // its own message: the folder already holds OMSAT-C runtime files.
    expect(pySrc.match(/^EXIT_COLLISION = (\d+)/m)[1]).toBe('4');
    expect(failure).toMatch(
      /\$\{If\} \$0 == "4"\s*MessageBox [^\n]*already contains OMSAT-C runtime files[^\n]*Choose an empty folder, or uninstall OMSAT-C first[^\n]*\s*\$\{Else\}\s*MessageBox [^\n]*failed to unpack/,
    );
    // The file is read as UTF-16LE: the installer must stay a Unicode build.
    expect(builder.nsis.unicode).not.toBe(false);
    // The install directory itself: non-recursive, so it goes only if empty.
    expect(failure).toMatch(/\n\s*RMDir "\$INSTDIR"\r?\n/);
    // App files: exactly the ones the archive placed, as listed by
    // electron-builder's extraction folder, directories only when empty.
    expect(failure).toMatch(/Push ""\s*Call omsatRemoveCopied/);
    const fn = nsh.match(/Function omsatRemoveCopied([\s\S]*?)FunctionEnd/)[1];
    expect(fn).toContain('FindFirst $R1 $R2 "$PLUGINSDIR\\7z-out$R0\\*.*"');
    expect(fn).toContain('Delete "$INSTDIR$R0\\$R2"');
    expect(fn).toContain('RMDir "$INSTDIR$R0\\$R2"');
    expect(fn).not.toMatch(/RMDir \/r/);
    // The recursion depends on $R0 (relative path), $R1 (find handle) and
    // $R2 (entry name) being saved on entry and restored on exit in reverse
    // order; a lost restore would delete entries at the wrong $INSTDIR path.
    const statements = fn.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith(';'));
    expect(statements.slice(0, 3)).toEqual(['Exch $R0', 'Push $R1', 'Push $R2']);
    expect(statements.slice(-4)).toEqual(['FindClose $R1', 'Pop $R2', 'Pop $R1', 'Pop $R0']);
    expect(statements.filter((l) => /^(Push|Pop|Exch)\b/.test(l))).toEqual(
      ['Exch $R0', 'Push $R1', 'Push $R2', 'Push "$R0\\$R2"', 'Pop $R2', 'Pop $R1', 'Pop $R0'],
    );
    expect(statements).toContain('Call omsatRemoveCopied');
    expect(failure).toContain('Delete "$INSTDIR\\${UNINSTALL_FILENAME}"');
    expect(failure).toContain('WinShell::UninstShortcut "$newDesktopLink"');
  });

  it("the rollback's list of app files is electron-builder's own extraction folder (pin against template drift)", () => {
    // extractAppPackage.nsh (app-builder-lib) extracts the app archive into
    // $PLUGINSDIR\7z-out and copies that folder into $INSTDIR; the rollback
    // enumerates the same folder. If an electron-builder upgrade changes
    // this, the rollback would leave app files behind (never delete more):
    // this pin makes the change visible.
    const tpl = fs.readFileSync(require.resolve('app-builder-lib/templates/nsis/include/extractAppPackage.nsh'), 'utf8');
    expect(tpl).toContain('SetOutPath "$PLUGINSDIR\\7z-out"');
    expect(tpl).toContain('CopyFiles /SILENT "$PLUGINSDIR\\7z-out\\*" $OUTDIR');
    const uninst = fs.readFileSync(require.resolve('app-builder-lib/templates/nsis/uninstaller.nsh'), 'utf8');
    expect(uninst).toMatch(/RMDir \/r \$INSTDIR/); // why the rollback does not run it
  });
});

describe('install-speed: zipped runtime layout wiring (bundle-python.js)', () => {
  const bundle = require(path.join(APP_DIR, 'scripts', 'bundle-python.js'));
  const src = fs.readFileSync(path.join(APP_DIR, 'scripts', 'bundle-python.js'), 'utf8');

  it('applies the layout on Windows before the import validation', () => {
    const apply = src.indexOf('applyZipLayout(venvPython, venvDir, buildValidationEnv(true))');
    const validate = src.indexOf("logHeader('Validating Python environment')");
    expect(apply).toBeGreaterThan(0);
    expect(validate).toBeGreaterThan(apply);
    expect(src.slice(apply - 200, apply)).toMatch(/if \(isWindows\) \{/);
  });

  it('compareCensus reports exactly the modules that stopped importing', () => {
    expect(bundle.compareCensus({ ok: ['a', 'c', 'b'] }, { ok: ['a', 'd'] })).toEqual(['b', 'c']);
    expect(bundle.compareCensus({ ok: ['a'] }, { ok: ['a', 'b'] })).toEqual([]);
  });

  it('applyZipLayout runs select, census, apply, census in order and fails the build on a lost import', () => {
    const calls = [];
    const run = (exe, args) => {
      calls.push(args);
      const sub = args[args.indexOf(path.join(APP_DIR, 'scripts', 'runtime_zip_layout.py')) + 1];
      if (sub === 'select') return JSON.stringify({ selected: ['purepkg', 'single.py'], rejected: {} });
      if (sub === 'census') {
        const out = args[args.indexOf('census') + 1];
        const first = calls.filter((a) => a.includes('census')).length === 1;
        fs.writeFileSync(out, JSON.stringify({ ok: first ? ['json', 'lib2to3.pgen2'] : ['json'], failed: {} }));
      }
      return '';
    };
    expect(() => bundle.applyZipLayout('py.exe', 'X:/rt', {}, run)).toThrow(/lost 1 importable module\(s\): lib2to3\.pgen2/);
    const subs = calls.map((a) => a[a.indexOf(path.join(APP_DIR, 'scripts', 'runtime_zip_layout.py')) + 1]);
    expect(subs).toEqual(['select', 'census', 'apply', 'census']);
    expect(calls[1]).toContain('purepkg,single');
    for (const a of calls) expect(a.slice(0, 1)).toEqual(['-I']);
    expect(calls[2].slice(0, 3)).toEqual(['-I', '-S', '-B']);
  });
});

/**
 * Review round 6 (PR #84): ownership of everything the installer writes
 * before customInstall. NSIS lets a File/CopyFiles failure be skipped, so a
 * pre-existing file at an installer path (e.g. a write-protected
 * resources\python-runtime\omsat-runtime-payload.zip) could survive the
 * write and then be deleted by the rollback. The installer now checks every
 * such path before writing anything (generated per build by afterPack).
 */
describe('install-speed: install-folder preflight (no file the installer did not write is ever deleted)', () => {
  const nsh = fs.readFileSync(path.join(APP_DIR, 'build', 'installer.nsh'), 'utf8');
  const afterPack = require(path.join(APP_DIR, 'build', 'afterPack.js'));
  const TEMPLATES = path.join(APP_DIR, 'node_modules', 'app-builder-lib', 'templates', 'nsis');
  const macro = (name) => {
    const m = nsh.match(new RegExp(`!macro ${name}\\b[^\\n]*\\n([\\s\\S]*?)!macroend`));
    expect(m, name).not.toBeNull();
    return m[1];
  };
  const statements = (body) => body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith(';'));

  const makeOut = () => {
    const out = makeTempDir();
    const put = (rel, data = 'x') => {
      fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true });
      fs.writeFileSync(path.join(out, rel), data);
    };
    put('OMSAT-C.exe');
    put('locales/en-US.pak');
    put('resources/app.asar');
    put('resources/python-runtime/Scripts/python.exe');
    put('resources/python-runtime/omsat-runtime-payload.zip');
    put('resources/python-runtime/Lib/python311-stdlib.zip');
    put('resources/python-runtime/Lib/site-packages/a$b.pth');
    const list = ['I omsat-runtime-payload.zip', 'I Lib\\python311-stdlib.zip', 'I Lib\\site-packages\\a$b.pth',
      'F Lib\\site-packages\\numpy\\__init__.py', 'D Lib\\site-packages\\numpy'];
    put(`resources/python-runtime/${afterPack.ROLLBACK_LIST}`, Buffer.from(list.map((l) => `${l}\r\n`).join(''), 'utf16le'));
    return { out, put };
  };

  it('afterPack lists every file of the build, plus the late elevate.exe, as NSIS-escaped checks', () => {
    const { out } = makeOut();
    const target = path.join(makeTempDir(), 'paths.nsh');
    const paths = afterPack.writeInstallPathsInclude(out, target);
    expect(paths).toEqual([
      'locales\\en-US.pak',
      'OMSAT-C.exe',
      'resources\\app.asar',
      'resources\\elevate.exe',
      'resources\\python-runtime\\Lib\\python311-stdlib.zip',
      'resources\\python-runtime\\Lib\\site-packages\\a$b.pth',
      'resources\\python-runtime\\omsat-runtime-files.txt',
      'resources\\python-runtime\\omsat-runtime-payload.zip',
      'resources\\python-runtime\\Scripts\\python.exe',
    ].sort());
    const text = fs.readFileSync(target, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff); // UTF-8 BOM: makensis reads it as UTF-8
    const body = text.match(/!macro omsatInstallPathChecks\r\n([\s\S]*?)!macroend/)[1];
    const lines = body.split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(paths.length);
    expect(text).toContain(`!define OMSAT_INSTALL_PATHS_COUNT ${paths.length}`);
    expect(lines).toContain('  !insertmacro omsatCheckInstallPath "resources\\python-runtime\\Lib\\site-packages\\a$$b.pth"');
    expect(lines).toContain('  !insertmacro omsatCheckInstallPath "resources\\elevate.exe"');
    expect(afterPack.installPathsNsh(['q"x']).split('\r\n')).toContain('  !insertmacro omsatCheckInstallPath "q$\\"x"');
  });

  it('afterPack fails the build if a file the rollback always deletes ("I" line) is not a checked path', () => {
    const { out, put } = makeOut();
    const list = ['I omsat-runtime-payload.zip', 'I Lib\\not-in-this-build.zip'];
    put(`resources/python-runtime/${afterPack.ROLLBACK_LIST}`, Buffer.from(list.map((l) => `${l}\r\n`).join(''), 'utf16le'));
    const target = path.join(makeTempDir(), 'paths.nsh');
    expect(() => afterPack.writeInstallPathsInclude(out, target)).toThrow(/not-in-this-build\.zip.*not a file of this build/);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('the afterPack hook writes the include for every NSIS build, after packing, and only then', () => {
    const { out } = makeOut();
    const target = path.join(makeTempDir(), 'paths.nsh');
    const win = { electronPlatformName: 'win32', appOutDir: out, targets: [{ name: 'nsis' }] };
    expect(afterPack.runAfterPack({ ...win, targets: [{ name: 'dir' }] }, () => {}, target)).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
    const order = [];
    expect(afterPack.runAfterPack(win, () => order.push(fs.existsSync(target)), target)).toBe(true);
    expect(order).toEqual([false]); // packed first, include written after
    expect(fs.readFileSync(target, 'utf8')).toContain('!macro omsatInstallPathChecks');
    // The hook electron-builder calls is runAfterPack with the real target,
    // which installer.nsh includes from the build resources folder.
    const src = fs.readFileSync(path.join(APP_DIR, 'build', 'afterPack.js'), 'utf8');
    expect(src).toMatch(/async function afterPack\(context\) \{\s*runAfterPack\(context\);\s*\}/);
    expect(path.dirname(afterPack.INSTALL_PATHS_NSH)).toBe(path.join(APP_DIR, 'build'));
    expect(nsh).toContain(`!include "\${PROJECT_DIR}\\build\\${path.basename(afterPack.INSTALL_PATHS_NSH)}"`);
    // Generated per build, never committed.
    expect(fs.readFileSync(path.join(APP_DIR, '..', '.gitignore'), 'utf8')).toMatch(/^build\/$/m);
  });

  it('the preflight checks every generated path, the uninstaller, and quits with exit 2 before writing', () => {
    expect(statements(macro('omsatCheckInstallPath'))).toEqual([
      '${If} ${FileExists} "$INSTDIR\\${REL}"', 'StrCpy $R9 "${REL}"', '${EndIf}',
    ]);
    const pre = statements(macro('omsatInstallDirPreflight'));
    expect(pre.slice(0, 4)).toEqual(['Push $R9', 'Push $R8', 'StrCpy $R9 ""', '!insertmacro omsatInstallPathChecks']);
    expect(pre.slice(-3)).toEqual(['!insertmacro omsatRecordOutsidePaths', 'Pop $R8', 'Pop $R9']);
    const body = macro('omsatInstallDirPreflight');
    expect(body).toContain('${If} ${FileExists} "$INSTDIR\\${UNINSTALL_FILENAME}"');
    expect(body).toMatch(/\$\{If\} \$R9 != ""\s*MessageBox MB_OK\|MB_ICONSTOP "[^"\n]*already contains OMSAT-C files \(\$INSTDIR\\\$R9\)[^"\n]*Choose an empty folder, or uninstall OMSAT-C first[^"\n]*Nothing in that folder was changed\." \/SD IDOK\s*SetErrorLevel 2\s*Quit\s*\$\{EndIf\}\s*!insertmacro omsatRecordOutsidePaths\s*Pop \$R8\s*Pop \$R9/);
  });

  it('the preflight runs after the previous version is uninstalled and before any file is written', () => {
    // Per-user (and per-machine without a per-user copy): in customUnInstallCheck.
    expect(statements(macro('customUnInstallCheck'))).toEqual([
      '!insertmacro omsatUninstallResult', '${If} $installMode != "all"', '!insertmacro omsatInstallDirPreflight', '${EndIf}',
    ]);
    // All users: the per-user copy is uninstalled second, so the check comes after that.
    expect(statements(macro('customUnInstallCheckCurrentUser'))).toEqual([
      '!insertmacro omsatUninstallResult', '!insertmacro omsatInstallDirPreflight',
    ]);
    // electron-builder's own result checks, which these macros replace, are kept.
    const util = fs.readFileSync(path.join(TEMPLATES, 'include', 'installUtil.nsh'), 'utf8');
    const handle = util.match(/Function handleUninstallResult([\s\S]*?)FunctionEnd/)[1];
    expect(handle).toMatch(/!ifmacrodef customUnInstallCheck\s*!insertmacro customUnInstallCheck\s*Return/);
    expect(handle).toMatch(/!ifmacrodef customUnInstallCheckCurrentUser\s*!insertmacro customUnInstallCheckCurrentUser\s*Return/);
    const result = macro('omsatUninstallResult');
    for (const s of ['DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`',
      'MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"',
      'DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`']) {
      expect(handle).toContain(s);
      expect(result).toContain(s);
    }
    expect(statements(result)).toEqual([
      '${If} ${Errors}', 'DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`',
      '${ElseIf} $R0 != 0', 'MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0"',
      'DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`', 'SetErrorLevel 2', 'Quit', '${EndIf}',
    ]);
    // Order in electron-builder's install section: uninstall + check, then
    // the first write into $INSTDIR (the app archive, the pre-compressed
    // files, the uninstaller), then customInstall.
    const section = fs.readFileSync(path.join(TEMPLATES, 'installSection.nsh'), 'utf8');
    const at = (s) => { const i = section.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
    expect(at('!insertmacro handleUninstallResult SHELL_CONTEXT')).toBeLessThan(at('SetOutPath $INSTDIR'));
    expect(at('!insertmacro handleUninstallResult HKEY_CURRENT_USER')).toBeLessThan(at('SetOutPath $INSTDIR'));
    expect(at('SetOutPath $INSTDIR')).toBeLessThan(at('!insertmacro installApplicationFiles'));
    expect(at('!insertmacro installApplicationFiles')).toBeLessThan(at('!insertmacro customInstall'));
    expect(section.slice(0, at('!insertmacro handleUninstallResult SHELL_CONTEXT'))).not.toMatch(/^\s*File (?!\/oname=\$PLUGINSDIR\\)|CopyFiles|SetOutPath \$INSTDIR/m);
    const installer = fs.readFileSync(path.join(TEMPLATES, 'include', 'installer.nsh'), 'utf8');
    const files = installer.match(/!macro installApplicationFiles([\s\S]*?)!macroend/)[1];
    expect(files).toContain('!insertmacro extractEmbeddedAppPackage');
    expect(files).toContain('File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"');
  });

  it('the rollback removes app-archive files only from a completed copy ($PLUGINSDIR\\7z-out exists)', () => {
    // extractAppPackage.nsh's last-resort path deletes 7z-out and extracts in
    // place ignoring errors; then the rollback leaves the app files alone.
    const failure = macro('customInstall').match(/\$\{If\} \$0 != "0"([\s\S]*?)SetErrorLevel 2\s*Abort /)[1];
    expect(failure).toMatch(/\$\{If\} \$\{FileExists\} "\$PLUGINSDIR\\7z-out\\\*\.\*"\s*Push ""\s*Call omsatRemoveCopied/);
    const extract = fs.readFileSync(path.join(TEMPLATES, 'include', 'extractAppPackage.nsh'), 'utf8');
    expect(extract).toMatch(/RMDir \/r "\$PLUGINSDIR\\7z-out"\s*Nsis7z::Extract/);
  });
});

/**
 * Review round 4 (critic, PR #84): the rollback deleted the desktop and
 * start-menu shortcuts, the start-menu folder, the registry keys and the
 * installer copy kept for updates unconditionally, so a pre-existing one that
 * this run did not write (e.g. a desktop link kept with
 * --no-desktop-shortcut, or a deny-write installer copy CopyFiles /SILENT
 * could not overwrite) was removed by a failed install. The preflight now
 * records which of them existed, and the rollback removes only the others.
 */
describe('install-speed: rollback outside the install folder (only what this run created)', () => {
  const nsh = fs.readFileSync(path.join(APP_DIR, 'build', 'installer.nsh'), 'utf8');
  const TEMPLATES = path.join(APP_DIR, 'node_modules', 'app-builder-lib', 'templates', 'nsis');
  const macro = (name) => {
    const m = nsh.match(new RegExp(`!macro ${name}\\b[^\\n]*\\n([\\s\\S]*?)!macroend`));
    expect(m, name).not.toBeNull();
    return m[1];
  };
  const statements = (body) => body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith(';'));
  const failure = () => macro('customInstall').match(/\$\{If\} \$0 != "0"([\s\S]*?)SetErrorLevel 2\s*Abort /)[1];

  // Every statement of a block, with the ${If}/${AndIf} conditions and
  // !ifdef lines that enclose it (an ${Else} branch keeps only "${Else}").
  const withGuards = (body) => {
    const stack = [];
    const out = [];
    for (const s of statements(body)) {
      if (/^\$\{If(Not)?\} /.test(s) || /^!ifn?def /.test(s)) stack.push([s]);
      else if (/^\$\{(AndIf|OrIf)\} /.test(s)) stack[stack.length - 1].push(s);
      else if (/^\$\{(Else|ElseIf)\b/.test(s) || s === '!else') stack[stack.length - 1] = [s];
      else if (s === '${EndIf}' || s === '!endif') stack.pop();
      else out.push({ s, guards: stack.flat() });
    }
    expect(stack).toEqual([]);
    return out;
  };

  const RECORDED = {
    omsatHadDesktopLink: '!insertmacro omsatRecordPath $omsatHadDesktopLink "$newDesktopLink"',
    omsatHadStartMenuLink: '!insertmacro omsatRecordPath $omsatHadStartMenuLink "$newStartMenuLink"',
    omsatHadMenuDir: '!insertmacro omsatRecordPath $omsatHadMenuDir "$SMPROGRAMS\\${MENU_FILENAME}"',
    omsatHadUninstallKey: '!insertmacro omsatRecordRegKey $omsatHadUninstallKey "${UNINSTALL_REGISTRY_KEY}"',
    omsatHadUninstallKey2: '!insertmacro omsatRecordRegKey $omsatHadUninstallKey2 "${UNINSTALL_REGISTRY_KEY_2}"',
    omsatHadInstallKey: '!insertmacro omsatRecordRegKey $omsatHadInstallKey "${INSTALL_REGISTRY_KEY}"',
    omsatHadStoreFile: '!insertmacro omsatRecordPath $omsatHadStoreFile "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}"',
    omsatHadStoreDir: '!insertmacro omsatRecordPath $omsatHadStoreDir "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}\\.."',
  };

  it('records "0" only when Windows reports the path or key absent (anything else counts as existing)', () => {
    expect(statements(macro('omsatRecordPath'))).toEqual([
      'StrCpy $R9 "${PATH}"',
      "System::Call 'kernel32::GetFileAttributesW(w R9) i .R9 ?e'",
      'Pop $R8',
      'StrCpy ${VAR} "1"',
      '${If} $R9 = -1', '${If} $R8 = 2', '${OrIf} $R8 = 3', 'StrCpy ${VAR} "0"', '${EndIf}', '${EndIf}',
    ]);
    expect(statements(macro('omsatRecordRegKey'))).toEqual([
      'StrCpy ${VAR} "1"', 'ClearErrors', 'EnumRegKey $R9 SHELL_CONTEXT "${KEY}" 0',
      '${If} ${Errors}', 'StrCpy ${VAR} "0"', '${EndIf}', 'ClearErrors',
    ]);
    // $R8 and $R9 are the only registers the recording uses, and the
    // preflight saves and restores both.
    const pre = statements(macro('omsatInstallDirPreflight'));
    expect(pre.slice(0, 2)).toEqual(['Push $R9', 'Push $R8']);
    expect(pre.slice(-3)).toEqual(['!insertmacro omsatRecordOutsidePaths', 'Pop $R8', 'Pop $R9']);
  });

  it('records every path the rollback can remove outside $INSTDIR, in the per-user context for the installer copy', () => {
    expect(statements(macro('omsatRecordOutsidePaths'))).toEqual([
      RECORDED.omsatHadDesktopLink,
      RECORDED.omsatHadStartMenuLink,
      '!ifdef MENU_FILENAME', RECORDED.omsatHadMenuDir, '!endif',
      RECORDED.omsatHadUninstallKey,
      '!ifdef UNINSTALL_REGISTRY_KEY_2', RECORDED.omsatHadUninstallKey2, '!endif',
      RECORDED.omsatHadInstallKey,
      '!ifdef APP_INSTALLER_STORE_FILE',
      '${If} $installMode == "all"', 'SetShellVarContext current', '${EndIf}',
      RECORDED.omsatHadStoreFile,
      RECORDED.omsatHadStoreDir,
      '${If} $installMode == "all"', 'SetShellVarContext all', '${EndIf}',
      '!endif',
    ]);
    for (const v of Object.keys(RECORDED)) {
      expect(nsh.match(new RegExp(`^\\s*Var /GLOBAL ${v}\\r?$`, 'gm')), v).toHaveLength(1);
      // Set only by the recording macros, never anywhere else.
      expect(nsh.match(new RegExp(`StrCpy \\$${v}\\b`, 'g')), v).toBeNull();
    }
  });

  it('the rollback removes a path outside $INSTDIR only when the preflight recorded it absent ("0")', () => {
    const G = (v) => `\${If} $${v} == "0"`;
    const expected = {
      'WinShell::UninstShortcut "$newStartMenuLink"': [G('omsatHadStartMenuLink')],
      'Delete "$newStartMenuLink"': [G('omsatHadStartMenuLink')],
      'WinShell::UninstShortcut "$newDesktopLink"': [G('omsatHadDesktopLink')],
      'Delete "$newDesktopLink"': [G('omsatHadDesktopLink')],
      'RMDir "$SMPROGRAMS\\${MENU_FILENAME}"': ['!ifdef MENU_FILENAME', G('omsatHadMenuDir')],
      'DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"': [G('omsatHadUninstallKey')],
      'DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}"': ['!ifdef UNINSTALL_REGISTRY_KEY_2', G('omsatHadUninstallKey2')],
      'DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"': [G('omsatHadInstallKey')],
      'Delete "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}"': ['!ifdef APP_INSTALLER_STORE_FILE', G('omsatHadStoreFile')],
      'RMDir "$1"': ['!ifdef APP_INSTALLER_STORE_FILE', G('omsatHadStoreDir')],
      // Inside $INSTDIR (covered by the install-folder preflight).
      'Call omsatRemoveListed': [],
      'Call omsatRemoveCopied': ['${If} ${FileExists} "$PLUGINSDIR\\7z-out\\*.*"'],
      'Delete "$INSTDIR\\${UNINSTALL_FILENAME}"': [],
      'Delete "$INSTDIR\\uninstallerIcon.ico"': ['!ifdef UNINSTALLER_ICON'],
      'RMDir "$INSTDIR"': [],
    };
    const changing = /^(Delete|RMDir|DeleteRegKey|DeleteRegValue|WinShell::Uninst|Call omsatRemove|Rename|CopyFiles|Write)/;
    const destructive = withGuards(failure()).filter(({ s }) => changing.test(s));
    expect(destructive).toHaveLength(Object.keys(expected).length); // no statement twice
    expect(Object.fromEntries(destructive.map(({ s, guards }) => [s, guards]))).toEqual(expected);
    // The store folder is the parent of the store file, worked out under the
    // same guard.
    const parent = withGuards(failure()).find(({ s }) => s.startsWith('${GetParent} '));
    expect(parent).toEqual({
      s: '${GetParent} "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}" $1',
      guards: ['!ifdef APP_INSTALLER_STORE_FILE', G('omsatHadStoreDir')],
    });
    // Every guard variable is one the preflight records; the start-menu
    // folder no longer comes from the registry (which may predate this run).
    for (const v of failure().match(/\$omsatHad\w+/g)) expect(Object.keys(RECORDED)).toContain(v.slice(1));
    expect(failure()).not.toMatch(/ReadRegStr[^\n]*MenuDirectory/);
    expect(failure()).not.toMatch(/\$omsatHad\w+ (!=|S==|==) "1"/);
    // The app ID's Jump List history is never cleared by the rollback: it may
    // belong to an earlier installation (shortcut absence proves nothing).
    expect(statements(failure()).filter((s) => /UninstAppUserModelId/.test(s))).toEqual([]);
    expect(nsh).not.toMatch(/^\s*WinShell::UninstAppUserModelId/m);
  });

  it('electron-builder writes those paths only after the preflight, and the old uninstaller removes its own first', () => {
    const section = fs.readFileSync(path.join(TEMPLATES, 'installSection.nsh'), 'utf8');
    const at = (s) => { const i = section.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
    // $newDesktopLink / $newStartMenuLink are set before the preflight runs.
    expect(at('!insertmacro setLinkVars')).toBeLessThan(at('!insertmacro uninstallOldVersion SHELL_CONTEXT'));
    expect(at('!insertmacro uninstallOldVersion SHELL_CONTEXT')).toBeLessThan(at('!insertmacro handleUninstallResult SHELL_CONTEXT'));
    const last = at('!insertmacro handleUninstallResult HKEY_CURRENT_USER');
    for (const s of ['!insertmacro installApplicationFiles', '!insertmacro registryAddInstallInfo',
      '!insertmacro addStartMenuLink', '!insertmacro addDesktopLink', '!insertmacro customInstall']) {
      expect(at(s), s).toBeGreaterThan(last);
    }
    const common = fs.readFileSync(path.join(TEMPLATES, 'common.nsh'), 'utf8');
    const links = common.match(/!macro setLinkVars([\s\S]*?)!macroend/)[1];
    expect(links).toContain('StrCpy $newDesktopLink "$DESKTOP\\${SHORTCUT_NAME}.lnk"');
    expect(links).toMatch(/StrCpy \$newStartMenuLink "\$SMPROGRAMS\\\$\{MENU_FILENAME\}\\\$\{SHORTCUT_NAME\}\.lnk"\s*!else\s*StrCpy \$newStartMenuLink "\$SMPROGRAMS\\\$\{SHORTCUT_NAME\}\.lnk"/);
    const installer = fs.readFileSync(path.join(TEMPLATES, 'include', 'installer.nsh'), 'utf8');
    // The installer copy: per-user context, CreateDirectory + CopyFiles /SILENT.
    const files = installer.match(/!macro installApplicationFiles([\s\S]*?)!macroend/)[1];
    expect(files).toMatch(/SetShellVarContext current\s*\$\{endif\}\s*!insertmacro copyFile "\$EXEPATH" "\$LOCALAPPDATA\\\$\{APP_INSTALLER_STORE_FILE\}"/);
    // The registry: only the two keys the preflight records (_2 is read and
    // deleted by electron-builder, never written).
    const reg = installer.match(/!macro registryAddInstallInfo([\s\S]*?)!macroend/)[1];
    expect(new Set(reg.match(/WriteReg\w+ SHELL_CONTEXT "\$\{\w+\}"/g).map((w) => w.split(' ')[2])))
      .toEqual(new Set(['"${INSTALL_REGISTRY_KEY}"', '"${UNINSTALL_REGISTRY_KEY}"']));
    // Shortcuts: created only by addStartMenuLink / addDesktopLink, at the
    // recorded paths.
    for (const m of ['addStartMenuLink', 'addDesktopLink']) {
      const body = installer.match(new RegExp(`!macro ${m}\\b([\\s\\S]*?)!macroend`))[1];
      for (const c of body.match(/CreateShortCut "[^"]+"/g)) {
        expect(['CreateShortCut "$newStartMenuLink"', 'CreateShortCut "$newDesktopLink"']).toContain(c);
      }
    }
    // On an upgrade the previous version's uninstaller (run before the
    // preflight) deletes its shortcuts and all three keys, so a failed
    // upgrade still removes what this run wrote. It never deletes the
    // installer copy, which therefore normally exists already and is left.
    const uninst = fs.readFileSync(path.join(TEMPLATES, 'uninstaller.nsh'), 'utf8');
    for (const s of ['Delete "$oldDesktopLink"', 'Delete "$oldStartMenuLink"',
      'DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"', 'DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"']) {
      expect(uninst).toContain(s);
    }
    expect(uninst).not.toContain('APP_INSTALLER_STORE_FILE');
  });
});
