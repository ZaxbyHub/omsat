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
 * Install-speed design: the runtime's site-packages travel as one stored
 * .zip that the installer unpacks with several worker processes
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
    // installer-side options; the payload must be stored, not re-compressed.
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

  it('the installer unpacks with the bundled interpreter and rolls back on a non-zero result', () => {
    const body = nsh.match(/!macro customInstall\b([\s\S]*?)!macroend/)[1];
    expect(body).toContain('File "/oname=$PLUGINSDIR\\omsat_runtime_payload.py" "${PROJECT_DIR}\\scripts\\runtime_payload.py"');
    expect(body).toMatch(/nsExec::ExecToLog '"\$\{OMSAT_RUNTIME_DIR\}\\Scripts\\python\.exe" -I -B "\$PLUGINSDIR\\omsat_runtime_payload\.py" unpack "\$\{OMSAT_RUNTIME_DIR\}"'\s*Pop \$0/);
    expect(nsh).toContain('!define OMSAT_RUNTIME_DIR "$INSTDIR\\resources\\python-runtime"');
    // Any result other than exactly "0" (incl. "error"/"timeout" from nsExec) fails.
    const failure = body.match(/\$\{If\} \$0 != "0"([\s\S]*?)\$\{EndIf\}\s*DetailPrint ""/)[1];
    expect(failure).toContain('ExecWait \'"$INSTDIR\\${UNINSTALL_FILENAME}" /S $1 _?=$INSTDIR\' $2');
    // If the uninstaller cannot run or fails, its registry and shortcut
    // removal happens here instead.
    const fallback = failure.match(/\$\{If\} \$\{Errors\}\s*\$\{OrIf\} \$2 != "0"([\s\S]*?)\$\{EndIf\}/)[1];
    expect(fallback).toContain('DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"');
    expect(fallback).toContain('DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"');
    expect(fallback).toContain('Delete "$newDesktopLink"');
    expect(fallback).toContain('Delete "$newStartMenuLink"');
    expect(failure.indexOf('ClearErrors')).toBeLessThan(failure.indexOf('ExecWait'));
    expect(failure).toContain('RMDir /r "$INSTDIR"');
    expect(failure).toMatch(/SetErrorLevel 2\s*Abort /);
    expect(failure.indexOf('SetOutPath "$TEMP"')).toBeLessThan(failure.indexOf('RMDir /r'));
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
