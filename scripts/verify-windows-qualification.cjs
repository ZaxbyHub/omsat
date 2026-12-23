#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { isDeepStrictEqual } = require('node:util');

const suiteCleanup = {
  node: 'runner-teardown',
  python: 'runner-teardown',
  protocol: 'runner-teardown',
  model: 'scratch-removal-verified',
};

const phases = {
  lifecycle: {
    lifecycle: {
      bothInstallerPins: 'pass',
      cleanInstall: 'pass',
      cleanOfflineLaunch: 'pass',
      defaultUninstallRetainsData: 'pass',
      predecessorInstall: 'pass',
      inPlaceUpgradeRetainsData: 'pass',
      upgradedOfflineLaunch: 'pass',
      optedInUninstallRemovesData: 'pass',
    },
  },
  journey: {
    journey: {
      installedEngineReady: 'pass',
      captureInterruptAndRetry: 'pass',
      editSelectionMeasurementAndCopyScope: 'pass',
      selectedOccurrenceCorrection: 'pass',
      wrongSinkControl: 'detected',
      leakedTrackControl: 'detected',
      deniedThenExactNativeClipboard: 'pass',
      restartAndSecondTake: 'pass',
    },
  },
  runtime: {
    runtime: { installedRuntimeIdentity: 'pass' },
  },
  suites: {
    node: {
      vitest: 'pass',
      nodeTypecheck: 'pass',
      webTypecheck: 'pass',
      build: 'pass',
      offlineStartupNetlog: 'pass',
      visualSweep: 'pass',
    },
    python: { fullWorkerSuite: 'pass' },
    protocol: { workerProtocol: 'pass' },
    model: {
      modelHashVerified: 'pass',
      realWorkerModelSmoke: 'pass',
      pairedModelQualification: 'pass',
    },
  },
};

function requireThat(condition, label) {
  if (!condition) throw new Error(label);
}

function object(value, keys, label) {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort()),
  label + ' has missing or unexpected fields');
}

function matches(actual, expected, label) {
  requireThat(isDeepStrictEqual(actual, expected), label + ' does not match');
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function digest(value, length) {
  return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);
}

function checkInstaller(installer, label) {
  object(installer, ['version', 'asset', 'bytes', 'sha256'], label);
  requireThat(typeof installer.version === 'string' && /^\d+\.\d+\.\d+$/.test(installer.version),
    label + ' has an invalid version');
  requireThat(installer.asset === 'OMSAT-C-' + installer.version + '-setup.exe' &&
    positiveInteger(installer.bytes) && digest(installer.sha256, 64),
  label + ' has an invalid installer identity');
}

function validatePins(pins) {
  object(pins, ['schema', 'candidateSource', 'candidate', 'predecessor', 'modelSha256', 'runtime', 'runs'], 'pins');
  matches(pins.schema, 1, 'pins schema');
  requireThat(digest(pins.candidateSource, 40) && digest(pins.modelSha256, 64),
    'pins have an invalid source or model identity');
  checkInstaller(pins.candidate, 'candidate pin');
  checkInstaller(pins.predecessor, 'predecessor pin');
  requireThat(pins.candidate.version !== pins.predecessor.version &&
    pins.candidate.sha256 !== pins.predecessor.sha256, 'installer pins must be distinct');
  object(pins.runtime, ['algorithm', 'payloadFiles', 'manifestBytes', 'sha256', 'interpreterSha256'], 'runtime pin');
  matches(pins.runtime.algorithm, 'sha256-installed-payload-manifest-v1', 'runtime algorithm');
  requireThat(positiveInteger(pins.runtime.payloadFiles) && positiveInteger(pins.runtime.manifestBytes) &&
    digest(pins.runtime.sha256, 64) && digest(pins.runtime.interpreterSha256, 64), 'invalid runtime pin');
  object(pins.runs, Object.keys(phases), 'pinned runs');
  const runIds = new Set();
  const jobIds = new Set();
  for (const [kind, pin] of Object.entries(pins.runs)) {
    object(pin, ['run', 'attempt', 'workflow', 'head', 'jobs'], kind + ' pin');
    requireThat(positiveInteger(pin.run) && positiveInteger(pin.attempt) &&
      typeof pin.workflow === 'string' && /^\.github\/workflows\/[a-z0-9-]+\.ya?ml$/.test(pin.workflow) &&
      digest(pin.head, 40) && !runIds.has(pin.run),
      kind + ' has an invalid or duplicated run identity');
    runIds.add(pin.run);
    object(pin.jobs, Object.keys(phases[kind]), kind + ' pinned jobs');
    for (const id of Object.values(pin.jobs)) {
      requireThat(positiveInteger(id) && !jobIds.has(id), 'invalid or duplicated job identity');
      jobIds.add(id);
    }
  }
}

