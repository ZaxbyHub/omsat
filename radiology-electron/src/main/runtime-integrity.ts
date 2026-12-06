/**
 * Bundled-runtime completeness check (install-speed design, PR #84 review R3).
 *
 * A Windows installer build ships most of the Python runtime as one archive
 * that the installer unpacks in its last step (scripts/runtime_payload.py).
 * `pack` leaves PAYLOAD_PACKED_MARKER in the runtime root; a successful
 * `unpack` writes PAYLOAD_INSTALLED_MANIFEST there. If the installer was
 * stopped (killed, power loss) after registering the app but before the
 * unpack finished, the interpreter exists but its packages do not, and the
 * worker would die with an obscure import error. This check turns that state
 * into one clear "installation incomplete, re-run the installer" error.
 *
 * Builds without the payload (dev, `electron-builder --dir`, macOS, Linux)
 * have no marker, so the check never fires for them.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

/** scripts/runtime_payload.py PACKED_MARKER (pinned by a test). */
export const PAYLOAD_PACKED_MARKER = "omsat-runtime-packed.json";
/** scripts/runtime_payload.py INSTALLED_MANIFEST (pinned by a test). */
export const PAYLOAD_INSTALLED_MANIFEST = "omsat-payload-manifest.json";

export interface RuntimeIncompleteError {
	code: "INSTALLATION_INCOMPLETE";
	detail: string;
	remediation: string;
	source: string;
}

/**
 * Returns an INSTALLATION_INCOMPLETE error when `runtimeDir` was packed for
 * the installer but never completely unpacked, otherwise null.
 */
export function checkBundledRuntimeComplete(
	runtimeDir: string,
	exists: (path: string) => boolean = existsSync,
): RuntimeIncompleteError | null {
	if (!exists(join(runtimeDir, PAYLOAD_PACKED_MARKER))) {
		return null; // a loose runtime: nothing to unpack
	}
	if (exists(join(runtimeDir, PAYLOAD_INSTALLED_MANIFEST))) {
		return null; // unpacked and verified by the installer
	}
	return {
		code: "INSTALLATION_INCOMPLETE",
		detail:
			`The OMSAT-C installation is incomplete: the bundled Python runtime in ${runtimeDir} ` +
			`was never fully unpacked (${PAYLOAD_INSTALLED_MANIFEST} is missing). ` +
			"This happens when the installer is stopped before it finishes.",
		remediation: "Installation incomplete - please run the OMSAT-C installer again to repair it.",
		source: "checkBundledRuntimeComplete",
	};
}
