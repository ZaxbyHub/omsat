import { _electron, type ElectronApplication, type Page } from 'playwright';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export interface Session {
  app: ElectronApplication;
  page: Page;
  profile: string;
  close: () => Promise<void>;
}

export async function launchSession(profile?: string): Promise<Session> {
  const appDir = process.env.OMSAT_TEST_APP_DIR;
  const wav = process.env.OMSAT_TEST_MIC_WAV;
  if (!appDir || !wav) throw new Error('Set OMSAT_TEST_APP_DIR and OMSAT_TEST_MIC_WAV');
  for (const f of [appDir, wav]) if (!existsSync(f)) throw new Error('Required test path absent: ' + f);
  const root = realpathSync(tmpdir());
  const ownedProfile = profile ?? mkdtempSync(join(root, 'omsat-discard-'));
  if (!resolve(ownedProfile).startsWith(root + sep)) throw new Error('Profile must remain under the temporary directory');
  mkdirSync(join(ownedProfile, 'roam'), { recursive: true });
  mkdirSync(join(ownedProfile, 'local'), { recursive: true });
  const executable = (await import('electron')).default as unknown as string;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string' && key !== 'ELECTRON_RUN_AS_NODE' && key !== 'ELECTRON_RENDERER_URL') env[key] = value;
  }
  env.APPDATA = join(ownedProfile, 'roam');
  env.LOCALAPPDATA = join(ownedProfile, 'local');
  const app = await _electron.launch({
    executablePath: executable, cwd: appDir, timeout: 40000,
    args: [appDir, '--user-data-dir=' + ownedProfile, '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream', '--use-file-for-fake-audio-capture=' + wav + '%noloop'],
    env,
  });
  const child = app.process();
  let page: Page;
  try {
    page = await app.firstWindow({ timeout: 25000 });
    page.setDefaultTimeout(5000);
    await page.getByText('Ready', { exact: true }).first().waitFor({ timeout: 45000 });
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await new Promise<void>((done) => { if (child.exitCode !== null || child.signalCode !== null) return done(); const timer = setTimeout(done, 4000); child.once('exit', () => { clearTimeout(timer); done(); }); });
    throw error;
  }
  return { app, page, profile: ownedProfile, close: async () => {
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    const waitForExit = (ms: number) => new Promise<boolean>((done) => {
      if (exited()) return done(true);
      const onExit = () => { clearTimeout(timer); done(true); };
      const timer = setTimeout(() => { child.removeListener('exit', onExit); done(false); }, ms);
      child.once('exit', onExit);
    });

    if (exited()) return;
    try {
      // Normal quit runs worker cleanup. Calling app.exit() bypasses that
      // path and can leave a worker alive until the outer job ends.
      await app.evaluate(({ app }) => { setImmediate(() => app.quit()); });
      if (!page.isClosed()) {
        const confirm = page.getByRole('dialog', { name: 'Close OMSAT-C?' });
        await confirm.getByRole('button', { name: 'Discard' }).click({ timeout: 2500 }).catch(() => undefined);
      }
      if (!(await waitForExit(6000))) throw new Error('Owned Electron process did not quit');
    } finally {
      if (!exited()) {
        child.kill();
        if (!(await waitForExit(5000))) throw new Error('Owned Electron process did not exit after stop');
      }
    }
  } };
}

export async function invokeRole(app: ElectronApplication, role: string): Promise<boolean> {
  return app.evaluate(({ Menu, BrowserWindow }, name) => {
    const win = BrowserWindow.getAllWindows()[0];
    const item = Menu.getApplicationMenu()?.items.flatMap(i => i.submenu?.items ?? []).find(i => i.role === name);
    if (!item || !win) return false;
    item.click({}, win, win.webContents);
    return true;
  }, role);
}

