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
  let page: Page;
  try {
    page = await app.firstWindow({ timeout: 25000 });
    page.setDefaultTimeout(5000);
    await page.getByText('Ready', { exact: true }).first().waitFor({ timeout: 45000 });
  } catch (error) {
    const child = app.process();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await new Promise<void>((done) => { if (child.exitCode !== null || child.signalCode !== null) return done(); const timer = setTimeout(done, 4000); child.once('exit', () => { clearTimeout(timer); done(); }); });
    throw error;
  }
  return { app, page, profile: ownedProfile, close: async () => {
    const child = app.process();
    try { if (child.exitCode === null && child.signalCode === null) await app.evaluate(({ app }) => app.exit()).catch(() => undefined); }
    finally {
      if (child.exitCode === null && !child.killed) child.kill();
      await new Promise<void>((done, reject) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        const timeout = setTimeout(() => reject(new Error('Owned Electron process failed to exit')), 5000);
        child.once('exit', () => { clearTimeout(timeout); done(); });
      });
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
