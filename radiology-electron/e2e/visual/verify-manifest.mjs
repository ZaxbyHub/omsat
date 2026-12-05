// Checks the committed visual sweep baselines against e2e/visual/manifest.json (issue #65, AC6).
// Run from anywhere:  node e2e/visual/verify-manifest.mjs
//
// It fails (exit 1, one line per problem) when:
//   - the manifest does not match its schema (ids, viewports, themes, elements);
//   - a PNG the manifest implies is missing, is not a PNG, or (full-page shots) does not have
//     the viewport's dimensions (the sweep captures at device scale factor 1, scale 'css');
//   - __screenshots__/win32/sweep/ holds a file the manifest does not name (an orphan);
//   - __screenshots__/ holds any platform directory other than the manifest's (win32): baselines
//     from another OS are never committed (README.md);
//   - __screenshots__/win32/ (smoke and sweep together) is larger than budgetBytes.
// Platform-independent: it reads files only, so it also runs on a non-Windows machine.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOP_KEYS = new Set(['$comment', 'platform', 'budgetBytes', 'themes', 'viewports', 'states']);
const STATE_KEYS = new Set(['id', 'title', 'recording', 'viewports', 'elements']);
const VIEWPORT_KEYS = new Set(['width', 'height', 'note']);

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** CRC-32 (as PNG chunks use) of `buf`. zlib.crc32 is not on every supported Node 20, so a table. */
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Width and height from a PNG's IHDR chunk, or null when the bytes are not a complete PNG.
 * The whole chunk stream is walked, not just the 24-byte signature + IHDR prefix: IHDR must be
 * first (13 bytes), every chunk's CRC must match, at least one IDAT must be present, and IEND
 * (empty) must be the last chunk and end exactly at the end of the file. A truncated or
 * trailing-garbage file is therefore not a PNG.
 */
export function pngSize(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let pos = 8;
  let size = null;
  let idat = false;
  for (let first = true; ; first = false) {
    if (pos + 12 > buf.length) return null; // no room for length, type and CRC
    const len = buf.readUInt32BE(pos);
    const end = pos + 12 + len;
    if (end > buf.length) return null; // chunk data runs past the end of the file
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (crc32(buf.subarray(pos + 4, pos + 8 + len)) !== buf.readUInt32BE(end - 4)) return null;
    if (first) {
      if (type !== 'IHDR' || len !== 13) return null;
      size = { width: buf.readUInt32BE(pos + 8), height: buf.readUInt32BE(pos + 12) };
    } else if (type === 'IHDR') {
      return null;
    }
    if (type === 'IDAT') idat = true;
    if (type === 'IEND') return len === 0 && idat && end === buf.length ? size : null;
    pos = end;
  }
}

/** Schema problems in a parsed manifest (empty when valid). */
export function validateManifest(m) {
  const errors = [];
  if (!isObject(m)) return ['manifest: not a JSON object'];
  for (const key of Object.keys(m)) if (!TOP_KEYS.has(key)) errors.push(`manifest: unknown key "${key}"`);
  if (typeof m.platform !== 'string' || !SLUG.test(m.platform)) errors.push('manifest.platform: a platform name such as "win32"');
  if (!isPositiveInt(m.budgetBytes)) errors.push('manifest.budgetBytes: a positive integer');
  if (!Array.isArray(m.themes) || m.themes.length === 0 || m.themes.some((t) => typeof t !== 'string' || !SLUG.test(t))) {
    errors.push('manifest.themes: a non-empty array of theme names');
  } else if (new Set(m.themes).size !== m.themes.length) errors.push('manifest.themes: duplicate theme');
  if (!isObject(m.viewports) || Object.keys(m.viewports).length === 0) {
    errors.push('manifest.viewports: a non-empty object');
  } else {
    for (const [name, vp] of Object.entries(m.viewports)) {
      if (!SLUG.test(name)) errors.push(`manifest.viewports.${name}: the name must be a lower-case slug`);
      if (!isObject(vp) || !isPositiveInt(vp.width) || !isPositiveInt(vp.height)) {
        errors.push(`manifest.viewports.${name}: positive integer width and height`);
        continue;
      }
      for (const key of Object.keys(vp)) if (!VIEWPORT_KEYS.has(key)) errors.push(`manifest.viewports.${name}: unknown key "${key}"`);
    }
  }
  if (!Array.isArray(m.states) || m.states.length === 0) {
    errors.push('manifest.states: a non-empty array');
    return errors;
  }
  const ids = new Set();
  m.states.forEach((s, i) => {
    const where = `manifest.states[${i}]${isObject(s) && typeof s.id === 'string' ? ` (${s.id})` : ''}`;
    if (!isObject(s)) {
      errors.push(`${where}: an object`);
      return;
    }
    for (const key of Object.keys(s)) if (!STATE_KEYS.has(key)) errors.push(`${where}: unknown key "${key}"`);
    if (typeof s.id !== 'string' || !SLUG.test(s.id)) errors.push(`${where}.id: a lower-case slug`);
    else if (ids.has(s.id)) errors.push(`${where}.id: duplicate state id`);
    else ids.add(s.id);
    if (typeof s.title !== 'string' || s.title.trim() === '') errors.push(`${where}.title: a non-empty string`);
    if (s.recording !== undefined && typeof s.recording !== 'boolean') errors.push(`${where}.recording: a boolean`);
    if (!Array.isArray(s.viewports) || s.viewports.length === 0) {
      errors.push(`${where}.viewports: a non-empty array`);
    } else {
      if (new Set(s.viewports).size !== s.viewports.length) errors.push(`${where}.viewports: duplicate viewport`);
      for (const v of s.viewports) {
        if (!isObject(m.viewports) || !Object.prototype.hasOwnProperty.call(m.viewports, v)) {
          errors.push(`${where}.viewports: unknown viewport "${v}"`);
        }
      }
    }
    if (!Array.isArray(s.elements)) {
      errors.push(`${where}.elements: an array (may be empty)`);
    } else {
      if (new Set(s.elements).size !== s.elements.length) errors.push(`${where}.elements: duplicate element`);
      for (const e of s.elements) {
        if (typeof e !== 'string' || !SLUG.test(e)) errors.push(`${where}.elements: "${e}" is not a lower-case slug`);
        // An element named like a theme or viewport would make two shot names ambiguous.
        else if ((Array.isArray(m.themes) && m.themes.includes(e)) || (isObject(m.viewports) && e in m.viewports)) {
          errors.push(`${where}.elements: "${e}" collides with a theme or viewport name`);
        }
      }
    }
  });
  return errors;
}

