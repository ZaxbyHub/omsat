import { expect, test } from 'vitest';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { launchSession, type Session } from './closeout-electron-helper';
import { cleanupModelCapture } from './closeout-model-cleanup';

const execFileAsync = promisify(execFile);
const MODEL_SHA256 = '2c20f03265ee6144c566fd18b0f7bbb4f0d005d11ce9440dd641920210f4c33a';
const HASH = /^[0-9a-f]{64}$/;
const LIMIT = 64 * 1024;

function binding(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error('Missing required binding: ' + name);
  return value;
}
function digest(data: Buffer): string { return createHash('sha256').update(data).digest('hex'); }
async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
function readBounded(path: string): Buffer {
  const size = statSync(path).size;
  if (size <= 0 || size > LIMIT) throw new Error('Invalid manifest size');
  return readFileSync(path);
}
function childPath(root: string, path: string): string {
  if (isAbsolute(path)) throw new Error('Expected relative fixture path');
  const actual = realpathSync(resolve(root, path));
  const rel = relative(realpathSync(root), actual);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Fixture escapes corpus directory');
  return actual;
}
function wavDuration(path: string, samples: number): number {
  if (statSync(path).size > 32 * 1024 * 1024) throw new Error('WAV exceeds size limit');
  const data = readFileSync(path);
  if (data.length > 32 * 1024 * 1024 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Invalid WAV');
  let offset = 12, rate = 0, channels = 0, bits = 0, format = 0, dataBytes = -1;
  while (offset + 8 <= data.length) {
    const tag = data.toString('ascii', offset, offset + 4), size = data.readUInt32LE(offset + 4);
    offset += 8;
    if (offset + size > data.length) throw new Error('Truncated WAV chunk');
    if (tag === 'fmt ' && size >= 16) {
      format = data.readUInt16LE(offset); channels = data.readUInt16LE(offset + 2);
      rate = data.readUInt32LE(offset + 4); bits = data.readUInt16LE(offset + 14);
    }
    if (tag === 'data') dataBytes = size;
    offset += size + (size % 2);
  }
  if (format !== 1 || channels !== 1 || bits !== 16 || rate !== 16000 || dataBytes !== samples * 2 || samples <= 0 || samples > 16000 * 120) throw new Error('WAV does not match declared 16 kHz mono PCM samples');
  return samples * 1000 / rate;
}

// Read-only, bounded observer: inspect only the owned Electron process tree.
const observer = [
  'import importlib.util, json, sys, psutil',
  'from pathlib import Path',
  'owner = psutil.Process(int(sys.argv[1]))',
  'root = Path(sys.argv[2]).resolve()',
  'launcher = int(sys.argv[3])',
  'assert owner.pid == launcher or any(p.pid == launcher for p in owner.parents())',
  'assert any(Path(a).resolve() == root for a in owner.cmdline()[1:] if not a.startswith("--"))',
  'target = (root / "python" / "inference_worker.py").resolve()',
  'children = owner.children(recursive=True)',
  'assert len(children) < 64',
  'def match(p):',
  ' try: return any(Path(a).resolve() == target for a in p.cmdline())',
  ' except (psutil.NoSuchProcess, psutil.AccessDenied): return False',
  'matches = [p for p in children if match(p)]',
  'leaves = [p for p in matches if not any(q.ppid() == p.pid for q in matches)]',
  'assert len(leaves) == 1',
  'worker = leaves[0]',
  'assert worker.is_running() and any(p.pid == owner.pid for p in worker.parents())',
  'env = worker.environ()',
  'keys = ("INFERENCE_BACKEND", "OMSAT_NUM_THREADS", "SHERPA_NUM_THREADS", "OMSAT_ABBREVIATIONS", "OMSAT_SPELL_CORRECT")',
  'spec = importlib.util.spec_from_file_location("cleanup", sys.argv[4])',
  'cleanup = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(cleanup)',
  'app_ticks = cleanup.observe(owner.pid)',
  'ticks = cleanup.observe(worker.pid)',
  'assert worker.is_running() and worker.create_time() in ((ticks - 116444736000000000) / 10000000.0, ticks / 10000000.0 - 11644473600.0)',
  'print(json.dumps({"app_ticks": str(app_ticks), "pid": worker.pid, "created": worker.create_time(), "ticks": str(ticks), "env": {k: env.get(k) for k in keys}}))',
].join('\n');
async function inspect(session: Session, appDir: string, python: string) {
  const appIdentity = await session.app.evaluate(({ app }) => ({ pid: process.pid, profile: app.getPath('userData') }));
  const launchedPid = session.app.process().pid;
  if (!Number.isSafeInteger(launchedPid) || realpathSync(appIdentity.profile).toLowerCase() !== realpathSync(session.profile).toLowerCase()) throw new Error('Electron process/profile mismatch');
  const { stdout } = await execFileAsync(python, ['-I', '-B', '-c', observer, String(appIdentity.pid), appDir, String(launchedPid), join(appDir, 'python', 'closeout_model_cleanup.py')], { timeout: 5000, maxBuffer: 4096, windowsHide: true });
  const worker = JSON.parse(stdout) as { app_ticks: string; pid: number; created: number; ticks: string; env: Record<string, string | null> };
  if (!/^[1-9][0-9]{0,19}$/.test(worker.app_ticks) || !Number.isSafeInteger(worker.pid) || worker.pid <= 0 || !Number.isFinite(worker.created) || !/^[0-9]{1,20}$/.test(worker.ticks)) throw new Error('Invalid worker identity');
  return { appPid: appIdentity.pid, appTicks: worker.app_ticks, worker };
}

test.skipIf(process.env.OMSAT_REQUIRE_CLOSEOUT_REAL_CAPTURE !== '1')('capture real file-backed Electron cases', async () => {
  const corpusPath = resolve(binding('OMSAT_CLOSEOUT_CORPUS'));
  const artifactRoot = realpathSync(binding('OMSAT_CLOSEOUT_ARTIFACT_ROOT'));
  const runId = binding('OMSAT_CLOSEOUT_RUN_ID');
  const appDir = realpathSync(binding('OMSAT_TEST_APP_DIR'));
  const python = binding('OMSAT_TEST_PYTHON');
  if (!isAbsolute(python) || !existsSync(python)) throw new Error('OMSAT_TEST_PYTHON must be an existing absolute path');
  const corpusBytes = readBounded(corpusPath);
  const corpus = JSON.parse(corpusBytes.toString('utf8')) as { effective_config_sha256: string; default_config_sha256: string; evaluation_cases: Array<{ case_id: string; case_sha256: string; audio: string; samples: number; expected_text: string }> };
  const config = (omsatThreads: number | string, sherpaThreads: number | string) => digest(Buffer.from(JSON.stringify({ abbreviation_expansion: false, inference_backend: 'sherpa', omsat_num_threads: omsatThreads, sherpa_num_threads: sherpaThreads, spell_correction: false })));
  if (corpus.effective_config_sha256 !== config(2, 2) || corpus.default_config_sha256 !== config('cpu_derived', 'derived')) throw new Error('Corpus configuration digest does not match capture contract');
  if (!HASH.test(corpus.effective_config_sha256) || !HASH.test(corpus.default_config_sha256) || !Array.isArray(corpus.evaluation_cases) || corpus.evaluation_cases.length < 1 || corpus.evaluation_cases.length > 16) throw new Error('Invalid corpus bindings');
  const ids = new Set<string>();
  const cases = corpus.evaluation_cases.map(c => {
    if (typeof c.case_id !== 'string' || !c.case_id || ids.has(c.case_id) || !HASH.test(c.case_sha256) || typeof c.audio !== 'string' || typeof c.expected_text !== 'string' || !Number.isSafeInteger(c.samples)) throw new Error('Invalid corpus case');
    ids.add(c.case_id);
    const audio = childPath(dirname(corpusPath), c.audio);
    return { ...c, audio, duration: wavDuration(audio, c.samples) };
  });
  const model = join(appDir, 'data', 'models', 'medasr-onnx', 'model.int8.onnx');
  const rows: Array<Record<string, unknown>> = [];
  const originalWav = process.env.OMSAT_TEST_MIC_WAV;
  let firstApp = 0, firstWorker = 0, firstAppTicks = '', firstWorkerTicks = '';
  try {
    for (const [index, item] of cases.entries()) {
      const audioBefore = await fileDigest(item.audio);
      if (audioBefore !== item.case_sha256) throw new Error('Wrong synthetic fixture bytes');
      const before = await fileDigest(model);
      if (before !== MODEL_SHA256) throw new Error('Unexpected model asset before spawn');
      process.env.OMSAT_TEST_MIC_WAV = item.audio;
      let session: Session | undefined;
      let identity: Awaited<ReturnType<typeof inspect>> | undefined;
      let editor = '', finalizeMs = 0;
      const errors: unknown[] = [];
      try {
        session = await launchSession();
        identity = await inspect(session, appDir, python);
        const env = identity.worker.env;
        if (env.INFERENCE_BACKEND !== 'sherpa' || env.OMSAT_NUM_THREADS !== '2' || env.SHERPA_NUM_THREADS !== '2' || env.OMSAT_ABBREVIATIONS != null || env.OMSAT_SPELL_CORRECT != null) throw new Error('Worker configuration does not match capture contract');
        const backend = await session.page.evaluate(() => window.electronAPI.getBackendInfo());
        if (!backend.ready || backend.device !== 'CPU (sherpa-onnx)' || backend.model !== 'MedASR CTC INT8 (sherpa-onnx)') throw new Error('Worker did not report ready Sherpa backend');
        const note = session.page.getByRole('textbox', { name: 'Transcript' });
        const start = session.page.getByRole('button', { name: 'Start Recording' });
        const stop = session.page.getByRole('button', { name: 'Stop Recording' });
        if ((await note.inputValue()).trim()) throw new Error('New profile has nonempty transcript');
        await start.click();
        await stop.waitFor({ state: 'visible', timeout: 10000 });
        await session.page.waitForTimeout(item.duration + 500);
        const started = performance.now();
        await stop.click();
        await start.waitFor({ state: 'visible', timeout: 30000 });
        // The renderer may commit asynchronously after the control becomes ready.
        try { await expect.poll(async () => (await note.inputValue()).trim(), { timeout: 30000 }).not.toBe(''); } catch { /* empty completion is a failed row */ }
        editor = await note.inputValue();
        finalizeMs = performance.now() - started;
        const again = await inspect(session, appDir, python);
        if (again.appPid !== identity.appPid || again.appTicks !== identity.appTicks || again.worker.pid !== identity.worker.pid || again.worker.created !== identity.worker.created || again.worker.ticks !== identity.worker.ticks) throw new Error('Worker changed during case');
        const finalBackend = await session.page.evaluate(() => window.electronAPI.getBackendInfo());
        if (!finalBackend.ready || finalBackend.device !== backend.device || finalBackend.model !== backend.model) throw new Error('Backend changed during case');
      } catch (error) {
        errors.push(error);
      } finally {
        if (session) {
          const ownedSession = session;
          await cleanupModelCapture({
            close: () => ownedSession.close(),
            verifyWorker: async () => {
              // Before worker observation, cleanup depends on the verified outer job.
              if (identity) await execFileAsync(python, ['-I', '-B', join(appDir, 'python', 'closeout_model_cleanup.py'), String(identity.worker.pid), identity.worker.ticks], { timeout: 16000, maxBuffer: 4096, windowsHide: true });
            },
            removeProfile: () => {
              const profile = realpathSync(ownedSession.profile);
              const rel = relative(realpathSync(tmpdir()), profile);
              if (!rel || rel.startsWith('..') || isAbsolute(rel) || !rel.startsWith('omsat-discard-')) throw new Error('Refusing to remove unexpected profile');
              rmSync(profile, { recursive: true, maxRetries: 3, retryDelay: 150 });
            },
          }, errors);
        } else if (errors.length) {
          // Launch failed before ownership was returned; the outer job owns descendants.
          throw new AggregateError(errors, 'Model capture launch failed');
        }
      }
      if (!identity) throw new Error('Missing worker identity');
      const after = await fileDigest(model);
      if (after !== before) throw new Error('Model asset changed during session');
      if (!firstApp) { firstApp = identity.appPid; firstWorker = identity.worker.pid; firstAppTicks = identity.appTicks; firstWorkerTicks = identity.worker.ticks; }
      if (await fileDigest(item.audio) !== audioBefore) throw new Error('Audio fixture changed during session');
      const record = { run_id: runId, path: 'electron', case_id: item.case_id, case_sha256: item.case_sha256, audio_sha256: audioBefore, expected_text: item.expected_text, editor_text: editor, app_pid: identity.appPid, app_ticks: identity.appTicks, worker_pid: identity.worker.pid, worker_ticks: identity.worker.ticks, finalize_ms: finalizeMs };
      const recordBytes = Buffer.from(JSON.stringify(record) + '\n');
      const recordPath = 'electron.case-' + index + '.capture.json';
      writeFileSync(join(artifactRoot, recordPath), recordBytes, { flag: 'wx' });
      rows.push({ ...record, capture_path: recordPath, capture_sha256: digest(recordBytes), status: editor.trim() ? 'passed' : 'failed' });
    }
  } finally {
    if (originalWav === undefined) delete process.env.OMSAT_TEST_MIC_WAV; else process.env.OMSAT_TEST_MIC_WAV = originalWav;
  }
  const capture = Buffer.from(JSON.stringify({ run_id: runId, path: 'electron', case_rows: rows }) + '\n');
  const capturePath = 'electron.capture.json';
  writeFileSync(join(artifactRoot, capturePath), capture, { flag: 'wx' });
  const receipt = { run_id: runId, path: 'electron', backend: 'sherpa', app_pid: firstApp, app_ticks: firstAppTicks, worker_pid: firstWorker, worker_ticks: firstWorkerTicks, model_sha256: MODEL_SHA256, asset_sha256: MODEL_SHA256, asset_sha256_before_spawn: MODEL_SHA256, asset_sha256_after_exit: MODEL_SHA256, effective_config_sha256: corpus.effective_config_sha256, default_config_sha256: corpus.default_config_sha256, corpus_sha256: digest(corpusBytes), capture_path: capturePath, capture_sha256: digest(capture), case_rows: rows };
  writeFileSync(join(artifactRoot, 'electron.receipt.json'), JSON.stringify(receipt) + '\n', { flag: 'wx' });
}, 16 * 120000);
