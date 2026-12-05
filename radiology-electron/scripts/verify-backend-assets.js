#!/usr/bin/env node

/**
 * Verify Backend Assets for Packaged Release
 *
 * This script ensures all required backend assets are present and valid before building.
 * It validates:
 * - Python worker script and dependencies
 * - Model artifacts (sherpa-onnx model required; OpenVINO .bin optional, .xml)
 * - Vocabulary files
 * - File size constraints (rejects empty/truncated files)
 * - JSON structure validity
 * - XML structure validity
 *
 * Usage:
 *   node scripts/verify-backend-assets.js
 *   or via npm: npm run verify-assets
 *
 * Exit codes:
 *   0 - All critical assets verified successfully (optional-asset failures are
 *       non-fatal warnings; the build chain continues)
 *   1 - Critical assets missing or invalid (build should fail)
 *
 * Model/vocabulary assets whose SHA-256 is recorded in models/MODEL_MANIFEST.md
 * are hash-enforced via KNOWN_MODEL_HASHES below: when the file exists, its
 * content must match the recorded hash (crypto sha256) or the gate fails.
 * Declared artifacts without a recorded hash (silero VAD,
 * medical_dictionary.txt) keep presence + size checks only; they are
 * provisioned manually until their hashes are recorded in
 * the golden manifest (fetch-assets refuses unrecorded assets).
 */

const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');

// ANSI color codes for terminal output
const colors = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  bold: '\x1b[1m'
};

// Minimum file size requirements (in bytes)
const MIN_FILE_SIZES = {
  model_bin: 100 * 1024,      // 100 KB minimum for model binaries
  model_xml: 1024,             // 1 KB minimum for model XML files
  model_onnx: 1024 * 1024,    // 1 MB minimum for ONNX model files (INT8 CTC models are 20-150 MB)
  json: 10,                    // 10 bytes minimum for JSON files
  python: 100,                 // 100 bytes minimum for Python scripts
  python_exe: 100 * 1024,       // 100 KB minimum for Python venv launcher executable
  text: 5,                     // 5 bytes minimum for text files
  tokens_file: 100,            // 100 bytes minimum for sherpa-onnx tokens.txt
  requirements: 50             // 50 bytes minimum for requirements.txt
};

/**
 * Platform-honest bundled-runtime entry point: bundle-python.js produces
 * Scripts/python.exe on Windows and bin/python3 on macOS/Linux, so the asset
 * gate must select the path per platform instead of hardcoding one layout.
 * Returns forward-slash repo-relative paths (separator-agnostic for checks).
 */
function pythonRuntimePath(platform) {
  return platform === 'win32'
    ? 'python-runtime/Scripts/python.exe'
    : 'python-runtime/bin/python3';
}

/**
 * Golden SHA-256 records (sourced from models/MODEL_MANIFEST.md rows) for
 * declared assets that have one. A declared file listed here is hash-enforced:
 * present-but-tampered content fails the gate. Inventing an entry for a file
 * with no recorded hash is forbidden - absence of a record keeps the file on
 * presence/size validation only.
 */
const KNOWN_MODEL_HASHES = {
  'data/models/medasr-openvino/openvino_model.xml':
    '230da6fcd7221c97cdcd22d6e55099c81c1c9fa366f82c852a557f7c8beb3a20',
  'data/models/medasr-openvino/openvino_model.bin':
    '86048b272b07a2580b172af2e5c4c47d7a70ebb08f4e98379f5d543c31651e1e',
  'data/models/medasr-onnx/model.int8.onnx':
    '2c20f03265ee6144c566fd18b0f7bbb4f0d005d11ce9440dd641920210f4c33a',
  'data/models/medasr-onnx/tokens.txt':
    'b43987c0f8f660068a166d155f02b1e439d1f03dda36d50759b4e282e98814f2',
  'data/vocabulary/abbreviations.json':
    '6c111d914a530858ac446fd98c5f700bde17379b2ec67390cefb70a22c85edea',
  'data/vocabulary/radlex-core.json':
    'abcc105c0e7995b9e4ba792488b0895198fb9e54faa05e2c787490633a7c9825',
  'data/vocabulary/hotwords.txt':
    '23828792ae791b5e98efb793ba560ffc44bc411eb1cfebebc9af0329fc61dae8',
  'data/vocabulary/clinical_lexicon.txt':
    'f493dc756e6738a2e00839f1788412d0d0e6d4eec12714be3d64f03832721a59'
};

/**
 * SHA-256 verification against an expected hex digest. Strict boolean:
 * true only when the file is readable and its sha256 equals expectedHex
 * (a malformed or non-64-hex expected value is false, never an exception).
 */
