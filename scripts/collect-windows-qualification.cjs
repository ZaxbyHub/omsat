'use strict';

const { writeFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { readJson, verifyReceipt } = require('./verify-windows-qualification.cjs');

const jobs = {
  lifecycle: {
    setup: [],
    steps: ['Qualify staged v1.0.23 and v1.0.25 installers'],
    markers: {
      bothInstallerPins: 'PASS both installers staged and verified in the same job',
      cleanInstall: 'PASS clean candidate install',
      cleanOfflineLaunch: 'PASS offline launch and graceful close, zero active job processes',
      defaultUninstallRetainsData: 'PASS default uninstall removes the application and retains the synthetic vocabulary setting',
      predecessorInstall: 'PASS pinned predecessor install',
      inPlaceUpgradeRetainsData: 'PASS in-place upgrade',
      upgradedOfflineLaunch: 'PASS synthetic vocabulary setting survives upgrade and offline launch',
      optedInUninstallRemovesData: 'PASS opted-in uninstall removes the application and synthetic profile',
    },
    cleanup: 'QUALIFICATION PASS, install trees, registration, profile, process jobs and staging cleaned',
  },
  journey: {
    setup: ['Install locked automation dependencies'],
    steps: ['Exercise installed OMSAT with synthetic inputs'],
    markers: {
      installedEngineReady: 'PASS installed renderer and bundled engine ready',
      captureInterruptAndRetry: 'PASS file-backed take interrupted, missing audio surfaced, and first input track closed',
      editSelectionMeasurementAndCopyScope: 'PASS retry recognized synthetic speech, closed both tracks, blocked Copy during final review, and preserved edit, measurement and selection',
      selectedOccurrenceCorrection: 'PASS Apply once changed only the selected repeated occurrence and preserved the measurement',
      wrongSinkControl: 'PASS wrong-sink control rejects apparent Copy success with the native clipboard unchanged',
      leakedTrackControl: 'PASS leak control rejects an extra live track after the app closes its own tracks',
      deniedThenExactNativeClipboard: 'PASS denied Copy preserved the native sink; Retry copied exactly the final Unicode note',
      restartAndSecondTake: 'PASS engine restart restored readiness and recognized a new take in the same installed profile',
    },
    cleanup: 'Verified synthetic fixture, profile and staging cleanup.',
  },
  runtime: {
    setup: [],
    steps: ['Measure installed v1.0.25 runtime and clean up'],
    markers: { installedRuntimeIdentity: 'Installed runtime identity: ' },
    cleanup: 'Verified probe staging, installation processes and profile cleanup.',
  },
  node: {
    setup: ['Install (reproducible)'],
    phases: {
      vitest: 'Test (vitest)',
      nodeTypecheck: 'Typecheck (every project, incl. preload + vite/vitest configs)',
      webTypecheck: 'Typecheck (every project, incl. preload + vite/vitest configs)',
      build: 'Build (compile smoke; packaging gates live in build:win/mac/linux)',
      offlineStartupNetlog: 'Offline startup net-log (no proxy detection, no network activity)',
      visualSweep: 'Visual smoke and whole-app sweep (win32 pixel baselines)',
    },
  },
  python: {
    setup: ['Install suite dependencies'],
    phases: { fullWorkerSuite: 'Test (pytest)' },
    summary: '965 passed, 2 skipped',
  },
  protocol: {
    setup: ['Install suite dependencies'],
    phases: { workerProtocol: 'Worker-protocol wire e2e' },
    summary: '23 passed in ',
  },
  model: {
    setup: ['Install pinned runtime requirements', 'Install locked desktop qualification dependencies'],
    phases: {
      modelHashVerified: 'Install the model (SHA-256 verified)',
      realWorkerModelSmoke: 'Transcribe the recording through the real worker',
      pairedModelQualification: 'Qualify synthetic clinical meaning and endpoint comparisons',
    },
    steps: ['Check qualification runner binding and cleanup'],
  },
};

function check(condition, label) {
  if (!condition) throw new Error(label);
}

async function readResponse(response, limit) {
  check(response.ok && response.body, 'Could not read Actions evidence: HTTP ' + response.status);
  const chunks = [];
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      check(bytes <= limit, 'Actions evidence exceeded its byte limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

async function github(path, log = false) {
  const signal = AbortSignal.timeout(15000);
  const response = await fetch('https://api.github.com/repos/ZaxbyHub/omsat/' + path, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + process.env.GH_TOKEN,
    },
    redirect: 'manual',
    signal,
  });
  if (log && response.status === 302) {
    const location = new URL(response.headers.get('location'));
    check(location.protocol === 'https:' && !location.username && !location.password,
      'Invalid Actions log redirect');
    return readResponse(await fetch(location, { redirect: 'error', signal }), 4 * 1024 * 1024);
  }
  const data = await readResponse(response, log ? 4 * 1024 * 1024 : 256 * 1024);
  return log ? data : JSON.parse(data);
}

async function verifySuiteCheckout(source, run) {
  check(/^[0-9a-f]{40}$/.test(source) && /^[0-9a-f]{40}$/.test(run.head_sha),
    'Invalid suite checkout identity');
  const comparison = await github('compare/' + source + '...' + run.head_sha);
  const [commit] = comparison.commits ?? [];
  const [file] = comparison.files ?? [];
  check(comparison.status === 'ahead' && comparison.ahead_by === 1 && comparison.behind_by === 0 &&
    comparison.base_commit.sha === source && comparison.merge_base_commit.sha === source &&
    comparison.commits.length === 1 && commit.sha === run.head_sha && commit.parents.length === 1 &&
    commit.parents[0].sha === source && comparison.files.length === 1 &&
    file.filename === run.path && file.status === 'added',
  'The hosted suite checkout must add only the pinned workflow to the candidate source');
}

function hasMarker(log, value) {
  return log.some((line) => line.startsWith(value));
}

function requireMarker(log, value) {
  check(hasMarker(log, value), 'Missing runner evidence: ' + value);
}

function successfulStep(job, name) {
  check(job.steps.some((step) => step.name === name && step.conclusion === 'success'),
    'Missing successful step in job ' + job.id + ': ' + name);
  return 'pass';
}

function releaseBinding(kind, pins, logs) {
  const binding = { source: pins.candidateSource };
  if (kind === 'suites') {
    requireMarker(logs.model, 'Verified exact reference and 15 scoped cases on the worker path.');
    check(logs.model.some((line) => line.trim() === 'MODEL_SHA256: ' + pins.modelSha256),
      'Missing suite model hash');
    return { ...binding, modelSha256: pins.modelSha256 };
  }

  const log = logs[kind];
  const candidate = pins.candidate;
  if (kind === 'lifecycle') {
    requireMarker(log, 'Candidate release source: ' + binding.source);
    for (const installer of [candidate, pins.predecessor]) {
      requireMarker(log, 'Verified ' + installer.asset + ' (' + installer.bytes +
        ' bytes, SHA-256 ' + installer.sha256 + ').');
    }
    return { ...binding, candidate, predecessor: pins.predecessor };
  }
  if (kind === 'journey') {
    requireMarker(log, 'Verified candidate v' + candidate.version + ' SHA-256 ' +
      candidate.sha256 + ', release source ' + binding.source + '.');
    requireMarker(log, 'Verified bundled MedASR model SHA-256 ' + pins.modelSha256 + '.');
    requireMarker(log, 'Packaged app closed with zero active job processes.');
    requireMarker(log, 'Temporary renderer listener removed.');
    return { ...binding, candidate, modelSha256: pins.modelSha256 };
  }

  requireMarker(log, 'Verified candidate installer v' + candidate.version + ' SHA-256 ' + candidate.sha256 + '.');
  const prefix = 'Installed runtime identity: ';
  const measurement = log.find((line) => line.startsWith(prefix));
  check(measurement, 'Missing installed runtime identity');
  const identity = JSON.parse(measurement.slice(prefix.length));
  check(isDeepStrictEqual(identity, pins.runtime), 'Installed runtime identity differs from the pin');
  return { ...binding, candidate, runtime: pins.runtime };
}

async function collectJob(role, id, run) {
  const rule = jobs[role];
  const job = await github('actions/jobs/' + id);
  check(job.id === id && job.run_id === run.id && job.run_attempt === run.run_attempt &&
    job.head_sha === run.head_sha && job.conclusion === 'success' &&
    job.runner_group_name === 'GitHub Actions' && job.labels.some((label) => label.startsWith('windows-')),
  'Unexpected runner or job identity: ' + id);
  for (const name of ['Set up job', ...rule.setup, ...(rule.steps ?? [])]) successfulStep(job, name);
  const rawLog = await github('actions/jobs/' + id + '/logs', true);
  const log = rawLog.split(/\r?\n/).map((line) => line.replace(/^\uFEFF?\d{4}-\d\d-\d\dT\S+ /, ''));
  if (rule.summary) {
    check(log.some((line) => line.startsWith('===') && line.includes(rule.summary)),
      'Missing test summary for ' + role);
  }
  const phases = {};
  for (const [phase, marker] of Object.entries(rule.markers ?? {})) {
    requireMarker(log, marker);
    phases[phase] = phase.endsWith('Control') ? 'detected' : 'pass';
  }
  for (const [phase, step] of Object.entries(rule.phases ?? {})) phases[phase] = successfulStep(job, step);
  requireMarker(log, rule.cleanup ?? 'Cleaning up orphan processes');
  const cleanup = rule.cleanup ? 'verified' : role === 'model' ? 'scratch-removal-verified' : 'runner-teardown';
  return { log, result: { id: job.id, setup: 'success', outcome: job.conclusion, cleanup, phases } };
}

async function main() {
  check(process.platform === 'win32' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.GH_TOKEN,
    'Run the receipt collector on a disposable GitHub-hosted Windows runner');
  check(process.argv.length === 4, 'Usage: node scripts/collect-windows-qualification.cjs <pins> <output>');
  const pins = readJson(process.argv[2]);
  await verifySuiteCheckout(pins.candidateSource, {
    head_sha: pins.runs.suites.head,
    path: pins.runs.suites.workflow,
  });
  const receipt = { schema: pins.schema, runs: {} };
  for (const [kind, pin] of Object.entries(pins.runs)) {
    check(Number.isSafeInteger(pin.run) && Number.isSafeInteger(pin.attempt), 'Invalid pinned run');
    const run = await github('actions/runs/' + pin.run + '/attempts/' + pin.attempt);
    check(run.id === pin.run && run.run_attempt === pin.attempt && run.head_sha === pin.head &&
      run.path === pin.workflow && run.conclusion === 'success', 'Unexpected Actions run identity: ' + pin.run);
    const results = {};
    const logs = {};
    for (const [role, id] of Object.entries(pin.jobs)) {
      check(Number.isSafeInteger(id) && Object.hasOwn(jobs, role), 'Invalid pinned job');
      const { log, result } = await collectJob(role, id, run);
      logs[role] = log;
      results[role] = result;
    }
    receipt.runs[kind] = {
      run: run.id,
      head: run.head_sha,
      binding: releaseBinding(kind, pins, logs),
      jobs: results,
      attempt: run.run_attempt,
      workflow: run.path,
    };
  }
  verifyReceipt(pins, receipt);
  writeFileSync(process.argv[3], JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
