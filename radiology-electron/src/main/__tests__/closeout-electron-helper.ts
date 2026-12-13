import { _electron, type ElectronApplication, type Page } from 'playwright';
import { existsSync, mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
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
