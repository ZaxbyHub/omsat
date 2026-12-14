import { describe, expect, it } from 'vitest';
import { cleanupModelCapture } from './closeout-model-cleanup';

describe('model capture teardown', () => {
  it('runs verification and profile removal after close fails and preserves every error', async () => {
    const calls: string[] = [];
    const original = new Error('capture'), close = new Error('close'), worker = new Error('worker'), profile = new Error('profile');
    try {
      await cleanupModelCapture({
        close: async () => { calls.push('close'); throw close; },
        verifyWorker: async () => { calls.push('worker'); throw worker; },
        removeProfile: () => { calls.push('profile'); throw profile; },
      }, [original]);
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([original, close, worker, profile]);
    }
    expect(calls).toEqual(['close', 'worker', 'profile']);
  });

  it('fails on forced cleanup without a primary error', async () => {
    const forced = new Error('worker required forced termination');
    await expect(cleanupModelCapture({ close: async () => {}, verifyWorker: async () => { throw forced; }, removeProfile: () => {} }))
      .rejects.toMatchObject({ errors: [forced] });
  });
});
