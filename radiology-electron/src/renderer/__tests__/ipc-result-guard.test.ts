// Guardrail (issue #18, Phase 4.2 — defect class: "an async boundary resolves
// failure as success-shaped data and the renderer trusts it").
//
// Every renderer call site of an IPC method whose result carries the
// IpcFailure envelope MUST handle the envelope: an isIpcFailure check, a
// .catch, a .error inspection, or a try block within the call's immediate
// statement window. Scanner lives in src/lib/ipcEnvelopeScan.ts so the same
// predicate can be demonstrated RED against the base sources (see the
// trace's repro/guard-base-demo.mts and 08a evidence).
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { scanEnvelopeCallSites } from '../src/lib/ipcEnvelopeScan';

describe('IPC envelope guardrail (issue #18, F-057 defect class)', () => {
  it('every envelope-bearing window.electronAPI call site in renderer sources handles the IpcFailure envelope', () => {
    const failures = scanEnvelopeCallSites(join(__dirname, '../src'));
    expect(failures, failures.join('\n')).toEqual([]);
  });
});