/** Hold the real worker of this test Electron instance until the prompt is checked. */
export async function pauseOwnedWorker(session: Session) {
  const python = process.env.OMSAT_TEST_PYTHON;
  if (!python || resolve(python) !== python || !existsSync(python)) {
    throw new Error('The native validation launcher must set the absolute OMSAT_TEST_PYTHON');
  }
  const identity = await session.app.evaluate(({ app }) => ({ pid: process.pid, profile: app.getPath('userData') }));
  const ownedPid = session.app.process().pid;
  const profileMatches = realpathSync(identity.profile).toLowerCase() === realpathSync(session.profile).toLowerCase();
  if (!Number.isSafeInteger(ownedPid) || !profileMatches) {
    throw new Error('Disposable Electron identity mismatch (application pid: ' + identity.pid + ', launched pid: ' + ownedPid + ', profile match: ' + profileMatches + ')');
  }
  const release = join(session.profile, 'resume-worker');
  if (existsSync(release)) throw new Error('Unexpected prior worker pause in this profile');
  const script = [
    'import sys, time, psutil',
    'from pathlib import Path',
    'owner = psutil.Process(int(sys.argv[1]))',
    'root = Path(sys.argv[3]).resolve()',
    'assert owner.name().lower() == "electron.exe", "Unexpected owner executable"',
    'launcher = int(sys.argv[4])',
    'assert owner.pid == launcher or any(p.pid == launcher for p in owner.parents()), "Electron is outside the launched process tree"',
    'assert any(Path(a).resolve() == root for a in owner.cmdline()[1:] if not a.startswith("--")), "Unexpected Electron app directory"',
    'target = (root / "python" / "inference_worker.py").resolve()',
    'children = owner.children(recursive=True)',
    'assert len(children) < 64',
    'def matched(p):',
    ' try: return any(Path(arg).name == target.name and Path(arg).resolve() == target for arg in p.cmdline())',
    ' except (psutil.NoSuchProcess, psutil.AccessDenied): return False',
    'matches = [p for p in children if matched(p)]',
    'leaves = [p for p in matches if not any(q.ppid() == p.pid for q in matches)]',
    'assert len(leaves) == 1',
    'worker = leaves[0]',
    'assert worker.is_running() and any(p.pid == owner.pid for p in worker.parents())',
    'stop_at = time.monotonic() + 10',
    'worker.suspend()',
    'try:',
    ' print("PAUSED", flush=True)',
    ' while time.monotonic() < stop_at and not Path(sys.argv[2]).is_file(): time.sleep(0.03)',
    ' assert Path(sys.argv[2]).is_file(), "Test did not release worker before deadline"',
    'finally:',
    ' if worker.is_running(): worker.resume()',
  ].join('\n');
  const child = spawn(python, ['-I', '-u', '-c', script, String(identity.pid), release,
    process.env.OMSAT_TEST_APP_DIR!, String(ownedPid)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<number | null>((done, fail) => {
    child.once('error', fail);
    child.once('exit', done);
  });
  const resume = async () => {
    writeFileSync(release, 'resume', { flag: 'wx' });
    if (await exited !== 0) throw new Error('Worker pause helper did not end cleanly');
  };
  try {
    await new Promise<void>((done, reject) => {
      let received = '';
      const timer = setTimeout(() => reject(new Error('Worker pause was not acknowledged')), 4000);
      child.stdout.on('data', (chunk: Buffer) => {
        if (received.length + chunk.length > 100) {
          clearTimeout(timer);
          reject(new Error('Unexpected worker pause helper output'));
          return;
        }
        received += chunk.toString('utf8');
        if (received.trim() === 'PAUSED') { clearTimeout(timer); done(); }
      });
      void exited.then((code) => {
        clearTimeout(timer);
        reject(new Error('Worker pause helper exited before acknowledging pause: ' + code));
      }, (error) => { clearTimeout(timer); reject(error); });
    });
  } catch (error) {
    await resume().catch(() => undefined);
    throw error;
  }
  return resume;
}
