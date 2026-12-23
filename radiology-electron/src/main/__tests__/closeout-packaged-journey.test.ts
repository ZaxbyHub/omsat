import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { readJson, verifyPackagedJourney } = require('../../../../scripts/verify-windows-qualification.cjs');
const { requireClipboard, requireClosed } = require('../../../e2e/journey-controls.cjs');
const root = new URL('../../../../', import.meta.url);
const pins = readJson(new URL('docs/qualification/windows-v1.0.25-pins.json', root));
const loadReceipt = () => readJson(new URL('docs/qualification/windows-v1.0.25-receipt.json', root));

describe('packaged Windows journey evidence', () => {
  it('accepts the installed-candidate journey with both seeded controls detected', () => {
    expect(() => verifyPackagedJourney(pins, loadReceipt())).not.toThrow();
  });

  it.each(['wrongSinkControl', 'leakedTrackControl'] as const)(
    'rejects an undetected %s even when the normal journey passed',
    (control) => {
      const receipt = loadReceipt();
      receipt.runs.journey.jobs.journey.phases[control] = 'missed';
      expect(() => verifyPackagedJourney(pins, receipt)).toThrow('journey.journey phases');
    },
  );

  it('rejects a journey without confirmed cleanup', () => {
    const receipt = loadReceipt();
    receipt.runs.journey.jobs.journey.cleanup = 'unknown';
    expect(() => verifyPackagedJourney(pins, receipt)).toThrow('journey.journey cleanup');
  });

  it('rejects a journey without the post-restart take', () => {
    const receipt = loadReceipt();
    delete receipt.runs.journey.jobs.journey.phases.restartAndSecondTake;
    expect(() => verifyPackagedJourney(pins, receipt)).toThrow('journey.journey phases');
  });

  it('checks the same native sink assertion as the installed journey', () => {
    const note = 'Edited μ review: 2.4 cm. Echo then Écho again.';
    expect(() => requireClipboard(note, note)).not.toThrow();
    expect(() => requireClipboard('OMSAT_JOURNEY_SENTINEL', note)).toThrow('wrong handoff text');
  });

  it('checks the same track closure assertion as the installed journey', () => {
    expect(() => requireClosed(['ended', 'ended'])).not.toThrow();
    expect(() => requireClosed(['ended', 'ended', 'live'])).toThrow('tracks to be closed');
  });

  it.runIf(process.env.OMSAT_RUN_PACKAGED_WINDOWS_JOURNEY === '1')(
    'exercises the verified installer, renderer, model, native clipboard and cleanup',
    async () => {
      if (process.platform !== 'win32' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted'
        || process.env.GITHUB_REPOSITORY !== 'ZaxbyHub/omsat') {
        throw new Error('The installed journey requires the disposable OMSAT Windows runner');
      }
      const script = fileURLToPath(new URL('scripts/omsat-journey/run.ps1', root));
      await new Promise<void>((resolve, reject) => {
        const runner = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', script], {
          cwd: root,
          stdio: 'inherit',
          signal: AbortSignal.timeout(760_000),
        });
        runner.once('error', reject);
        runner.once('close', (code, signal) => {
          if (code === 0 && signal === null) resolve();
          else reject(new Error(`Installed Windows journey ended with code ${code} and signal ${signal}`));
        });
      });
    },
    780_000,
  );
});
