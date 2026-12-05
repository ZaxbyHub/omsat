// @vitest-environment node
/**
 * Unit tests for the visual sweep's support scripts (issue #65, AC6 and AC11):
 * e2e/visual/verify-manifest.mjs (the baseline set checker) and
 * e2e/visual/generate-gallery.mjs (the reviewer gallery), against temp fixtures built from
 * real PNG headers. Plus the committed state: the real manifest and baselines verify, and the
 * committed gallery is what the generator writes today.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const VISUAL = resolve(here, '../../../e2e/visual');
const toUrl = (p: string): string => `file:///${p.split('\\').join('/')}`;

interface Verify {
  verifyManifest: (dir: string) => { errors: string[]; shots: number; totalBytes: number };
  validateManifest: (m: unknown) => string[];
  pngSize: (b: Buffer) => { width: number; height: number } | null;
}
interface Gallery {
  renderGallery: (dir: string) => string;
  writeGallery: (dir: string) => string;
}
let verify: Verify;
let gallery: Gallery;

beforeAll(async () => {
  verify = (await import(/* @vite-ignore */ toUrl(join(VISUAL, 'verify-manifest.mjs')))) as Verify;
  gallery = (await import(/* @vite-ignore */ toUrl(join(VISUAL, 'generate-gallery.mjs')))) as Gallery;
});