function verifyFileSha256(filePath, expectedHex) {
  if (typeof expectedHex !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHex)) {
    return false;
  }
  try {
    const actual = createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    return actual === expectedHex;
  } catch (err) {
    return false;
  }
}

// Asset categories to verify
const ASSET_CATEGORIES = {
  python_critical: {
    name: 'Python Worker',
    files: [
      { path: 'python/inference_worker.py', type: 'python' },
      { path: 'python/requirements.txt', type: 'requirements' }
    ],
    critical: true
  },
  python_runtime: {
    name: 'Bundled Python Runtime',
    files: [
      { path: pythonRuntimePath(process.platform), type: 'python_exe' }
    ],
    critical: true
  },
  python_optional: {
    name: 'Python Tests',
    files: [
      { path: 'python/test_inference.py', type: 'python' }
    ],
    critical: false
  },
  models_sherpa_critical: {
    name: 'sherpa-onnx MedASR Model (primary backend)',
    files: [
      { path: 'data/models/medasr-onnx/model.int8.onnx', type: 'model_onnx' },
      { path: 'data/models/medasr-onnx/tokens.txt', type: 'tokens_file' }
    ],
    critical: true
  },
  models_critical: {
    name: 'OpenVINO Model Artifacts (fallback backend)',
    patterns: [
      {
        path: 'data/models/medasr-openvino/openvino_model.bin',
        type: 'model_bin',
        // Release builds ship the sherpa-onnx engine only: these weights have
        // no public non-gated source and are not bundled. Absent is a
        // warning; present must still match its manifest SHA-256 (and the
        // size floor), so a wrong or truncated file stays CRITICAL.
        optionalIfMissing: true,
        missingWarning: 'OpenVINO weights not bundled - the OpenVINO fallback engine is unavailable in this build (sherpa-onnx is the only engine)'
      },
      { path: 'data/models/medasr-openvino/openvino_model.xml', type: 'model_xml' }
    ],
    critical: true
  },
  vad_optional: {
    name: 'Silero VAD Model (optional voice activity detection)',
    files: [
      { path: 'data/models/silero-vad/silero_vad.onnx', type: 'model_bin' }
    ],
    critical: false
  },
  vocabulary_critical: {
    name: 'Vocabulary Files',
    files: [
      { path: 'data/vocabulary/abbreviations.json', type: 'json' },
      { path: 'data/vocabulary/radlex-core.json', type: 'json' },
      { path: 'data/vocabulary/hotwords.txt', type: 'text' },
      { path: 'data/vocabulary/clinical_lexicon.txt', type: 'text' }
    ],
    critical: true
  },
  vocabulary_optional: {
    name: 'Optional Vocabulary Files',
    files: [
      { path: 'data/vocabulary/medical_dictionary.txt', type: 'text' }
    ],
    critical: false
  }
};

// Logging utilities
function log(message, color = colors.reset) {
  console.log(`${color}${message}${colors.reset}`);
}

function logSuccess(message) {
  log(`✓ ${message}`, colors.green);
}

function logError(message) {
  log(`✗ ${message}`, colors.red);
}

function logWarning(message) {
  log(`⚠ ${message}`, colors.yellow);
}

function logHeader(message) {
  console.log();
  log(colors.bold + colors.blue + message + colors.reset);
  console.log('='.repeat(message.length));
}

function logSection(message) {
  console.log();
  log(colors.bold + message + colors.reset);
}

/**
 * Check if a file exists and is a regular file (not a symlink or directory)
 * This is a strict check to prevent directory masquerading and symlink attacks
 */
function isRegularFile(filePath) {
  try {
    // Use lstat to detect symlinks (doesn't follow them)
    const lstats = fs.lstatSync(filePath);

    // Reject symlinks
    if (lstats.isSymbolicLink()) {
      return { valid: false, error: 'Is a symlink (not a regular file)' };
    }

    // Reject directories
    if (lstats.isDirectory()) {
      return { valid: false, error: 'Is a directory (not a regular file)' };
    }

    // Must be a regular file
    if (!lstats.isFile()) {
      return { valid: false, error: 'Not a regular file' };
    }

    return { valid: true, stats: lstats };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { valid: false, error: 'File not found' };
    }
    if (err.code === 'EACCES') {
      return { valid: false, error: 'Permission denied' };
    }
    return { valid: false, error: `Stat error: ${err.message}` };
  }
}

/**
 * Check if a directory exists
 */
function directoryExists(dirPath) {
  try {
    const stats = fs.statSync(dirPath);
    return stats.isDirectory();
  } catch (err) {
    return false;
  }
}

