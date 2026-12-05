#!/usr/bin/env node
/**
 * vc-runtime.js
 *
 * Shared, REQUIRE-SAFE helpers that keep the bundled Python runtime free of
 * any dependency on a machine-wide Visual C++ Redistributable install.
 *
 * Why: the packaged app must run on a clean Windows machine with no VC++
 * redistributable. python.org's interpreter ships vcruntime140*.dll (copied
 * by bundle-python.js), but the C++ extension wheels (openvino, torch,
 * onnx, functorch, ...) also import msvcp140.dll, which only exists in
 * System32 when the VC++ redistributable is installed. A build host always
 * has it, so nothing on the host can notice the gap; this module makes it a
 * build-time gate instead:
 *   - listPeImports() reads the import and delay-import tables of a PE file;
 *   - findUnbundledVcRuntimeImports() lists every VC++ runtime DLL that some
 *     bundled .dll/.pyd/.exe imports but that the bundle does not contain;
 *   - findVcRedistCrtDir() locates the Visual Studio redistributable folder
 *     (Microsoft.VC14x.CRT) that supplies the app-local copies.
 *
 * This module must stay free of side effects when required (no writes, no
 * process spawning).
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * VC++ runtime DLL names. Windows itself never provides these (the
 * Universal CRT, ucrtbase.dll and api-ms-win-crt-*, is part of Windows 10+
 * and is not matched here), so an import of one of them must be satisfied
 * by a bundled copy.
 */
const VC_RUNTIME_DLL = /^(msvcp140(_\w+)?|vcruntime140(_\w+)?|concrt140|vccorlib140|vcomp140|vcamp140|mfc140\w*)\.dll$/i;

/** The C++ standard library DLL set copied app-local from the redist folder. */
const VC_STL_FILE = /^msvcp140(_\w+)?\.dll$/i;

/**
 * Lists the DLL names imported by a PE image (regular and delay-load import
 * tables). Returns [] for anything that is not a well-formed PE.
 */
function listPeImports(buf) {
  const u16 = (o) => buf.readUInt16LE(o);
  const u32 = (o) => buf.readUInt32LE(o);
  try {
    if (buf.length < 0x40 || u16(0) !== 0x5a4d) return [];
    const pe = u32(0x3c);
    if (pe + 24 > buf.length || u32(pe) !== 0x00004550) return [];
    const sectionCount = u16(pe + 6);
    const optionalSize = u16(pe + 20);
    const opt = pe + 24;
    const magic = u16(opt);
    if (magic !== 0x10b && magic !== 0x20b) return [];
    const dataDirs = opt + (magic === 0x20b ? 112 : 96);
    const sections = [];
    for (let i = 0; i < sectionCount; i++) {
      const s = opt + optionalSize + i * 40;
      const virtualSize = u32(s + 8);
      const virtualAddress = u32(s + 12);
      const rawSize = u32(s + 16);
      const rawOffset = u32(s + 20);
      sections.push({ virtualAddress, size: Math.max(virtualSize, rawSize), rawOffset });
    }
    const toOffset = (rva) => {
      for (const sec of sections) {
        if (rva >= sec.virtualAddress && rva < sec.virtualAddress + sec.size) {
          return rva - sec.virtualAddress + sec.rawOffset;
        }
      }
      return -1;
    };
    const readName = (offset) => {
      const end = buf.indexOf(0, offset);
      return buf.toString('latin1', offset, end < 0 ? buf.length : end);
    };
    const names = [];
    // [data directory index, descriptor size, offset of the name RVA field]
    for (const [dirIndex, entrySize, nameField] of [[1, 20, 12], [13, 32, 4]]) {
      const tableRva = u32(dataDirs + dirIndex * 8);
      if (!tableRva) continue;
      let offset = toOffset(tableRva);
      while (offset >= 0 && offset + entrySize <= buf.length) {
        let empty = true;
        for (let b = 0; b < entrySize; b++) {
          if (buf[offset + b] !== 0) { empty = false; break; }
        }
        if (empty) break;
        const nameOffset = toOffset(u32(offset + nameField));
        if (nameOffset >= 0) names.push(readName(nameOffset));
        offset += entrySize;
      }
    }
    return names;
  } catch {
    return [];
  }
}

function walkPeFiles(rootDir) {
  const out = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && /\.(dll|pyd|exe)$/i.test(entry.name)) out.push(full);
    }
  }
  return out;
}

/**
 * Every VC++ runtime DLL that a PE file under rootDir imports but that no
 * file under rootDir provides, as { dll, importers } sorted by name.
 * Empty when the bundle is self-sufficient.
 */
function findUnbundledVcRuntimeImports(rootDir) {
  const files = walkPeFiles(rootDir);
  const bundled = new Set(files.map((f) => path.basename(f).toLowerCase()));
  const missing = new Map();
  for (const file of files) {
    for (const name of listPeImports(fs.readFileSync(file))) {
      const lower = name.toLowerCase();
      if (!VC_RUNTIME_DLL.test(lower) || bundled.has(lower)) continue;
      if (!missing.has(lower)) missing.set(lower, []);
      missing.get(lower).push(path.relative(rootDir, file));
    }
  }
  return [...missing.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dll, importers]) => ({ dll, importers }));
}

function compareVersions(a, b) {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Locates the x64 Microsoft.VC14x.CRT redistributable folder. An explicit
 * OMSAT_VC_REDIST_DIR wins; otherwise the newest
 * <VS root>\<version>\<edition>\VC\Redist\MSVC\<toolset>\x64\Microsoft.VC14*.CRT
 * under Program Files / Program Files (x86). Returns null when none exists.
 */
function findVcRedistCrtDir(env = process.env) {
  if (env.OMSAT_VC_REDIST_DIR) {
    return fs.existsSync(env.OMSAT_VC_REDIST_DIR) ? env.OMSAT_VC_REDIST_DIR : null;
  }
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)']]
    .filter(Boolean)
    .map((p) => path.join(p, 'Microsoft Visual Studio'));
  const candidates = [];
  const list = (dir) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const root of roots) {
    for (const version of list(root)) {
      for (const edition of list(path.join(root, version))) {
        const msvc = path.join(root, version, edition, 'VC', 'Redist', 'MSVC');
        for (const toolset of list(msvc)) {
          const x64 = path.join(msvc, toolset, 'x64');
          for (const crt of list(x64)) {
            if (/^Microsoft\.VC14\d\.CRT$/i.test(crt)) {
              candidates.push({ toolset, dir: path.join(x64, crt) });
            }
          }
        }
      }
    }
  }
  candidates.sort((a, b) => compareVersions(b.toolset, a.toolset));
  return candidates.length > 0 ? candidates[0].dir : null;
}

module.exports = {
  VC_RUNTIME_DLL,
  VC_STL_FILE,
  listPeImports,
  findUnbundledVcRuntimeImports,
  findVcRedistCrtDir,
  compareVersions,
};