/**
 * Every shot the manifest implies, in manifest order: full-page shots
 * (`<state>--<theme>--<viewport>.png`, with the viewport's size) and element shots at the
 * default viewport (`<state>--<element>--<theme>.png`). Mirrors sweep-lib.ts fullPageShot /
 * elementShot.
 */
export function expectedShots(m) {
  const shots = [];
  for (const s of m.states) {
    for (const vp of s.viewports) {
      for (const theme of m.themes) {
        const { width, height } = m.viewports[vp];
        shots.push({ file: `${s.id}--${theme}--${vp}.png`, state: s.id, theme, kind: 'page', viewport: vp, width, height });
      }
    }
    for (const el of s.elements) {
      for (const theme of m.themes) {
        shots.push({ file: `${s.id}--${el}--${theme}.png`, state: s.id, theme, kind: 'element', element: el });
      }
    }
  }
  return shots;
}

function dirSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(p);
    else if (entry.isFile()) total += statSync(p).size;
  }
  return total;
}

/**
 * Verifies the baselines under `visualDir` (the directory holding manifest.json and
 * __screenshots__/). Returns { errors, shots, totalBytes }.
 */
export function verifyManifest(visualDir) {
  const manifestPath = join(visualDir, 'manifest.json');
  let m;
  try {
    m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { errors: [`manifest.json: ${err.message}`], shots: 0, totalBytes: 0 };
  }
  const errors = validateManifest(m);
  if (errors.length > 0) return { errors, shots: 0, totalBytes: 0 };

  const shotsRoot = join(visualDir, '__screenshots__');
  const platformDir = join(shotsRoot, m.platform);
  const sweepDir = join(platformDir, 'sweep');
  if (!existsSync(sweepDir)) return { errors: [`${m.platform}/sweep/: missing (no baselines recorded)`], shots: 0, totalBytes: 0 };

  for (const entry of readdirSync(shotsRoot)) {
    if (entry !== m.platform) {
      errors.push(`__screenshots__/${entry}: only ${m.platform} baselines are committed (README.md: never commit another platform's)`);
    }
  }

  const shots = expectedShots(m);
  const names = new Set();
  for (const shot of shots) {
    if (names.has(shot.file)) errors.push(`${shot.file}: two manifest entries map to the same file`);
    names.add(shot.file);
    const p = join(sweepDir, shot.file);
    if (!existsSync(p)) {
      errors.push(`${m.platform}/sweep/${shot.file}: missing`);
      continue;
    }
    const size = pngSize(readFileSync(p));
    if (!size) {
      errors.push(`${m.platform}/sweep/${shot.file}: not a PNG`);
      continue;
    }
    if (shot.kind === 'page' && (size.width !== shot.width || size.height !== shot.height)) {
      errors.push(
        `${m.platform}/sweep/${shot.file}: ${size.width}x${size.height}, expected ${shot.width}x${shot.height} (the ${shot.viewport} viewport)`
      );
    }
  }
  for (const entry of readdirSync(sweepDir)) {
    const st = lstatSync(join(sweepDir, entry));
    if (!st.isFile() || !names.has(entry)) errors.push(`${m.platform}/sweep/${entry}: orphan (not named by manifest.json)`);
  }

  const totalBytes = dirSize(platformDir);
  if (totalBytes > m.budgetBytes) {
    errors.push(`${m.platform}/: ${totalBytes} bytes of baselines exceed the ${m.budgetBytes}-byte budget`);
  }
  return { errors, shots: shots.length, totalBytes };
}

// Only when run as a script (the unit test imports the functions).
// Both sides go through realpath: run via a symlink or junction, argv[1] is the link path while
// import.meta.url is the target, and a plain resolve() comparison would silently skip the run
// (exit 0 without checking anything). An argv[1] that cannot be resolved is not a direct run.
const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const realOrNull = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
const isDirectRun = () => {
  if (!process.argv[1] || !import.meta.url.startsWith('file:')) return false;
  const invoked = realOrNull(resolve(process.argv[1]));
  return invoked !== null && sameFile(invoked, realpathSync(fileURLToPath(import.meta.url)));
};
if (isDirectRun()) {
  const visualDir = fileURLToPath(new URL('.', import.meta.url));
  const { errors, shots, totalBytes } = verifyManifest(visualDir);
  if (errors.length > 0) {
    for (const e of errors) console.error(`verify-manifest: ${e}`);
    console.error(`verify-manifest: FAILED (${errors.length} problem${errors.length === 1 ? '' : 's'})`);
    process.exit(1);
  }
  console.log(`verify-manifest: OK - ${shots} sweep baselines present and well-formed; ${totalBytes} bytes in total`);
}
