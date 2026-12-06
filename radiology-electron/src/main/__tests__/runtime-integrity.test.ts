/*
 * PR #84 review R3: an installer killed mid-unpack leaves a registered app
 * whose bundled runtime has the interpreter but not its packages. The main
 * process must report "installation incomplete" instead of starting a worker
 * that dies on an import error (or falling back to a system Python).
 *
 * Real files in a temp dir; the marker/manifest names are pinned to the
 * Python side (scripts/runtime_payload.py), which writes them.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkBundledRuntimeComplete,
	PAYLOAD_INSTALLED_MANIFEST,
	PAYLOAD_PACKED_MARKER,
} from "../runtime-integrity";

const APP_DIR = join(__dirname, "..", "..", "..");

describe("bundled runtime completeness (installer killed mid-unpack)", () => {
	const dirs: string[] = [];
	const runtime = (...files: string[]): string => {
		const dir = mkdtempSync(join(tmpdir(), "omsat-rt-"));
		dirs.push(dir);
		for (const f of files) writeFileSync(join(dir, f), "{}");
		return dir;
	};
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("reports INSTALLATION_INCOMPLETE when the runtime was packed but never unpacked", () => {
		const dir = runtime(PAYLOAD_PACKED_MARKER);
		const err = checkBundledRuntimeComplete(dir);
		expect(err).not.toBeNull();
		expect(err?.code).toBe("INSTALLATION_INCOMPLETE");
		expect(err?.remediation).toMatch(/installation incomplete/i);
		expect(err?.remediation).toMatch(/run the OMSAT-C installer again/);
		expect(err?.detail).toContain(PAYLOAD_INSTALLED_MANIFEST);
	});

	it("accepts a runtime the installer unpacked and verified", () => {
		expect(checkBundledRuntimeComplete(runtime(PAYLOAD_PACKED_MARKER, PAYLOAD_INSTALLED_MANIFEST))).toBeNull();
	});

	it("never fires for a loose runtime (dev, --dir, macOS/Linux builds) or a missing one", () => {
		expect(checkBundledRuntimeComplete(runtime())).toBeNull();
		expect(checkBundledRuntimeComplete(runtime(PAYLOAD_INSTALLED_MANIFEST))).toBeNull();
		expect(checkBundledRuntimeComplete(join(tmpdir(), "omsat-no-such-runtime-dir"))).toBeNull();
	});

	it("uses the exact names scripts/runtime_payload.py writes", () => {
		const py = readFileSync(join(APP_DIR, "scripts", "runtime_payload.py"), "utf8");
		expect(py).toContain(`PACKED_MARKER = "${PAYLOAD_PACKED_MARKER}"`);
		expect(py).toContain(`INSTALLED_MANIFEST = "${PAYLOAD_INSTALLED_MANIFEST}"`);
	});

	it("resolvePythonExecutable checks the bundled runtime first and returns the error without a system fallback", () => {
		const src = readFileSync(join(APP_DIR, "src", "main", "index.ts"), "utf8");
		const fn = src.slice(src.indexOf("async function resolvePythonExecutable"));
		const body = fn.slice(0, fn.indexOf("\n}\n"));
		const check = body.indexOf('checkBundledRuntimeComplete(join(resourcesPath, "python-runtime"))');
		expect(check).toBeGreaterThan(0);
		expect(body.slice(check)).toMatch(/^[^\n]*\n\s*if \(incomplete\) \{\s*return incomplete;\s*\}/);
		// Before the bundled-candidate loop and the system-Python fallback.
		expect(check).toBeLessThan(body.indexOf("for (const candidatePath of bundledPaths)"));
		expect(check).toBeLessThan(body.indexOf("findSystemPython("));
		// The renderer is told: the spawn path surfaces every StartupError.
		expect(src).toMatch(/\| "INSTALLATION_INCOMPLETE";/);
		expect(src).toContain("message: `Initialization failed: ${error.code}. ${error.remediation}`");
	});
});