/** A minimal, valid PNG of the given size (one grey pixel row per line, zlib-compressed). */
function png(width: number, height: number, shade = 128): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const raw = Buffer.alloc((width + 1) * height, shade);
  for (let y = 0; y < height; y += 1) raw[y * (width + 1)] = 0; // filter byte
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const MANIFEST = {
  platform: 'win32',
  budgetBytes: 1_000_000,
  themes: ['dark', 'light'],
  viewports: { small: { width: 40, height: 30 }, big: { width: 60, height: 50 } },
  states: [
    { id: 'idle', title: 'Idle', viewports: ['small', 'big'], elements: ['button'] },
    { id: 'busy', title: 'Busy', recording: true, viewports: ['small'], elements: [] },
  ],
};
const PAGE_SHOTS: Array<[string, number, number]> = [
  ['idle--dark--small.png', 40, 30],
  ['idle--light--small.png', 40, 30],
  ['idle--dark--big.png', 60, 50],
  ['idle--light--big.png', 60, 50],
  ['busy--dark--small.png', 40, 30],
  ['busy--light--small.png', 40, 30],
];
const ELEMENT_SHOTS = ['idle--button--dark.png', 'idle--button--light.png'];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A complete, valid fixture: manifest.json plus every implied baseline and one smoke PNG. */
function fixture(manifest: unknown = MANIFEST): { dir: string; sweep: string } {
  const dir = mkdtempSync(join(tmpdir(), 'omsat-sweep-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  const sweep = join(dir, '__screenshots__', 'win32', 'sweep');
  mkdirSync(sweep, { recursive: true });
  for (const [name, w, h] of PAGE_SHOTS) writeFileSync(join(sweep, name), png(w, h));
  for (const name of ELEMENT_SHOTS) writeFileSync(join(sweep, name), png(12, 8));
  writeFileSync(join(dir, '__screenshots__', 'win32', 'idle.png'), png(20, 20, 30));
  return { dir, sweep };
}

describe('e2e/visual/verify-manifest.mjs', () => {
  it('passes a complete fixture and counts every implied shot', () => {
    const { dir } = fixture();
    const r = verify.verifyManifest(dir);
    expect(r.errors).toEqual([]);
    expect(r.shots).toBe(PAGE_SHOTS.length + ELEMENT_SHOTS.length);
    expect(r.totalBytes).toBeGreaterThan(0);
  });

  it('reads PNG dimensions from IHDR and rejects non-PNG bytes', () => {
    expect(verify.pngSize(png(7, 3))).toEqual({ width: 7, height: 3 });
    expect(verify.pngSize(Buffer.from('not a png at all, just text bytes'))).toBeNull();
  });

  it('pngSize accepts only a complete chunk stream (not a 24-byte signature + IHDR prefix)', () => {
    const whole = png(7, 3);
    expect(verify.pngSize(whole)).toEqual({ width: 7, height: 3 });
    expect(verify.pngSize(whole.subarray(0, 24)), 'signature + IHDR prefix').toBeNull();
    expect(verify.pngSize(whole.subarray(0, whole.length - 20)), 'truncated mid-IDAT').toBeNull();
    expect(verify.pngSize(whole.subarray(0, whole.length - 12)), 'IEND missing').toBeNull();
    expect(verify.pngSize(whole.subarray(0, whole.length - 1)), 'IEND CRC cut short').toBeNull();
    expect(verify.pngSize(Buffer.concat([whole, Buffer.from([0])])), 'bytes after IEND').toBeNull();
    const flipped = Buffer.from(whole);
    flipped[flipped.length - 20] ^= 0xff; // inside IDAT's CRC or data
    expect(verify.pngSize(flipped), 'corrupt chunk (CRC)').toBeNull();
    // IHDR first, IDAT required: the same chunks reordered or without pixel data are rejected.
    const ihdrEnd = 8 + 25;
    const idatEnd = whole.length - 12;
    expect(verify.pngSize(Buffer.concat([whole.subarray(0, ihdrEnd), whole.subarray(idatEnd)])), 'no IDAT').toBeNull();
    expect(verify.pngSize(Buffer.concat([whole.subarray(0, 8), whole.subarray(ihdrEnd)])), 'no IHDR').toBeNull();
  });

  it('reports a truncated baseline and one without IEND as not a PNG', () => {
    const { dir, sweep } = fixture();
    const whole = png(40, 30);
    writeFileSync(join(sweep, 'idle--light--small.png'), whole.subarray(0, 24));
    writeFileSync(join(sweep, 'idle--dark--small.png'), whole.subarray(0, whole.length - 12));
    expect(verify.verifyManifest(dir).errors.sort()).toEqual([
      'win32/sweep/idle--dark--small.png: not a PNG',
      'win32/sweep/idle--light--small.png: not a PNG',
    ]);
  });

  it('reports a missing baseline', () => {
    const { dir, sweep } = fixture();
    rmSync(join(sweep, 'busy--light--small.png'));
    expect(verify.verifyManifest(dir).errors).toEqual(['win32/sweep/busy--light--small.png: missing']);
  });

  it('reports a missing element baseline', () => {
    const { dir, sweep } = fixture();
    rmSync(join(sweep, 'idle--button--dark.png'));
    expect(verify.verifyManifest(dir).errors).toEqual(['win32/sweep/idle--button--dark.png: missing']);
  });

  it('reports an orphan file the manifest does not name', () => {
    const { dir, sweep } = fixture();
    writeFileSync(join(sweep, 'retired-state--dark--small.png'), png(40, 30));
    expect(verify.verifyManifest(dir).errors).toEqual([
      'win32/sweep/retired-state--dark--small.png: orphan (not named by manifest.json)',
    ]);
  });

  it('reports a full-page shot whose size is not its viewport', () => {
    const { dir, sweep } = fixture();
    writeFileSync(join(sweep, 'idle--dark--big.png'), png(40, 30));
    expect(verify.verifyManifest(dir).errors).toEqual([
      'win32/sweep/idle--dark--big.png: 40x30, expected 60x50 (the big viewport)',
    ]);
  });

  it('reports a file that is not a PNG', () => {
    const { dir, sweep } = fixture();
    writeFileSync(join(sweep, 'idle--light--small.png'), 'version https://git-lfs.github.com/spec/v1\n');
    expect(verify.verifyManifest(dir).errors).toEqual(['win32/sweep/idle--light--small.png: not a PNG']);
  });

  it('reports baselines over the byte budget (smoke and sweep together)', () => {
    const { dir } = fixture({ ...MANIFEST, budgetBytes: 100 });
    const { errors, totalBytes } = verify.verifyManifest(dir);
    expect(errors).toEqual([`win32/: ${totalBytes} bytes of baselines exceed the 100-byte budget`]);
  });

  it('reports a baseline directory for another platform', () => {
    const { dir } = fixture();
    mkdirSync(join(dir, '__screenshots__', 'linux', 'sweep'), { recursive: true });
    expect(verify.verifyManifest(dir).errors).toEqual([
      "__screenshots__/linux: only win32 baselines are committed (README.md: never commit another platform's)",
    ]);
  });

  it('validates the manifest schema', () => {
    expect(verify.validateManifest(MANIFEST)).toEqual([]);
    const bad = (patch: Record<string, unknown>): string[] => verify.validateManifest({ ...MANIFEST, ...patch });
    expect(bad({ extra: 1 })).toEqual(['manifest: unknown key "extra"']);
    expect(bad({ budgetBytes: 0 })).toEqual(['manifest.budgetBytes: a positive integer']);
    expect(bad({ themes: ['dark', 'dark'] })).toEqual(['manifest.themes: duplicate theme']);
    expect(bad({ viewports: { small: { width: 40 } } })).toContain('manifest.viewports.small: positive integer width and height');
    expect(bad({ states: [MANIFEST.states[0], MANIFEST.states[0]] })).toEqual(['manifest.states[1] (idle).id: duplicate state id']);
    expect(bad({ states: [{ ...MANIFEST.states[0], viewports: ['huge'] }] })).toEqual([
      'manifest.states[0] (idle).viewports: unknown viewport "huge"',
    ]);
    expect(bad({ states: [{ ...MANIFEST.states[0], elements: ['dark'] }] })).toEqual([
      'manifest.states[0] (idle).elements: "dark" collides with a theme or viewport name',
    ]);
    expect(bad({ states: [{ ...MANIFEST.states[0], recording: 'yes' }] })).toEqual(['manifest.states[0] (idle).recording: a boolean']);
    expect(bad({ states: [{ ...MANIFEST.states[0], id: 'Not A Slug' }] })).toEqual([
      'manifest.states[0] (Not A Slug).id: a lower-case slug',
    ]);
  });

  it('reports an unparseable manifest without throwing', () => {
    const { dir } = fixture();
    writeFileSync(join(dir, 'manifest.json'), '{ not json');
    const { errors } = verify.verifyManifest(dir);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^manifest\.json: /);
  });
});

describe('e2e/visual/generate-gallery.mjs', () => {
  it('is byte-stable: two runs give identical LF output with no CR', () => {
    const { dir } = fixture();
    const first = readFileSync(gallery.writeGallery(dir));
    const second = readFileSync(gallery.writeGallery(dir));
    expect(second.equals(first)).toBe(true);
    expect(first.includes(0x0d)).toBe(false);
    expect(first.toString('utf8').startsWith('<!-- GENERATED by e2e/visual/generate-gallery.mjs')).toBe(true);
  });

  it('links every baseline relatively, with its short sha256, in manifest order', () => {
    const { dir } = fixture();
    const md = gallery.renderGallery(dir);
    for (const name of [...PAGE_SHOTS.map(([n]) => n), ...ELEMENT_SHOTS]) {
      expect(md).toContain(`(../__screenshots__/win32/sweep/${name})`);
    }
    expect(md).toContain('(../__screenshots__/win32/idle.png)');
    expect(md.indexOf('## idle')).toBeLessThan(md.indexOf('## busy'));
    expect(md).toContain('Busy (passes the recording gate first).');
  });

  it('changes when a baseline changes (the freshness check has something to catch)', () => {
    const { dir, sweep } = fixture();
    const before = gallery.renderGallery(dir);
    writeFileSync(join(sweep, 'idle--dark--small.png'), png(40, 30, 200));
    const after = gallery.renderGallery(dir);
    expect(after).not.toBe(before);
    const changed = after.split('\n').filter((line, i) => line !== before.split('\n')[i]);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toContain('idle--dark--small.png');
  });

  it('refuses to render with a baseline missing', () => {
    const { dir, sweep } = fixture();
    rmSync(join(sweep, 'busy--dark--small.png'));
    expect(() => gallery.renderGallery(dir)).toThrow(/missing baseline win32\/sweep\/busy--dark--small\.png/);
  });
});

describe('run as a script through a symlink or junction (the guard must not fail open)', () => {
  /** A fixture whose two scripts are real files, plus a link to its directory. */
  function linked(): { dir: string; sweep: string; link: string } {
    const { dir, sweep } = fixture();
    for (const f of ['verify-manifest.mjs', 'generate-gallery.mjs']) copyFileSync(join(VISUAL, f), join(dir, f));
    const link = join(mkdtempSync(join(tmpdir(), 'omsat-sweep-link-')), 'visual');
    dirs.push(dirname(link));
    symlinkSync(dir, link, 'junction');
    return { dir, sweep, link };
  }
  const node = (script: string) => spawnSync(process.execPath, [script], { encoding: 'utf8' });

  it('verify-manifest.mjs run via a link verifies (OK) and fails (exit 1) on a missing baseline', () => {
    const { sweep, link } = linked();
    const ok = node(join(link, 'verify-manifest.mjs'));
    expect(ok.stdout).toContain('verify-manifest: OK');
    expect(ok.status).toBe(0);
    rmSync(join(sweep, 'busy--light--small.png'));
    const bad = node(join(link, 'verify-manifest.mjs'));
    expect(bad.stderr).toContain('busy--light--small.png: missing');
    expect(bad.status).toBe(1);
  });

  it('generate-gallery.mjs run via a link writes the gallery', () => {
    const { dir, link } = linked();
    const r = node(join(link, 'generate-gallery.mjs'));
    expect(r.stdout).toContain('generate-gallery: wrote');
    expect(r.status).toBe(0);
    expect(existsSync(join(dir, 'gallery', 'README.md'))).toBe(true);
  });
});

describe('the committed sweep', () => {
  it('the real manifest and baselines verify', () => {
    const r = verify.verifyManifest(VISUAL);
    expect(r.errors).toEqual([]);
    expect(r.shots).toBeGreaterThanOrEqual(40);
    expect(r.shots).toBeLessThanOrEqual(80);
  });

  it('the committed gallery is what the generator writes today', () => {
    const committed = join(VISUAL, 'gallery', 'README.md');
    expect(existsSync(committed)).toBe(true);
    // Compare as LF text: a CRLF checkout (core.autocrlf) of an eol=lf path is still LF, but
    // stay robust to a working copy converted by hand.
    expect(readFileSync(committed, 'utf8').replace(/\r\n/g, '\n')).toBe(gallery.renderGallery(VISUAL));
  });
});
