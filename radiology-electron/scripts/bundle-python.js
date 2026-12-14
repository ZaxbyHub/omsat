#!/usr/bin/env node

// Node.js script to create a self-contained Python virtual environment with all ML dependencies
// This script is run before electron-builder to bundle a Python venv with the app

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const { execSync, execFileSync, spawnSync } = require('child_process');
const os = require('os');

// ANSI escape table. Raw escapes print as garbage on Windows consoles
// without VT processing, so colors go through resolveColors(): NO_COLOR
// wins over FORCE_COLOR, and Windows stays colorless unless FORCE_COLOR is
// explicitly set (the conservative stance, matching verify_runtime.py's
// color-off fallback while honoring an explicit opt-in).
const ANSI_COLORS = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m'
};

const NO_COLORS = {
  reset: '',
  red: '',
  green: '',
  yellow: '',
  blue: ''
};

function resolveColors(env = process.env, platform = process.platform) {
  if (env.NO_COLOR) return NO_COLORS;
  if (env.FORCE_COLOR) return ANSI_COLORS;
  if (platform === 'win32') return NO_COLORS;
  return ANSI_COLORS;
}

const colors = resolveColors();

// Module-level platform detection
const isWindows = os.platform() === 'win32';

function logHeader(message) {
  console.log(`${colors.blue}=== ${message} ===${colors.reset}`);
}

function logSuccess(message) {
  console.log(`${colors.green}[SUCCESS] ${message}${colors.reset}`);
}

function logWarning(message) {
  console.log(`${colors.yellow}[WARNING] ${message}${colors.reset}`);
}

function logError(message) {
  console.log(`${colors.red}[ERROR] ${message}${colors.reset}`);
}

// DLL integrity verification lives in the shared, require-safe module so the
// gate semantics (fail closed on unknown/placeholder/missing entries) are
// testable without executing this destructive build script.
const dllVerify = require('./dll-manifest-verify');
const vcRuntime = require('./vc-runtime');

function getDirectorySize(dir) {
  let size = 0;
  try {
    const files = fs.readdirSync(dir);
    files.forEach(file => {
      const filePath = path.join(dir, file);
      const stats = fs.statSync(filePath);
      if (stats.isDirectory()) {
        size += getDirectorySize(filePath);
      } else {
        size += stats.size;
      }
    });
  } catch (err) {
    // Silently ignore errors in directory traversal
  }
  return size;
}

function cleanDirectory(dir, patterns) {
  try {
    const items = fs.readdirSync(dir);
    for (const item of items) {
      const itemPath = path.join(dir, item);
      const stats = fs.statSync(itemPath);
      
      if (stats.isDirectory()) {
        // Check if this directory should be deleted
        if (patterns.directories.includes(item)) {
          fs.rmSync(itemPath, { recursive: true, force: true });
          continue;
        }
        
        // Recursively clean subdirectories
        cleanDirectory(itemPath, patterns);
      } else {
        // Check if this file matches extension patterns (e.g., '.pyc', '.pyo')
        const ext = path.extname(item).toLowerCase();
        if (patterns.extensions.includes(ext)) {
          fs.unlinkSync(itemPath);
        }
      }
    }
  } catch (err) {
    // Silently ignore errors in directory cleaning
  }
}

/**
 * Environment for the validation import. On Windows it is scrubbed (PATH is
 * System32 only, no PYTHON* variables other than the two below) so the check
 * cannot lean on the build host. PYTHONDONTWRITEBYTECODE keeps the imports
 * from recreating the __pycache__ directories stripped before validation.
 */
function buildValidationEnv(windows, env = process.env) {
  if (!windows) return { ...env, PYTHONDONTWRITEBYTECODE: '1' };
  const systemRoot = env.SystemRoot || 'C:\\Windows';
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    PATH: path.join(systemRoot, 'System32'),
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
}

const AUTHENTICODE_STATUSES = new Set([
  'Valid', 'UnknownError', 'NotSigned', 'HashMismatch',
  'NotTrusted', 'NotSupportedFileFormat', 'Incompatible',
]);
const VERIFIER_READY = 'OMSAT_VERIFIER_READY';
const VERIFIER_UNAVAILABLE_EXIT = 78;
const VERIFIER_UNAVAILABLE_CODES = new Set(['ENOENT', 'EACCES', 'EPERM']);
const MAX_CRT_BYTES = 16 * 1024 * 1024;

