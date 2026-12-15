import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

type Fault = 'timeout' | 'nonzero-marker' | 'embedded-marker' | 'enobufs' | 'eacces' | 'numeric' | 'hash-mismatch' | 'unknown-error' | 'spoof-o' | 'spoof-ou' | 'spoof-quoted';

function exercise(fault: Fault, inherited = '', platform = 'win32', subjectOverride?: string) {
  const script = path.resolve(process.cwd(), 'scripts', 'bundle-python.js');
  const source = readFileSync(script, 'utf8');
  const calls: Array<{ executable: string; options: {env: Record<string, string>} }> = [];
  const otherCommands: string[] = [];
  const output: string[] = [];
  const payload = Buffer.from('synthetic CRT');
  const digest = createHash('sha256').update(payload).digest('hex');
  const fakeFs = {
    existsSync: () => false,
    readFileSync: () => payload,
    statSync: () => ({ size: payload.length }),
  };
  const fakeChild = {
    execSync(command: string) {
      otherCommands.push(command);
      return command.endsWith('--version') ? 'Python 3.12.0' : '';
    },
    execFileSync(executable: string, _args: string[], options: {env: Record<string, string>}) {
      calls.push({ executable, options });
      if (!options.env.OMSAT_SIGCHECK) {
        if (fault === 'timeout') throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
        if (fault === 'nonzero-marker') throw Object.assign(new Error('native failure'), { status: 1, stdout: 'OMSAT_VERIFIER_READY' });
        if (fault === 'embedded-marker') return 'unexpected OMSAT_VERIFIER_READY output';
        return 'OMSAT_VERIFIER_READY';
      }
      if (fault === 'enobufs') throw Object.assign(new Error('buffer limit'), { code: 'ENOBUFS' });
      if (fault === 'eacces') throw Object.assign(new Error('denied'), { code: 'EACCES' });
      const statuses = { numeric: 0, 'unknown-error': 'UnknownError', 'hash-mismatch': 'HashMismatch' };
      const status = fault in statuses ? statuses[fault as keyof typeof statuses] : 'Valid';
      const subject = fault === 'spoof-o' ? 'O=Microsoft Corporation Evil' :
        fault === 'spoof-ou' ? 'OU=O=Microsoft Corporation, O=Example' :
        fault === 'spoof-quoted' ? 'CN="name, O=Microsoft Corporation, test", O=Example' :
          'CN=Microsoft Corporation, O=Microsoft Corporation';
      return JSON.stringify({ status, subject: subjectOverride ?? subject });
    },
  };
  const fakeModule = { exports: {} };
  const modules: Record<string, unknown> = {
    fs: fakeFs, path, child_process: fakeChild, os: { platform: () => platform, tmpdir: () => 'fixture-temp' },
    'node:crypto': { createHash }, './dll-manifest-verify': { loadDllManifest: () => ({ dlls: {} }) }, './vc-runtime': {},
  };
  const context = {
    module: fakeModule,
    require: Object.assign((id: string) => {
      if (!(id in modules)) throw new Error('unexpected import ' + id);
      return modules[id];
    }, { main: platform === 'win32' ? undefined : fakeModule }),
    process: { env: { SystemRoot: 'C:\\Windows', OMSAT_SIGCHECK: inherited }, exit: () => {} },
    console: { log: (line: string) => output.push(line), error: (line: string) => output.push(line) },
    Buffer,
    __dirname: path.dirname(script),
  };
  const subject: { checkAuthenticodeAvailability(): void; verifyMicrosoftSignature(file: string): void } = runInNewContext(
    source + '\n;({checkAuthenticodeAvailability, verifyMicrosoftSignature});', context, { timeout: 2500 },
  );
  let availabilityError = '';
  let fileError = '';
  if (platform === 'win32') {
    try { subject.checkAuthenticodeAvailability(); } catch (error) { availabilityError = String(error); }
    if (!availabilityError) {
      try {
        subject.verifyMicrosoftSignature(path.resolve('fixture', 'msvcp140.dll'));
      } catch (error) {
        fileError = String(error);
      }
    }
  }
  const receiptLine = output.find((line) => line.startsWith('OMSAT_SIGNATURE_RECEIPT '));
  return { calls, otherCommands, availabilityError, fileError, receipt: receiptLine ? JSON.parse(receiptLine.slice('OMSAT_SIGNATURE_RECEIPT '.length)) : null, digest };
}

describe('Windows verifier fail-closed carries', () => {
  it.each(['timeout', 'nonzero-marker', 'embedded-marker'] as const)('rejects incomplete preflight: %s', (fault) => {
    const result = exercise(fault);
    expect(result.availabilityError).toContain('verifier_unavailable');
    expect(result.receipt).toBeNull();
  });

  it('removes an inherited payload path from the availability probe', () => {
    const result = exercise('numeric', 'C:\\evil\\candidate.dll');
    expect(result.availabilityError).toBe('');
    expect(result.calls[0].options.env.OMSAT_SIGCHECK).toBeUndefined();
  });

  it('reaches Unix Python setup without looking for PowerShell on non-Windows builds', () => {
    const result = exercise('timeout', '', 'linux');
    expect(result.otherCommands[0]).toBe('python3 --version');
    expect(result.otherCommands[1]).toContain('-m venv');
    expect(result.calls).toEqual([]);
  });

  it.each([
    'CN=Microsoft Corporation, O=Microsoft Corporation, C=US',
    'CN="Microsoft Corporation, Software", O=Microsoft Corporation, C=US',
    'CN="Software ""Publisher""", O="Microsoft Corporation", C=US',
  ])('accepts a well-formed Microsoft subject: %s', (subject) => {
    const result = exercise('spoof-o', '', 'win32', subject);
    expect(result.fileError).toBe('');
    expect(result.receipt.reason).toBe('verified');
  });

  it.each([
    'CN="Unclosed, O=Microsoft Corporation',
    'CN=Publisher, O=Microsoft Corporation,',
    'CN=Publisher, O=Microsoft Corporation, O=Other',
    'CN=Publisher, O=Microsoft Corporation, invalid',
  ])('rejects a malformed or ambiguous subject: %s', (subject) => {
    const result = exercise('spoof-o', '', 'win32', subject);
    expect(result.fileError).toContain('publisher_rejected');
  });

  it.each([
    ['enobufs', 'no_result'], ['eacces', 'verifier_unavailable'],
    ['numeric', 'no_result'], ['hash-mismatch', 'signature_rejected'], ['unknown-error', 'no_result'],
    ['spoof-o', 'publisher_rejected'], ['spoof-ou', 'publisher_rejected'], ['spoof-quoted', 'publisher_rejected'],
  ] as const)('emits bounded typed evidence for %s', (fault, reason) => {
    const result = exercise(fault);
    expect(result.fileError).toContain(reason);
    expect(result.receipt).toEqual({
      file: 'msvcp140.dll', sha256: result.digest, tool: 'Get-AuthenticodeSignature', reason,
    });
  });
});
