import { describe, expect, it } from 'vitest';
import { runBundle } from './closeout-build-harness';

describe('Windows verifier preflight', () => {
  for (const failure of ['start', 'load', 'empty'] as const) {
    it(`stops before destructive setup and dependency installation when verifier ${failure} fails`, () => {
      const result = runBundle({ preflight: failure });
      expect(result.exit).toBe(1);
      expect(result.verifierOptions).toHaveLength(1);
      expect(result.output.join('\n')).toContain('verifier_unavailable');
      expect(result.calls.filter((call) => /pip install|-m venv|rmSync/.test(call))).toEqual([]);
      expect(result.output.join('\n')).not.toContain('OMSAT_SIGNATURE_RECEIPT');
    });
  }
});
