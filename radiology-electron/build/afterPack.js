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
 * python-runtime/omsat-runtime-payload.zip. electron-builder then embeds the
 * .zip files as-is (nsis.preCompressedFileExtensions) instead of putting
 * ~22,000 loose files through its single-threaded LZMA archive, and
 * build/installer.nsh's customInstall unpacks the payload with several
 * worker processes.
 *
 * Any other build (--dir, mac, linux) keeps the runnable loose runtime.
 * A failed pack throws, which fails the build: an installer must never ship
 * without its runtime payload.
 */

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
module.exports.PAYLOAD_SCRIPT = PAYLOAD_SCRIPT;
