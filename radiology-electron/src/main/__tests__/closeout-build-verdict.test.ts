import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { runBundle } from './closeout-build-harness';

describe('Windows runtime signature results', () => {
  it('continues after a valid Microsoft signature and records the file identity', () => {
    const result = runBundle({});
    expect(result.exit).toBe(0);
    expect(result.peChecks).toBe(1);
    expect(result.calls.some((call) => call.includes('ALL_IMPORTS_OK'))).toBe(true);
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0]).toMatchObject({ reason: 'verified', file: 'msvcp140.dll', sha256: result.payloadHash });
    expect(result.signaturePaths).toEqual([path.resolve('python-runtime', 'Scripts', 'msvcp140.dll')]);
    expect(result.verifierOptions.every((options) => Number(options.timeout) > 0 && Number(options.maxBuffer) > 0)).toBe(true);
  });

  for (const [fileResult, reason] of [
    ['rejected', 'signature_rejected'],
    ['publisher', 'publisher_rejected'],
    ['empty', 'no_result'],
    ['malformed', 'no_result'],
    ['unknown-status', 'no_result'],
    ['nonzero', 'no_result'],
    ['timeout', 'no_result'],
    ['unavailable', 'verifier_unavailable'],
    ['changed', 'payload_changed'],
  ] as const) {
    it(`fails closed and identifies ${fileResult}`, () => {
      const result = runBundle({ fileResult });
      expect(result.exit).toBe(1);
      expect(result.calls.some((call) => call.includes('ALL_IMPORTS_OK'))).toBe(false);
      expect(result.receipts).toHaveLength(1);
      expect(result.receipts[0]).toMatchObject({ reason, file: 'msvcp140.dll', sha256: result.payloadHash });
    });
  }

  it('rejects an invalid PE image before asking for its signature', () => {
    const result = runBundle({ badPe: true });
    expect(result.exit).toBe(1);
    expect(result.signaturePaths).toEqual([]);
  });
});
