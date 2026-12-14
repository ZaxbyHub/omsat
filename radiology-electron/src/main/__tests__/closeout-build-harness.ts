import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

type Options = {
  preflight?: 'start' | 'load' | 'empty';
  fileResult?: 'rejected' | 'publisher' | 'empty' | 'malformed' | 'unknown-status' | 'nonzero' | 'timeout' | 'unavailable' | 'changed';
  badPe?: boolean;
};

// The complete build entry executes against an in-memory filesystem and fake
// subprocesses. No filesystem write, package installation, or network occurs.
export function runBundle(options: Options) {
  const scriptPath = path.resolve(process.cwd(), 'scripts', 'bundle-python.js');
  const source = readFileSync(scriptPath, 'utf8');
  const calls: string[] = [];
  const output: string[] = [];
  const signaturePaths: string[] = [];
  const verifierOptions: Array<Record<string, unknown>> = [];
  const payload = Buffer.from('synthetic VC runtime');
  let exit: number | undefined;
  let peChecks = 0;
  const fs = {
    existsSync: (file: string) => !file.endsWith('pyvenv.cfg'),
    copyFileSync: () => {},
    cpSync: () => {},
    rmSync: (file: string) => { calls.push(`rmSync ${file}`); },
    readdirSync: (file: string) => file.includes('fixture-crt') ? ['msvcp140.dll'] : [],
    statSync: () => ({ isDirectory: () => false, size: payload.length }),
    mkdtempSync: () => path.join('fixture-temp', 'layout'),
    readFileSync: (file: string) => {
      if (file.endsWith('summary.json')) return JSON.stringify({ stdlib_files: 1, stdlib_zip: 'stdlib.zip', pure_files: 0, pure_modules: [], pure_zip: 'pure.zip' });
      if (file.includes('census-')) return JSON.stringify({ ok: [] });
      if (options.fileResult === 'changed' && signaturePaths.length > 0) return Buffer.from('changed VC runtime');
      return payload;
    },
  };
  const child = {
    execSync: (command: string) => {
      calls.push(command);
      if (command.includes('--version')) return 'Python 3.12.0';
      if (command.includes('os.path.dirname')) return 'fixture-python';
      if (command.includes('sys.version_info')) return '312';
      return '';
    },
    execFileSync: (command: string, args: string[], config: Record<string, any> = {}) => {
      calls.push([command, ...args].join(' '));
      if (command.toLowerCase().includes('powershell')) {
        verifierOptions.push(config);
        const target = config.env?.OMSAT_SIGCHECK;
        if (!target) {
          if (options.preflight === 'start') throw Object.assign(new Error('verifier could not start'), { code: 'ENOENT' });
          if (options.preflight === 'load') throw Object.assign(new Error('verifier could not load'), { status: 78 });
          return options.preflight === 'empty' ? '' : 'OMSAT_VERIFIER_READY';
        }
        signaturePaths.push(target);
        if (options.fileResult === 'unavailable') throw Object.assign(new Error('verifier could not start'), { code: 'ENOENT' });
        if (options.fileResult === 'timeout') throw Object.assign(new Error('verifier timed out'), { code: 'ETIMEDOUT' });
        if (options.fileResult === 'nonzero') {
          throw Object.assign(new Error('verifier failed'), { status: 1, stdout: JSON.stringify({ status: 'Valid', subject: 'O=Microsoft Corporation' }) });
        }
        if (options.fileResult === 'empty') return '';
        if (options.fileResult === 'malformed') return '{bad';
        if (options.fileResult === 'unknown-status') return JSON.stringify({ status: 'unexpected', subject: 'O=Microsoft Corporation' });
        return JSON.stringify({
          status: options.fileResult === 'rejected' ? 'NotSigned' : 'Valid',
          subject: options.fileResult === 'publisher' ? 'O=Example Corp' : 'CN=Microsoft Corporation, O=Microsoft Corporation',
        });
      }
      if (args.includes('select')) return JSON.stringify({ selected: [] });
      if (args.includes('-c') && args.some((arg) => arg.includes('ALL_IMPORTS_OK'))) return 'ALL_IMPORTS_OK';
      return '';
    },
    spawnSync: () => ({ status: 0, stdout: '', stderr: '' }),
  };
  const vc = {
    findVcRedistCrtDir: () => 'fixture-crt',
    VC_STL_FILE: /msvcp140\.dll/i,
    assertX64Pe: () => { peChecks++; if (options.badPe) throw new Error('invalid PE'); },
    findUnbundledVcRuntimeImports: () => [],
  };
  const modules: Record<string, unknown> = {
    fs, path, child_process: child,
    os: { platform: () => 'win32', tmpdir: () => 'fixture-temp' },
    crypto: { createHash },
    './dll-manifest-verify': { loadDllManifest: () => ({ dlls: {} }), verifyAllDlls: () => [] },
    './vc-runtime': vc,
  };
  const fakeModule = { exports: {} };
  const fakeRequire = Object.assign((id: string) => {
    const key = id.startsWith('node:') ? id.slice(5) : id;
    if (!(key in modules)) throw new Error(`unexpected dependency: ${id}`);
    return modules[key];
  }, { main: fakeModule });
  runInNewContext(source, {
    require: fakeRequire, module: fakeModule, exports: fakeModule.exports,
    __dirname: path.dirname(scriptPath), __filename: scriptPath,
    process: { env: {}, platform: 'win32', exit: (code: number) => { exit = code; } },
    console: { log: (...args: unknown[]) => output.push(args.join(' ')), error: (...args: unknown[]) => output.push(args.join(' ')) },
    Buffer,
  }, { filename: scriptPath, timeout: 5000 });
  const prefix = 'OMSAT_SIGNATURE_RECEIPT ';
  const receipts = output.filter((line) => line.includes(prefix)).map((line) => JSON.parse(line.slice(line.indexOf(prefix) + prefix.length)));
  const payloadHash = createHash('sha256').update(payload).digest('hex');
  return { calls, output, exit, peChecks, receipts, signaturePaths, verifierOptions, payloadHash };
}