function bindings(kind, pins) {
  const identity = { source: pins.candidateSource };
  if (kind !== 'suites') identity.candidate = pins.candidate;
  if (kind === 'lifecycle') identity.predecessor = pins.predecessor;
  if (kind === 'journey' || kind === 'suites') identity.modelSha256 = pins.modelSha256;
  if (kind === 'runtime') identity.runtime = pins.runtime;
  return identity;
}

function verifyRun(kind, run, pins) {
  object(run, ['run', 'attempt', 'workflow', 'head', 'binding', 'jobs'], kind + ' receipt');
  const pin = pins.runs[kind];
  matches(run.run, pin.run, kind + ' run ID');
  matches(run.attempt, pin.attempt, kind + ' run attempt');
  matches(run.workflow, pin.workflow, kind + ' workflow path');
  matches(run.head, pin.head, kind + ' run head');
  matches(run.binding, bindings(kind, pins), kind + ' candidate binding');
  object(run.jobs, Object.keys(phases[kind]), kind + ' job results');
  for (const [role, job] of Object.entries(run.jobs)) {
    const label = kind + '.' + role;
    object(job, ['id', 'setup', 'outcome', 'cleanup', 'phases'], label);
    matches(job.id, pin.jobs[role], label + ' job ID');
    matches(job.setup, 'success', label + ' setup');
    matches(job.outcome, 'success', label + ' outcome');
    matches(job.cleanup, kind === 'suites' ? suiteCleanup[role] : 'verified', label + ' cleanup');
    matches(job.phases, phases[kind][role], label + ' phases');
  }
}

function verifyReceipt(pins, receipt) {
  validatePins(pins);
  object(receipt, ['schema', 'runs'], 'receipt');
  matches(receipt.schema, pins.schema, 'receipt schema');
  object(receipt.runs, Object.keys(phases), 'receipt runs');
  for (const [kind, run] of Object.entries(receipt.runs)) verifyRun(kind, run, pins);
}

function verifyPackagedJourney(pins, receipt) {
  validatePins(pins);
  requireThat(receipt?.schema === pins.schema, 'journey receipt schema does not match');
  verifyRun('journey', receipt.runs?.journey, pins);
}

function readJson(path) {
  const limit = 64 * 1024;
  const fd = fs.openSync(path, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    requireThat(size > 0 && size <= limit, 'invalid qualification JSON size: ' + path);
    const data = Buffer.alloc(size);
    requireThat(fs.readSync(fd, data, 0, size, 0) === size, 'incomplete read: ' + path);
    const source = data.toString('utf8').replace(/\r\n/g, '\n');
    const result = JSON.parse(source);
    requireThat(source === JSON.stringify(result, null, 2) + '\n',
      'qualification JSON must use the canonical receipt encoding: ' + path);
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

if (require.main === module) {
  try {
    requireThat(process.argv.length === 4,
      'usage: node scripts/verify-windows-qualification.cjs <pins.json> <receipt.json>');
    verifyReceipt(readJson(process.argv[2]), readJson(process.argv[3]));
    console.log('Windows qualification receipt verified');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { readJson, verifyPackagedJourney, verifyReceipt };