/**
 * Get file size in human-readable format
 */
function getFileSize(filePath) {
  try {
    const stats = fs.statSync(filePath);
    const bytes = stats.size;

    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return 'Unknown size (file not found)';
    }
    if (err.code === 'EACCES') {
      return 'Unknown size (permission denied)';
    }
    return 'Unknown size';
  }
}

/**
 * Validate minimum file size based on file type
 */
function validateFileSize(filePath, type, actualSize) {
  const minSize = MIN_FILE_SIZES[type] || 0;

  if (actualSize < minSize) {
    const minSizeHuman = minSize < 1024 ? `${minSize} B` :
                        minSize < 1024 * 1024 ? `${(minSize / 1024).toFixed(2)} KB` :
                        `${(minSize / (1024 * 1024)).toFixed(2)} MB`;
    return {
      valid: false,
      error: `File too small: ${actualSize} B (minimum: ${minSizeHuman})`
    };
  }

  return { valid: true };
}

/**
 * Validate JSON file by attempting to parse it
 */
function validateJsonFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');

    // Check for whitespace-only content
    const trimmedContent = content.trim();
    if (trimmedContent.length === 0) {
      return { valid: false, error: 'File contains only whitespace' };
    }

    // Try to parse JSON
    JSON.parse(content);
    return { valid: true };
  } catch (err) {
    return { valid: false, error: `Invalid JSON: ${err.message}` };
  }
}

/**
 * Validate XML file with basic structural sanity checks
 * Note: We use basic regex checks to avoid heavy XML parser dependencies
 */
function validateXmlFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');

    // Check for whitespace-only content
    const trimmedContent = content.trim();
    if (trimmedContent.length === 0) {
      return { valid: false, error: 'File contains only whitespace' };
    }

    // Basic XML structure checks
    // Must have opening and closing tags
    if (!trimmedContent.match(/<[^>]+>/)) {
      return { valid: false, error: 'No XML tags found' };
    }

    // Check for typical OpenVINO XML root elements
    const rootElements = ['<net', '<model', '<root', '<opencv_storage'];
    const hasValidRoot = rootElements.some(root => trimmedContent.includes(root));

    if (!hasValidRoot) {
      return { valid: false, error: 'Missing valid XML root element (expected <net>, <model>, <root>, or <opencv_storage>)' };
    }

    // Check for balanced tags (simple heuristic)
    const openTags = (trimmedContent.match(/<[^\/][^>]*>/g) || []).length;
    const closeTags = (trimmedContent.match(/<\/[^>]+>/g) || []).length;

    // Allow some margin for self-closing tags
    if (openTags > 0 && closeTags > 0 && Math.abs(openTags - closeTags) > openTags * 0.5) {
      return { valid: false, error: 'Unbalanced XML tags detected' };
    }

    return { valid: true };
  } catch (err) {
    return { valid: false, error: `XML validation error: ${err.message}` };
  }
}

/**
 * Validate text file for non-whitespace content
 */
function validateTextFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const trimmedContent = content.trim();

    if (trimmedContent.length === 0) {
      return { valid: false, error: 'File contains only whitespace' };
    }

    return { valid: true };
  } catch (err) {
    return { valid: false, error: `Text validation error: ${err.message}` };
  }
}

/**
 * Verify a single file with comprehensive validation
 */