const AUTHENTICODE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$env:PSModulePath = Join-Path $PSHOME 'Modules'",
  "try {",
  "  Import-Module Microsoft.PowerShell.Security -ErrorAction Stop",
  "  $verifier = Get-Command 'Microsoft.PowerShell.Security\\Get-AuthenticodeSignature' -CommandType Cmdlet -ErrorAction Stop",
  `} catch { exit ${VERIFIER_UNAVAILABLE_EXIT} }`,
  "$probe = -not $env:OMSAT_SIGCHECK",
  "$target = if ($probe) { Join-Path $PSHOME 'powershell.exe' } else { $env:OMSAT_SIGCHECK }",
  "$s = & $verifier -LiteralPath $target -ErrorAction Stop",
  "if ($s -isnot [System.Management.Automation.Signature]) { exit 1 }",
  "$status = [string]$s.Status",
  "if ($probe) {",
  `  if ($status -cnotin @(${[...AUTHENTICODE_STATUSES].map((status) => `'${status}'`).join(',')})) { exit 1 }`,
  `  '${VERIFIER_READY}'`,
  "} else {",
  "  @{ status = $status; subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress",
  "}",
].join('\n');

function runAuthenticode(file) {
  const env = buildValidationEnv(true);
  if (file) env.OMSAT_SIGCHECK = file;
  const executable = path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const output = execFileSync(executable, [
      '-NoProfile', '-NonInteractive', '-Command', AUTHENTICODE_SCRIPT,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      env,
      timeout: 30000,
      maxBuffer: 8192,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { output: output.trim() };
  } catch (error) {
    const unavailable = error.status === VERIFIER_UNAVAILABLE_EXIT || VERIFIER_UNAVAILABLE_CODES.has(error.code);
    return { reason: unavailable ? 'verifier_unavailable' : 'no_result' };
  }
}

function checkAuthenticodeAvailability() {
  if (runAuthenticode().output !== VERIFIER_READY) {
    throw new Error('verifier_unavailable: Windows PowerShell could not complete Get-AuthenticodeSignature. Check that Windows PowerShell and its Microsoft.PowerShell.Security module are available.');
  }
}

function isMicrosoftPublisher(subject) {
  // Windows X.500 display strings quote whole values and double embedded
  // quotes. Parse every attribute so malformed trailing data fails closed.
  const attribute = /\s*([A-Za-z][A-Za-z0-9.]*)\s*=\s*("(?:[^"]|"")*"|[^,+"\s][^,+"]*?)\s*(?:([,+])|$)/gy;
  let offset = 0;
  let organizations = 0;
  let microsoft = false;
  while (offset < subject.length) {
    attribute.lastIndex = offset;
    const match = attribute.exec(subject);
    if (!match) return false;
    offset = attribute.lastIndex;
    if (match[1].toUpperCase() === 'O') {
      organizations++;
      const value = match[2].startsWith('"')
        ? match[2].slice(1, -1).replace(/""/g, '"')
        : match[2].trim();
      microsoft = value === 'Microsoft Corporation';
    }
    if (!match[3]) break;
    if (offset === subject.length) return false;
  }
  return offset === subject.length && organizations === 1 && microsoft;
}

function signatureReason(result) {
  if (result.reason) return result.reason;
  let parsed;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    return 'no_result';
  }
  if (!AUTHENTICODE_STATUSES.has(parsed?.status)) return 'no_result';
  if (parsed.status === 'UnknownError') return 'no_result';
  if (parsed.status !== 'Valid') return 'signature_rejected';
  if (typeof parsed.subject !== 'string' || !parsed.subject.trim()) return 'no_result';
  return isMicrosoftPublisher(parsed.subject) ? 'verified' : 'publisher_rejected';
}

