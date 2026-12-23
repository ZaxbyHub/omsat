import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { readJson, verifyReceipt } = require('../../../../scripts/verify-windows-qualification.cjs');
const root = new URL('../../../../', import.meta.url);
const pins = readJson(new URL('qualification/windows-v1.0.25-pins.json', root));
const loadReceipt = () => readJson(new URL('qualification/windows-v1.0.25-receipt.json', root));

describe('Windows qualification receipt', () => {
  it('accepts the complete recorded qualification for the pinned release', () => {
    expect(() => verifyReceipt(pins, loadReceipt())).not.toThrow();
  });

  it.each(['candidate', 'predecessor'] as const)('rejects a different %s installer hash', (role) => {
    const receipt = loadReceipt();
    receipt.runs.lifecycle.binding[role].sha256 = '0'.repeat(64);
    expect(() => verifyReceipt(pins, receipt)).toThrow('lifecycle candidate binding');
  });

  it('rejects a suite from another candidate source', () => {
    const receipt = loadReceipt();
    receipt.runs.suites.binding.source = '0'.repeat(40);
    expect(() => verifyReceipt(pins, receipt)).toThrow('suites candidate binding');
  });

  it('rejects runtime identity drift', () => {
    const receipt = loadReceipt();
    receipt.runs.runtime.binding.runtime.sha256 = '0'.repeat(64);
    expect(() => verifyReceipt(pins, receipt)).toThrow('runtime candidate binding');
  });

  it('rejects model identity drift', () => {
    const receipt = loadReceipt();
    receipt.runs.journey.binding.modelSha256 = '0'.repeat(64);
    expect(() => verifyReceipt(pins, receipt)).toThrow('journey candidate binding');
  });

  it('rejects missing evidence for opt-in data removal', () => {
    const receipt = loadReceipt();
    delete receipt.runs.lifecycle.jobs.lifecycle.phases.optedInUninstallRemovesData;
    expect(() => verifyReceipt(pins, receipt)).toThrow('lifecycle.lifecycle phases');
  });

  it('rejects a skipped required check even when the job succeeded', () => {
    const receipt = loadReceipt();
    receipt.runs.suites.jobs.node.phases.webTypecheck = 'skipped';
    expect(() => verifyReceipt(pins, receipt)).toThrow('suites.node phases');
  });

  it('rejects a failed leg with an apparent passing phase', () => {
    const receipt = loadReceipt();
    receipt.runs.suites.jobs.python.outcome = 'failure';
    expect(() => verifyReceipt(pins, receipt)).toThrow('suites.python outcome');
  });

  it('rejects a setup error with an apparent passing result', () => {
    const receipt = loadReceipt();
    receipt.runs.lifecycle.jobs.lifecycle.setup = 'failure';
    expect(() => verifyReceipt(pins, receipt)).toThrow('lifecycle.lifecycle setup');
  });

  it.each(['node', 'python', 'protocol', 'model'] as const)(
    'rejects an unqualified cleanup claim for the %s suite',
    (role) => {
      const receipt = loadReceipt();
      receipt.runs.suites.jobs[role].cleanup = 'verified';
      expect(() => verifyReceipt(pins, receipt)).toThrow(`suites.${role} cleanup`);
    },
  );

  it('rejects evidence from another workflow head or job', () => {
    const receipt = loadReceipt();
    receipt.runs.suites.head = receipt.runs.journey.head;
    expect(() => verifyReceipt(pins, receipt)).toThrow('suites run head');
    receipt.runs.suites.head = pins.runs.suites.head;
    receipt.runs.suites.jobs.python.id = receipt.runs.suites.jobs.protocol.id;
    expect(() => verifyReceipt(pins, receipt)).toThrow('suites.python job ID');
  });

  it('rejects evidence from another workflow or attempt', () => {
    const receipt = loadReceipt();
    receipt.runs.suites.attempt++;
    expect(() => verifyReceipt(pins, receipt)).toThrow('suites run attempt');
    receipt.runs.suites.attempt = pins.runs.suites.attempt;
    receipt.runs.suites.workflow = receipt.runs.journey.workflow;
    expect(() => verifyReceipt(pins, receipt)).toThrow('suites workflow path');
  });
});
