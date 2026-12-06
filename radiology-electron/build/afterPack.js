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

// runtime_payload.py ROLLBACK_LIST: what the installer's rollback may remove
// under python-runtime besides the app archive's own files. Its "I" lines name
// the files the installer itself writes there, which the rollback always
// removes ("F"/"D" lines only when the unpacker proved it wrote them).
const ROLLBACK_LIST = 'omsat-runtime-files.txt';

// Generated for every NSIS build and !include'd by build/installer.nsh (not
// committed: build/ is git-ignored apart from the tracked sources). One
// omsatCheckInstallPath line per file the installer writes into $INSTDIR
// before customInstall runs: every file of the app archive and every
// pre-compressed file embedded beside it, i.e. every file under appOutDir,
// plus resources\elevate.exe, which electron-builder copies in after this
// hook. The installer refuses to write anything if one of them exists, so
// everything at those paths when the rollback runs is this run's own.
const INSTALL_PATHS_NSH = path.join(__dirname, 'omsat-install-paths.generated.nsh');
const LATE_INSTALL_FILES = [path.join('resources', 'elevate.exe')];

/**
 * Pre-compressed files: electron-builder writes every file under
 * <appOutDir>/resources whose name ends with a pre-compressed extension
 * straight into $INSTDIR (NsisTarget.js generateForPreCompressed, which
 * skips node_modules directories), outside its app archive. The installer's
 * rollback removes only what the app archive placed ($PLUGINSDIR\7z-out)
 * and what ROLLBACK_LIST names, never a directory recursively, so each of
 * these files must be an "I" line of that list (always removed) or it would
 * survive a failed install. Returns paths relative to appOutDir; with
 * insideRuntime false it skips resources/python-runtime, with true it walks
 * only that folder.
 */
function preCompressedFiles(appOutDir, extensions, insideRuntime, fsImpl = fs) {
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
        if ((insideRuntime || p !== runtime) && e.name !== 'node_modules') walk(p);
      } else if (extensions.some((ext) => p.endsWith(ext))) {
        found.push(path.relative(appOutDir, p));
      }
    }
  };
  walk(insideRuntime ? runtime : resources);
  return found;
}

function preCompressedOutsideRuntime(appOutDir, extensions, fsImpl = fs) {
  return preCompressedFiles(appOutDir, extensions, false, fsImpl);
}

/**
 * Pre-compressed files under resources/python-runtime that the runtime's
 * ROLLBACK_LIST (written by `runtime_payload.py pack`) does not name as an
 * installer-written ("I") file. Reads the list only when there is something
 * to check.
 */
function unlistedPreCompressedInRuntime(appOutDir, extensions, fsImpl = fs) {
  const runtime = path.join(appOutDir, 'resources', 'python-runtime');
  const files = preCompressedFiles(appOutDir, extensions, true, fsImpl);
  if (!files.length) return [];
  const text = fsImpl.readFileSync(path.join(runtime, ROLLBACK_LIST)).toString('utf16le');
  const listed = new Set(
    text.split('\r\n').filter((l) => l.startsWith('I ')).map((l) => l.slice(2).toLowerCase()),
  );
  const rel = (f) => path.relative(runtime, path.join(appOutDir, f)).split(path.sep).join('\\');
  return files.filter((f) => !listed.has(rel(f).toLowerCase()));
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
  const unlisted = unlistedPreCompressedInRuntime(context.appOutDir, [].concat(extensions));
  if (unlisted.length) {
    throw new Error(
      `afterPack: ${unlisted.join(', ')} would be embedded outside the app archive but is not in ` +
        `python-runtime/${ROLLBACK_LIST}, so a failed install could not roll it back (build/installer.nsh)`,
    );
  }
  return true;
}

/**
 * Every file the installer writes into $INSTDIR before customInstall, as
 * $INSTDIR-relative Windows paths, sorted: all files under appOutDir (the
 * app archive is built from it, and the pre-compressed files are embedded
 * from it) plus LATE_INSTALL_FILES.
 */
