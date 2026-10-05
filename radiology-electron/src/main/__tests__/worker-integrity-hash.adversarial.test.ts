/**
 * Worker Integrity Hash — adversarial (rewritten for issue #43).
 *
 * The 14+ local clones of the verifier (and their STALE hash constant) are
 * deleted. Instead:
 *   - the pin is regex-EXTRACTED from index.ts source at runtime into a
 *     prefixed binding, checked for 64-lowercase-hex and non-placeholder;
 *   - the REAL python/inference_worker.py is hashed with the production
 *     CRLF normalization and compared to that extracted pin — this catches
 *     a stale pin inside index.ts itself (the issue-#34 class), going one
 *     step beyond verify-gates.test.js which pins the same equality from
 *     the build-gate side;
 *   - the verifier's and the script-path resolver's internals are pinned
 *     as single-line source probes.
 */

import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");
const WORKER_SCRIPT_PATH = join(APP_ROOT, "python", "inference_worker.py");

// Prefixed, extracted from the real source — never a locally retyped constant.
const extractedWorkerHashPin = INDEX_SOURCE.match(
	/const EXPECTED_PYTHON_WORKER_HASH = "([0-9a-fA-F]+)";/,
)?.[1];

describe("Worker Integrity Hash - Adversarial Tests", () => {
	describe("HOTFIX VALIDATION: the pin inside index.ts source", () => {
		it("the pinned hash is 64 lowercase hex characters, not a placeholder", () => {
			expect(extractedWorkerHashPin).toBeDefined();
			expect(extractedWorkerHashPin).toMatch(/^[0-9a-f]{64}$/);
			expect(extractedWorkerHashPin).not.toBe("SHA256_HASH_PLACEHOLDER");
		});

		it("sha256 of the REAL python/inference_worker.py (CRLF-normalized) equals the extracted pin", () => {
			const normalizedContent = readFileSync(WORKER_SCRIPT_PATH)
				.toString("utf8")
				.replace(/\r\n/g, "\n");
			const computed = createHash("sha256").update(normalizedContent).digest("hex");
			expect(computed).toBe(extractedWorkerHashPin);
		});
	});

	describe("ATTACK VECTOR 3: false-positive integrity failures (verifier internals, source-anchored)", () => {
		it("hashing normalizes CRLF to LF so the pin is platform-independent", () => {
			expect(INDEX_SOURCE).toContain('fileBuffer.toString("utf8").replace(/\\r\\n/g, "\\n")');
		});

		it("a placeholder pin skips verification instead of failing closed on dev builds", () => {
			expect(INDEX_SOURCE).toContain('!== "SHA256_HASH_PLACEHOLDER"');
		});

		it("a hash mismatch returns false and logs expected vs got", () => {
			expect(INDEX_SOURCE).toContain("if (hash !== EXPECTED_PYTHON_WORKER_HASH) {");
			expect(INDEX_SOURCE).toContain("[Security] Worker script hash mismatch!");
		});

		it("a missing script is an explicit not-found failure", () => {
			expect(INDEX_SOURCE).toContain("[Security] Worker script not found:");
		});
	});

	describe("ATTACK VECTOR 2: script path resolution branches (source-anchored)", () => {
		it("dev mode resolves the script under the project root's python dir", () => {
			expect(INDEX_SOURCE).toContain('return join(process.cwd(), "python", "inference_worker.py");');
		});

		it("packaged mode resolves the script under the bundled resources dir", () => {
			expect(INDEX_SOURCE).toContain(
				'return join(process.resourcesPath, "python", "inference_worker.py");',
			);
		});

		it("the spawn routine verifies exactly the script path it resolved, before spawning", () => {
			expect(INDEX_SOURCE).toContain("const scriptPath = getPythonScriptPath();");
			expect(INDEX_SOURCE).toContain("await verifyWorkerScriptIntegrity(scriptPath);");
		});
	});
});