function verifyFile(fileSpec, category) {
  const filePath = fileSpec.path;
  const fileType = fileSpec.type;

  // Step 1: Check if it's a regular file (not symlink, not directory)
  const fileCheck = isRegularFile(filePath);
  if (!fileCheck.valid && fileSpec.optionalIfMissing && fileCheck.error === 'File not found') {
    // Only true absence downgrades; a symlink, directory or unreadable
    // path for an optional asset is still a critical failure.
    return {
      success: false,
      path: filePath,
      category: category.name,
      critical: false,
      error: fileSpec.missingWarning || 'File not found'
    };
  }
  if (!fileCheck.valid) {
    return {
      success: false,
      path: filePath,
      category: category.name,
      critical: category.critical,
      error: fileCheck.error
    };
  }

  const stats = fileCheck.stats;
  const size = stats.size;

  // Step 2: Validate minimum file size
  const sizeCheck = validateFileSize(filePath, fileType, size);
  if (!sizeCheck.valid) {
    return {
      success: false,
      path: filePath,
      category: category.name,
      critical: category.critical,
      error: sizeCheck.error
    };
  }

  // Step 3: Type-specific validation
  let typeCheck = { valid: true };

  switch (fileType) {
    case 'json':
      typeCheck = validateJsonFile(filePath);
      break;
    case 'model_xml':
      typeCheck = validateXmlFile(filePath);
      break;
    case 'python':
    case 'requirements':
    case 'text':
      typeCheck = validateTextFile(filePath);
      break;
    case 'model_bin':
    case 'model_onnx':
      // For binary model files, size check is sufficient
      break;
    case 'tokens_file':
      typeCheck = validateTextFile(filePath);
      break;
    default:
      // Unknown type, just check size
      break;
  }

  if (!typeCheck.valid) {
    return {
      success: false,
      path: filePath,
      category: category.name,
      critical: category.critical,
      error: typeCheck.error
    };
  }

  // Step 4: SHA-256 enforcement for assets with a recorded golden hash
  const expectedHash = KNOWN_MODEL_HASHES[filePath];
  if (expectedHash && !verifyFileSha256(filePath, expectedHash)) {
    return {
      success: false,
      path: filePath,
      category: category.name,
      critical: category.critical,
      error: `SHA256 hash mismatch (expected ${expectedHash.substring(0, 16)}...) - content does not match models/MODEL_MANIFEST.md`
    };
  }

  // All checks passed
  const sizeHuman = size < 1024 ? `${size} B` :
                    size < 1024 * 1024 ? `${(size / 1024).toFixed(2)} KB` :
                    `${(size / (1024 * 1024)).toFixed(2)} MB`;

  return {
    success: true,
    path: filePath,
    category: category.name,
    size: sizeHuman
  };
}

/**
 * Verify all assets in a category
 */
function verifyCategory(category) {
  const results = [];
  const files = category.files || category.patterns || [];

  for (const fileSpec of files) {
    const result = verifyFile(fileSpec, category);
    results.push(result);

    if (result.success) {
      logSuccess(`${result.path} (${result.size})`);
    } else if (result.critical) {
      logError(`${result.path}: ${result.error}`);
    } else {
      logWarning(`${result.path}: ${result.error} (optional)`);
    }
  }

  return results;
}

/**
 * Main verification function
 */
function verifyAssets() {
  logHeader('Backend Asset Verification');
  log('Checking all required backend assets for packaged release...\n');

  const allResults = [];
  let criticalErrors = 0;
  let optionalWarnings = 0;

  for (const [categoryKey, category] of Object.entries(ASSET_CATEGORIES)) {
    logSection(`Verifying: ${category.name}`);
    const results = verifyCategory(category);
    allResults.push(...results);
  }

  // Summary
  logSection('Verification Summary');

  const successful = allResults.filter(r => r.success).length;
  const criticalFailed = allResults.filter(r => !r.success && r.critical).length;
  const optionalFailed = allResults.filter(r => !r.success && !r.critical).length;

  log(`Total files checked: ${allResults.length}`);
  logSuccess(`Files verified: ${successful}`);

  if (criticalFailed > 0) {
    criticalErrors = criticalFailed;
    logError(`Critical files failed validation: ${criticalFailed}`);
  }

  if (optionalFailed > 0) {
    optionalWarnings = optionalFailed;
    logWarning(`Optional files failed validation: ${optionalWarnings}`);
  }

  console.log();

  // Detailed listing of failed files
  if (criticalFailed > 0 || optionalFailed > 0) {
    logSection('Failed Validation Details');
    allResults
      .filter(r => !r.success)
      .forEach(r => {
        const prefix = r.critical ? '[CRITICAL]' : '[OPTIONAL]';
        log(`${prefix} ${r.path}: ${r.error}`, r.critical ? colors.red : colors.yellow);
      });
    console.log();
  }

  // Exit with appropriate code
  if (criticalErrors > 0) {
    logHeader('VERIFICATION FAILED');
    logError('Build aborted: Critical backend assets failed validation.');
    log('Please fix the validation errors above before building the package.');
    console.log();
    process.exit(1);
  } else if (optionalWarnings > 0) {
    logHeader('VERIFICATION SUCCESSFUL (with warnings)');
    logWarning('Some optional assets failed validation, but build can proceed.');
    console.log();
    process.exit(0); // warnings are non-fatal; exit 0 so && chains continue
  } else {
    logHeader('VERIFICATION SUCCESSFUL');
    logSuccess('All required backend assets passed validation. Ready to build.');
    console.log();
    process.exit(0);
  }
}

// Run verification if executed directly
if (require.main === module) {
  verifyAssets();
}

module.exports = {
  verifyAssets,
  verifyFile,
  verifyFileSha256,
  pythonRuntimePath,
  ASSET_CATEGORIES,
  KNOWN_MODEL_HASHES
};