function hashCrt(file) {
  if (fs.statSync(file).size > MAX_CRT_BYTES) {
    throw new Error('CRT file exceeds the verification size limit');
  }
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verifyMicrosoftSignature(file) {
  const name = path.basename(file);
  const sha256 = hashCrt(file);
  let reason = signatureReason(runAuthenticode(file));
  try {
    if (hashCrt(file) !== sha256) reason = 'payload_changed';
  } catch {
    reason = 'payload_changed';
  }
  console.log(`OMSAT_SIGNATURE_RECEIPT ${JSON.stringify({ file: name, sha256, tool: 'Get-AuthenticodeSignature', reason })}`);
  if (reason !== 'verified') {
    throw new Error(`${reason}: ${name} did not pass Microsoft Authenticode verification`);
  }
}

/** Modules the "before" census imported that the "after" census did not. */
function compareCensus(before, after) {
  const afterOk = new Set(after.ok);
  return before.ok.filter((name) => !afterOk.has(name)).sort();
}

/**
 * Windows runtime layout (scripts/runtime_zip_layout.py): the stdlib moves
 * into Lib/pythonXY-stdlib.zip and the zip-safe pure-Python packages into
 * Lib/site-packages/omsat-pure-packages.zip, so the installer creates ~2,400
 * fewer files. The move must not cost a single import, so:
 *   1. census before: import every stdlib module/submodule and every
 *      submodule of the packages about to move (scrubbed env, no bytecode);
 *   2. apply the layout with the runtime's own interpreter (.pyc magic);
 *   3. census after: every module that imported before must still import;
 *   4. verify: every moved module that imports loads from its archive as
 *      .pyc, every frozen module's __file__ exists, and the stdlib archive
 *      sits on sys.path directly after Lib/;
 *   5. a bare interpreter start writes nothing to stderr (a broken .pth
 *      line is reported there by site, not raised).
 * Any failure throws and aborts the build.
 */
function applyZipLayout(venvPython, venvDir, env, run = execFileSync) {
  const tool = path.join(__dirname, 'runtime_zip_layout.py');
  const sitePackages = path.join(venvDir, 'Lib', 'site-packages');
  const py = (args) => run(venvPython, args, {
    encoding: 'utf8',
    windowsHide: true,
    env,
    timeout: 900000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const selection = JSON.parse(py(['-I', '-S', '-B', tool, 'select', sitePackages]));
  const modules = selection.selected.map((name) => (name.endsWith('.py') ? name.slice(0, -3) : name)).join(',');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'omsat-zip-layout-'));
  try {
    const beforeFile = path.join(work, 'census-before.json');
    const afterFile = path.join(work, 'census-after.json');
    const summaryFile = path.join(work, 'summary.json');
    py(['-I', '-B', tool, 'census', beforeFile, '--packages', modules]);
    py(['-I', '-S', '-B', tool, 'apply', venvDir, '--summary', summaryFile]);
    py(['-I', '-B', tool, 'census', afterFile, '--packages', modules]);
    const before = JSON.parse(fs.readFileSync(beforeFile, 'utf8'));
    const after = JSON.parse(fs.readFileSync(afterFile, 'utf8'));
    const lost = compareCensus(before, after);
    if (lost.length > 0) {
      throw new Error(`zipped layout lost ${lost.length} importable module(s): ${lost.slice(0, 20).join(', ')}` +
        ' (keep the owning stdlib entry loose via STDLIB_LOOSE, or the package via select_pure)');
    }
    py(['-I', '-B', tool, 'verify', venvDir, '--packages', modules]);
    const bare = spawnSync(venvPython, ['-c', 'pass'], { encoding: 'utf8', windowsHide: true, env, timeout: 60000 });
    if (bare.status !== 0 || bare.stderr) {
      throw new Error(`the zipped runtime does not start cleanly (exit ${bare.status}): ${bare.stderr}`);
    }
    const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
    return { summary, before: before.ok.length, after: after.ok.length };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// Find system Python executable
function getPythonExecutable() {
  const pythonCommand = isWindows ? 'python' : 'python3';
  
  try {
    const versionOutput = execSync(`${pythonCommand} --version`, { encoding: 'utf8', windowsHide: true });
    const versionMatch = versionOutput.match(/Python (\d+)\.(\d+)\.(\d+)/);
    
    if (!versionMatch) {
      throw new Error(`Could not parse Python version from: ${versionOutput}`);
    }
    
    const major = parseInt(versionMatch[1]);
    const minor = parseInt(versionMatch[2]);
    const patch = parseInt(versionMatch[3]);
    
    if (major < 3 || (major === 3 && minor < 10) || (major === 3 && minor > 13)) {
      throw new Error(`Python version ${major}.${minor}.${patch} is not in the supported range (3.10 - 3.13)`);
    }
    
    return pythonCommand;
  } catch (err) {
    throw new Error(`Failed to find valid Python executable (${pythonCommand}): ${err.message}`);
  }
}

// Main script execution. Wrapped in main() behind a require.main guard so
// require()-ing this module (tests, tooling) never starts the destructive
// build; the pipeline runs only on direct invocation.
function main() {
try {
  logHeader('Starting Python Virtual Environment Bundle Creation');

  const projectRoot = path.resolve(__dirname, '..');
  const venvDir = path.join(projectRoot, 'python-runtime');
  if (isWindows) checkAuthenticodeAvailability();
  const pythonExecutable = getPythonExecutable();

  // Pre-flight: load and validate the DLL manifest BEFORE destroying anything.
  // The old order destroyed the prior venv first and threw on the manifest
  // afterwards (deterministic fail-after-destruction). A bad/missing manifest
  // must abort before rmSync touches the existing runtime.
  const dllManifest = dllVerify.loadDllManifest(__dirname);
  logSuccess(`DLL manifest loaded (${Object.keys(dllManifest.dlls).length} entries)`);

  // Clean up existing venv if present
  if (fs.existsSync(venvDir)) {
    logWarning(`Removing existing Python venv at ${venvDir}`);
    fs.rmSync(venvDir, { recursive: true, force: true });
  }
  
  // Create new virtual environment
  logHeader('Creating Python virtual environment');
  execSync(`${pythonExecutable} -m venv "${venvDir}"`, { stdio: 'inherit', windowsHide: true });
  
  // Determine venv Python path
  const venvPython = isWindows
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python3');
  
  // Validate venv Python exists
  if (!fs.existsSync(venvPython)) {
    throw new Error(`Created venv Python executable not found at: ${venvPython}`);
  }
  
  logSuccess(`Created venv at ${venvDir}`);

  // Make venv portable: copy Python runtime files from system Python
  logHeader('Making venv portable (copying Python runtime)');
  const systemPythonHome = execSync(`${pythonExecutable} -c "import sys; import os; print(os.path.dirname(sys.executable))"`, { encoding: 'utf8', windowsHide: true }).trim();
  logSuccess(`System Python home: ${systemPythonHome}`);

  // Detect Python version for DLL name
  const pythonVersion = execSync(`${pythonExecutable} -c "import sys; print(f'{sys.version_info.major}{sys.version_info.minor}')"`, { encoding: 'utf8', windowsHide: true }).trim();
  const coreDlls = [`python${pythonVersion}.dll`, 'python3.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'];
  const scriptsDir = isWindows ? path.join(venvDir, 'Scripts') : path.join(venvDir, 'bin');

  // 1. Copy core DLLs to Scripts/ directory
  for (const dll of coreDlls) {
    const src = path.join(systemPythonHome, dll);
    const dst = path.join(scriptsDir, dll);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
      logSuccess(`Copied ${dll} to Scripts/`);
    } else {
      logWarning(`DLL not found (may not be needed): ${src}`);
    }
  }

  // Verify all copied DLLs against manifest
  logHeader('Verifying DLL integrity');
  const verificationErrors = dllVerify.verifyAllDlls(scriptsDir, dllManifest);
  if (verificationErrors.length > 0) {
    logError('DLL verification failed:');
    for (const error of verificationErrors) {
      logError(`  - ${error}`);
    }
    throw new Error('DLL integrity verification failed - build aborted');
  }
  logSuccess('All DLLs verified successfully');

  // The bundled interpreter is redistributed, so its licence (PSF) travels
  // with it: into the runtime and into licenses/ (shipped via extraResources).
  const pythonLicense = path.join(systemPythonHome, 'LICENSE.txt');
  if (!fs.existsSync(pythonLicense)) {
    throw new Error(`Python LICENSE.txt not found at ${pythonLicense}`);
  }
  fs.copyFileSync(pythonLicense, path.join(venvDir, 'LICENSE.txt'));
  fs.copyFileSync(pythonLicense, path.join(projectRoot, 'licenses', 'PYTHON-LICENSE.txt'));
  logSuccess('Copied Python LICENSE.txt to python-runtime/ and licenses/PYTHON-LICENSE.txt');

  // 1b. Replace venv launchers with the REAL Python executables.
  // The venv creates lightweight launchers in Scripts/ that delegate to the
  // base interpreter via the "home" field in pyvenv.cfg.  In a bundled/portable
  // venv the original "home" path won't exist on the target machine, so the
  // launchers would hang.  Overwriting them with the real executables (which
  // load pythonXY.dll from the same directory) makes the venv self-contained.
  const realExes = isWindows
    ? [['python.exe', 'python.exe'], ['pythonw.exe', 'pythonw.exe']]
    : [['python3', 'python3']];
  for (const [srcName, dstName] of realExes) {
    const src = path.join(systemPythonHome, srcName);
    const dst = path.join(scriptsDir, dstName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
      logSuccess(`Replaced venv launcher with real ${dstName}`);
    } else {
      logWarning(`Real interpreter not found: ${src}`);
    }
  }

  // 2. Copy DLLs/ directory (extension modules)
  const sysDllsDir = path.join(systemPythonHome, 'DLLs');
  const venvDllsDir = path.join(venvDir, 'DLLs');
  if (fs.existsSync(sysDllsDir)) {
    fs.cpSync(sysDllsDir, venvDllsDir, { recursive: true });
    logSuccess('Copied DLLs/ directory');
  } else {
    logWarning('System Python DLLs/ directory not found');
  }

  // 3. Copy stdlib (Lib/ excluding site-packages)
  const sysLibDir = path.join(systemPythonHome, 'Lib');
  const venvLibDir = isWindows ? path.join(venvDir, 'Lib') : path.join(venvDir, 'lib');

  if (fs.existsSync(sysLibDir)) {
    const libItems = fs.readdirSync(sysLibDir);
    for (const item of libItems) {
      if (item === 'site-packages') continue; // Already managed by venv
      if (item === '__pycache__') continue;
      const srcPath = path.join(sysLibDir, item);
      const dstPath = path.join(venvLibDir, item);
      if (fs.existsSync(dstPath)) continue; // Don't overwrite existing venv files
      try {
        fs.cpSync(srcPath, dstPath, { recursive: true });
      } catch (err) {
        logWarning(`Failed to copy stdlib item ${item}: ${err.message}`);
      }
    }
    logSuccess('Copied stdlib to Lib/');
  } else {
    logWarning('System Python Lib/ directory not found');
  }

  // Install dependencies
  logHeader('Installing Python dependencies');
  const requirementsPath = path.join(projectRoot, 'python', 'requirements.txt');
  
  if (!fs.existsSync(requirementsPath)) {
    throw new Error(`Requirements file not found at: ${requirementsPath}`);
  }
  
  const installCommand = `"${venvPython}" -m pip install -r "${requirementsPath}" --no-cache-dir --no-warn-script-location --extra-index-url https://download.pytorch.org/whl/cpu`;
  
  try {
    execSync(installCommand, {
      stdio: 'inherit',
      windowsHide: true,
      timeout: 600000 // 10 minutes timeout for pip install
    });
  } catch (err) {
    throw new Error(`Failed to install Python dependencies: ${err.message}`);
  }

  if (isWindows) {
    // Relocatable interpreter: pyvenv.cfg's `home` names the BUILD host's
    // Python. With it present, the interpreter takes its stdlib and DLLs/
    // from that host path (or, when the path is absent, from any registered
    // Python of the same version), so the bundle was never self-contained.
    // Without it, python.exe locates its prefix by the Lib\os.py landmark
    // above Scripts\, i.e. this runtime's own copied stdlib, DLLs/ and
    // site-packages, wherever it is installed. (The main process sets
    // PYTHONNOUSERSITE=1 for the worker, which a venv used to imply.)
    const pyvenvCfg = path.join(venvDir, 'pyvenv.cfg');
    if (fs.existsSync(pyvenvCfg)) {
      fs.rmSync(pyvenvCfg);
      logSuccess('Removed pyvenv.cfg (runtime no longer refers to the build host Python)');
    }

    // App-local VC++ C++ runtime: the extension wheels import msvcp140.dll,
    // which a clean Windows install does not have. Copy the STL set from the
    // Visual Studio redistributable folder next to python.exe (the
    // application directory, searched first for every extension module).
    logHeader('Bundling the Visual C++ runtime');
    const crtDir = vcRuntime.findVcRedistCrtDir();
    if (!crtDir) {
      throw new Error('Visual C++ redistributable folder (VC\\Redist\\MSVC\\<version>\\x64\\Microsoft.VC14x.CRT) not found. Install the Visual Studio C++ build tools or set OMSAT_VC_REDIST_DIR.');
    }
    const stlFiles = fs.readdirSync(crtDir).filter((name) => vcRuntime.VC_STL_FILE.test(name));
    if (!stlFiles.some((name) => name.toLowerCase() === 'msvcp140.dll')) {
      throw new Error(`msvcp140.dll not found in ${crtDir}`);
    }
    for (const name of stlFiles) {
      const dst = path.join(scriptsDir, name);
      fs.copyFileSync(path.join(crtDir, name), dst);
      vcRuntime.assertX64Pe(dst);
      verifyMicrosoftSignature(dst);
      logSuccess(`Copied ${name} (Microsoft-signed) from ${crtDir}`);
    }
    const unbundled = vcRuntime.findUnbundledVcRuntimeImports(venvDir);
    if (unbundled.length > 0) {
      for (const { dll, importers } of unbundled) {
        logError(`  - ${dll} imported by ${importers.slice(0, 3).join(', ')}${importers.length > 3 ? ', ...' : ''}`);
      }
      throw new Error('Bundled binaries import VC++ runtime DLLs that the bundle does not contain');
    }
    logSuccess('Every VC++ runtime DLL imported by the bundle is bundled');
  }

  // Strip unnecessary files to reduce size
  logHeader('Stripping unnecessary files');
  
  const sitePackagesPath = isWindows 
    ? path.join(venvDir, 'Lib', 'site-packages')
    : (() => {
        // On Unix, site-packages is under lib/pythonX.Y/site-packages
        const libDir = path.join(venvDir, 'lib');
        if (fs.existsSync(libDir)) {
          const pyDirs = fs.readdirSync(libDir).filter(d => d.startsWith('python'));
          if (pyDirs.length > 0) {
            return path.join(libDir, pyDirs[0], 'site-packages');
          }
        }
        return path.join(libDir, 'site-packages');
      })();
  
  if (fs.existsSync(sitePackagesPath)) {
    // Remove __pycache__ directories and .pyc/.pyo files throughout the venv
    cleanDirectory(venvDir, { directories: ['__pycache__'], extensions: ['.pyc', '.pyo'] });
    
    // Remove test/docs directories ONLY at the top level of each package in site-packages
    // (NOT recursively, to avoid deleting legitimate submodules like torch.testing)
    // IMPORTANT: Some packages (numpy, scipy) have runtime imports from their "tests"
    // directories (e.g. numpy._core.tests._natype). Skip stripping for these packages.
    const skipStripPackages = new Set(['numpy', 'scipy']);
    const topLevelItems = fs.readdirSync(sitePackagesPath);
    for (const item of topLevelItems) {
      const itemPath = path.join(sitePackagesPath, item);
      try {
        const stats = fs.statSync(itemPath);
        if (!stats.isDirectory()) continue;
        if (item.endsWith('.dist-info')) continue;
        if (skipStripPackages.has(item)) continue;

        // Only remove test/docs directories at the SECOND level (inside each package)
        const subItems = fs.readdirSync(itemPath);
        for (const subItem of subItems) {
          const subItemPath = path.join(itemPath, subItem);
          try {
            const subStats = fs.statSync(subItemPath);
            if (!subStats.isDirectory()) continue;
            const lowerName = subItem.toLowerCase();
            if (lowerName === 'tests' || lowerName === 'docs' || lowerName === 'doc' || lowerName === 'examples') {
              fs.rmSync(subItemPath, { recursive: true, force: true });
            }
          } catch (err) {
            // Silently ignore
          }
        }
      } catch (err) {
        // Silently ignore
      }
    }
    
    // Remove dist-info files that are not needed
    const distInfoDirs = fs.readdirSync(sitePackagesPath).filter(file => 
      file.endsWith('.dist-info')
    );
    
    for (const dir of distInfoDirs) {
      const dirPath = path.join(sitePackagesPath, dir);
      
      // Remove RECORD and SOURCES.txt files
      const recordFile = path.join(dirPath, 'RECORD');
      const sourcesFile = path.join(dirPath, 'SOURCES.txt');
      
      if (fs.existsSync(recordFile)) {
        fs.unlinkSync(recordFile);
      }
      
      if (fs.existsSync(sourcesFile)) {
        fs.unlinkSync(sourcesFile);
      }
      
      // License / notice / copying files (license_files/, licenses/,
      // LICENSE, NOTICE, COPYING) are deliberately kept: the bundled
      // wheels are redistributed and their licence texts must travel along.
    }
  }
  
  // Windows: zip the stdlib and the zip-safe pure-Python packages (fewer
  // loose files for the installer to create) and prove the move lost no
  // importable module; see applyZipLayout above.
  if (isWindows) {
    logHeader('Zipping the standard library and pure-Python packages');
    const layout = applyZipLayout(venvPython, venvDir, buildValidationEnv(true));
    logSuccess(`Zipped ${layout.summary.stdlib_files} stdlib files into Lib/${path.basename(layout.summary.stdlib_zip)} and ` +
      `${layout.summary.pure_files} files of ${layout.summary.pure_modules.length} pure packages into Lib/site-packages/${layout.summary.pure_zip}`);
    logSuccess(`Import census: ${layout.before} modules imported before, ${layout.after} after, none lost; ` +
      'zipped modules load from their archives as precompiled .pyc');
  }

  // Validate the venv by importing core modules
  // sherpa_onnx is the primary backend; openvino/torch/transformers are the fallback.
  // Both sets must be importable in the bundled runtime for fully offline operation.
  logHeader('Validating Python environment');
  // On Windows the check also runs with a scrubbed environment (PATH =
  // System32 only, no PYTHON* variables, user site off as the worker runs)
  // and fails unless sys.prefix, sys.base_prefix and every sys.path entry
  // lie inside the runtime: the bundle must not lean on the build host.
  const selfContainedCheck = isWindows
    ? [
        'import os, sys',
        'root = os.path.normcase(os.path.abspath(sys.argv[1]))',
        'inside = lambda p: os.path.normcase(os.path.abspath(p)) == root or os.path.normcase(os.path.abspath(p)).startswith(root + os.sep)',
        'outside = [p for p in [sys.prefix, sys.base_prefix] + [q for q in sys.path if q] if not inside(p)]',
        'sys.exit("RUNTIME_NOT_SELF_CONTAINED: " + repr(outside)) if outside else None',
      ].join('\n') + '\n'
    : '';
  const validationScript = selfContainedCheck +
    "import sherpa_onnx; import openvino; import numpy; import scipy; import soundfile; import torch; import transformers; print('ALL_IMPORTS_OK')";
  const validationEnv = buildValidationEnv(isWindows);

  try {
    const validationOutput = execFileSync(venvPython, ['-c', validationScript, venvDir], {
      encoding: 'utf8',
      windowsHide: true,
      env: validationEnv,
      // Imports run without bytecode caches (stripped above), so allow time
      // for torch/transformers to compile on a slow build host.
      timeout: 180000
    });

    if (!validationOutput.includes('ALL_IMPORTS_OK')) {
      throw new Error(`Validation failed - expected 'ALL_IMPORTS_OK' in output`);
    }

    logSuccess('All imports successful');
  } catch (err) {
    throw new Error(`Validation failed: ${err.message}`);
  }
  
  // Report size
  logHeader('Calculating bundle size');
  const sizeInBytes = getDirectorySize(venvDir);
  const sizeInMB = (sizeInBytes / (1024 * 1024)).toFixed(2);
  
  logSuccess(`Python virtual environment size: ${sizeInMB} MB`);
  logHeader('Python bundle creation completed successfully');
  
  process.exit(0);
} catch (error) {
  logError(`Build script failed: ${error.message}`);
  process.exit(1);
}
}

if (require.main === module) {
  main();
}

module.exports = { resolveColors, buildValidationEnv, compareCensus, applyZipLayout };