function installedPaths(appOutDir, fsImpl = fs) {
  const found = new Set(LATE_INSTALL_FILES.map((p) => p.split(path.sep).join('\\')));
  const walk = (dir) => {
    for (const e of fsImpl.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else found.add(path.relative(appOutDir, p).split(path.sep).join('\\'));
    }
  };
  walk(appOutDir);
  return [...found].sort();
}

/** NSIS string escaping for a path inside "...": $ -> $$, " -> $\". */
function nsisQuote(s) {
  return s.replace(/\$/g, '$$$$').replace(/"/g, '$\\"');
}

function installPathsNsh(paths) {
  const lines = [
    '; GENERATED by build/afterPack.js (writeInstallPathsInclude) for this build.',
    '; Do not edit or commit. Used by build/installer.nsh omsatInstallDirPreflight.',
    `!define OMSAT_INSTALL_PATHS_COUNT ${paths.length}`,
    '!macro omsatInstallPathChecks',
    ...paths.map((p) => `  !insertmacro omsatCheckInstallPath "${nsisQuote(p)}"`),
    '!macroend',
    '',
  ];
  return '\uFEFF' + lines.join('\r\n');
}

/**
 * Write INSTALL_PATHS_NSH (UTF-8 with BOM, which makensis reads as UTF-8)
 * for appOutDir. Fails the build if an "I" line of the runtime's
 * ROLLBACK_LIST (a file the rollback deletes unconditionally) is not among
 * the checked paths. Returns the paths.
 */
function writeInstallPathsInclude(appOutDir, outFile = INSTALL_PATHS_NSH, fsImpl = fs) {
  const paths = installedPaths(appOutDir, fsImpl);
  const runtimeRel = ['resources', 'python-runtime'].join('\\');
  const listFile = path.join(appOutDir, 'resources', 'python-runtime', ROLLBACK_LIST);
  const listed = fsImpl.readFileSync(listFile).toString('utf16le').split('\r\n')
    .filter((l) => l.startsWith('I ')).map((l) => `${runtimeRel}\\${l.slice(2)}`);
  const have = new Set(paths.map((p) => p.toLowerCase()));
  const unchecked = listed.filter((p) => !have.has(p.toLowerCase()));
  if (unchecked.length) {
    throw new Error(
      `afterPack: ${unchecked.join(', ')} (an "I" line of python-runtime/${ROLLBACK_LIST}) is not a file ` +
        'of this build, so the installer could not check it before writing (build/installer.nsh)',
    );
  }
  fsImpl.writeFileSync(outFile, installPathsNsh(paths), 'utf8');
  return paths;
}

/** The hook body, with the side effects injectable for tests. */
function runAfterPack(context, exec = execFileSync, outFile = INSTALL_PATHS_NSH) {
  if (!packRuntimePayload(context, exec)) {
    return false;
  }
  writeInstallPathsInclude(context.appOutDir, outFile);
  return true;
}

async function afterPack(context) {
  runAfterPack(context);
}

module.exports = afterPack;
module.exports.default = afterPack;
module.exports.packRuntimePayload = packRuntimePayload;
module.exports.shouldPack = shouldPack;
module.exports.preCompressedOutsideRuntime = preCompressedOutsideRuntime;
module.exports.unlistedPreCompressedInRuntime = unlistedPreCompressedInRuntime;
module.exports.ROLLBACK_LIST = ROLLBACK_LIST;
module.exports.INSTALL_PATHS_NSH = INSTALL_PATHS_NSH;
module.exports.installedPaths = installedPaths;
module.exports.installPathsNsh = installPathsNsh;
module.exports.writeInstallPathsInclude = writeInstallPathsInclude;
module.exports.runAfterPack = runAfterPack;
module.exports.PAYLOAD_SCRIPT = PAYLOAD_SCRIPT;
