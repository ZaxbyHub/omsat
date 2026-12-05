'use strict';

/**
 * afterPack hook: pack the bundled Python runtime for the parallel
 * install-time unpack (install-speed design, scripts/runtime_payload.py).
 *
 * electron-builder calls this after it has copied extraResources into
 * appOutDir and before it builds the targets. For a Windows build that
 * produces the nsis target, every file under
 * <appOutDir>/resources/python-runtime/Lib/site-packages (except the .zip
 * archives and the two .pth files of the zipped layout) is moved into
 * python-runtime/omsat-runtime-payload.zip (deflate, with a manifest of every
 * file's size and SHA-256), next to omsat-runtime-packed.json, which tells
 * the app the runtime must be unpacked before it can run
 * (src/main/runtime-integrity.ts). electron-builder then embeds the
 * .zip files as-is (nsis.preCompressedFileExtensions) instead of putting
 * ~22,000 loose files through its single-threaded LZMA archive, and
 * build/installer.nsh's customInstall unpacks the payload with several
 * worker processes.
 *
 * Any other build (--dir, mac, linux) keeps the runnable loose runtime.
 * A failed pack throws, which fails the build: an installer must never ship
 * without its runtime payload.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildValidationEnv } = require('../scripts/bundle-python');

const PAYLOAD_SCRIPT = path.join(__dirname, '..', 'scripts', 'runtime_payload.py');

function shouldPack(context) {
  return Boolean(
    context &&
      context.electronPlatformName === 'win32' &&
      Array.isArray(context.targets) &&
      context.targets.some((t) => t && t.name === 'nsis'),
  );
}

// electron-builder's defaults for nsis.preCompressedFileExtensions, used when
// the configuration does not set the option.
const DEFAULT_PRECOMPRESSED = ['.avi', '.mov', '.m4v', '.mp4', '.m4p', '.qt', '.mkv', '.webm', '.vmdk'];

/**
 * Files electron-builder would embed outside its app archive and that are
 * not under resources/python-runtime. It writes every file under
 * <appOutDir>/resources whose name ends with a pre-compressed extension
 * straight into $INSTDIR (NsisTarget.js generateForPreCompressed, which
 * skips node_modules directories). The installer's rollback removes the
 * runtime tree and what the app archive placed ($PLUGINSDIR\7z-out), so a
 * pre-compressed file anywhere else would survive a failed install.
 */
function preCompressedOutsideRuntime(appOutDir, extensions, fsImpl = fs) {
  const resources = path.join(appOutDir, 'resources');
  const runtime = path.join(resources, 'python-runtime');
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p !== runtime && e.name !== 'node_modules') walk(p);
      } else if (extensions.some((ext) => p.endsWith(ext))) {
        found.push(path.relative(appOutDir, p));
      }
    }
  };
  walk(resources);
  return found;
}

/**
 * Pack the payload when the build produces an NSIS installer. Runs the
 * runtime's own interpreter (-I: ignore PYTHON* variables and user site;
 * -B: write no bytecode into the tree being packed) with the scrubbed
 * environment the bundle validation uses. Returns true when it packed.
 */
function packRuntimePayload(context, exec = execFileSync) {
  if (!shouldPack(context)) {
    return false;
  }
  const config = (context.packager && context.packager.config) || {};
  const extensions = (config.nsis && config.nsis.preCompressedFileExtensions) || DEFAULT_PRECOMPRESSED;
  const stray = preCompressedOutsideRuntime(context.appOutDir, [].concat(extensions));
  if (stray.length) {
    throw new Error(
      `afterPack: ${stray.join(', ')} would be embedded outside the app archive and outside ` +
        'resources/python-runtime, where a failed install cannot roll it back (build/installer.nsh); ' +
        'move it under python-runtime or drop its extension from nsis.preCompressedFileExtensions',
    );
  }
  const runtime = path.join(context.appOutDir, 'resources', 'python-runtime');
  const python = path.join(runtime, 'Scripts', 'python.exe');
  exec(python, ['-I', '-B', PAYLOAD_SCRIPT, 'pack', runtime], {
    stdio: 'inherit',
    windowsHide: true,
    env: buildValidationEnv(true),
  });
  return true;
}

async function afterPack(context) {
  packRuntimePayload(context);
}

module.exports = afterPack;
module.exports.default = afterPack;
module.exports.packRuntimePayload = packRuntimePayload;
module.exports.shouldPack = shouldPack;
module.exports.preCompressedOutsideRuntime = preCompressedOutsideRuntime;
module.exports.PAYLOAD_SCRIPT = PAYLOAD_SCRIPT;
