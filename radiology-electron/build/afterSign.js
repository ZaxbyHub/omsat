'use strict';

/**
 * afterSign hook (issue #24, signing readiness; audit #6 C7-partial, F-160).
 *
 * electron-builder invokes this after pack+sign, before packaging into
 * distributables. The hook body runs only when a signing step actually
 * occurred; with no certificate configured it must be a silent no-op so
 * unsigned local/CI builds are byte-for-byte unaffected.
 *
 * Env-driven signing (no config keys needed — electron-builder reads these
 * natively):
 *   CSC_LINK            path/URL to the signing certificate (PFX/P12)
 *   CSC_KEY_PASSWORD    certificate password
 * HSM/EV and cloud-signing fields (signtoolOptions, azureSignOptions) are
 * documented in docs/CODE_SIGNING.md and are a maintainer procurement
 * decision tracked in the remediation tracker (#26).
 *
 * Resolution: string hook values resolve against process.cwd()
 * (app-builder-lib out/util/resolve.js) — every repo build script runs
 * electron-builder from radiology-electron/, where "build/afterSign.js"
 * resolves to this file.
 */

function afterSign(context) {
  const signed = Boolean(
    process.env.CSC_LINK || process.env.WIN_CSC_LINK || process.env.CSC_NAME,
  );
  if (!signed) {
    return; // silent no-op: unsigned build, zero behavior change
  }
  try {
    const packager = context && context.packager ? context.packager.appInfo.productFilename : 'app';
    console.log(`[afterSign] ${packager} was signed; verification hook-point reached.`);
    console.log('[afterSign] Plug in installer fingerprint checks here when the certificate is procured (#26).');
  } catch (err) {
    // Log-only seam: never fail the packaging run from this hook.
    console.warn(`[afterSign] verification hook-point warning: ${err && err.message}`);
  }
}

module.exports = afterSign;

// Self-invoke under direct execution so `node build/afterSign.js` exercises
// the real env-unset early-return (acceptance check C4 runs exactly that).
if (require.main === module) {
  afterSign(undefined);
}
