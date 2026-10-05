/**
 * Worker Integrity Hash — adversarial (rewritten for issue #43).
 *
 * The 14+ local clones of the verifier (and their STALE hash constant) are
 * deleted. Instead:
 *   - the pin is regex-EXTRACTED from index.ts source at runtime into a
 *     prefixed binding, checked for 64-lowercase-hex and non-placeholder;
 *   - the REAL python/inference_worker.py is hashed with the production
 *     CRLF normalization and compared to that extracted pin — this is the
 *     SAME equality computation verify-gates.test.js pins from the
 *     build-gate side (its "committed pin equals the LF-normalized worker
 *     hash" check, verify-gates.test.js:97-107), asserted here from the
 *     test side too; what is DISTINCT in this file is the pin-shape
 *     contract (64 lowercase hex, never the placeholder) and the
 *     fail-closed abort + verifier/script-path-resolver internals pins;
 *   - the integrity verdict's fail-closed ABORT (the `return;` inside the
 *     invalid-script branch) is structurally pinned: an advisory-only
 *     verification that logs and spawns anyway goes red here.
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

		it("sha256 of the REAL python/inference_worker.py (CRLF-normalized) equals the extracted pin", async () => {
			// Concurrent-tamper race (PR-59 review PRR-001): verify-gates'
			// in-test adversarial attacks rewrite python/inference_worker.py
			// IN PLACE, so a fork of this suite can read the file mid-tamper
			// and hash the attacker's bytes (observed 2/4 flake). Every
			// attack restores the original bytes before its test ends, so
			// re-reading to stability converges: up to 5 reads with a short
			// sleep, and only the LAST read's hash is asserted below.
			const readNormalizedHash = (): string =>
				createHash("sha256")
					.update(readFileSync(WORKER_SCRIPT_PATH).toString("utf8").replace(/\r\n/g, "\n"))
					.digest("hex");
			let computed = readNormalizedHash();
			for (
				let attempt = 1;
				attempt < 5 && computed !== extractedWorkerHashPin;
				attempt++
			) {
				await new Promise((resolve) => setTimeout(resolve, 50));
				computed = readNormalizedHash();
			}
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

		it("an invalid script ABORTS the spawn: the invalid-verdict block contains the return", () => {
			// Structural pin (PR-59 review PRR-004): deleting only the
			// `return;` inside the invalid-script branch — keeping the
			// advisory console.error and the error status emit — previously
			// left this suite green, because no assertion bound the ABORT.
			// Negative control: remove the `return;` from the block below
			// in index.ts and this test goes red (advisory-without-abort is
			// exactly the regression class being pinned).
			const opener = "if (!isScriptValid) {";
			const start = INDEX_SOURCE.indexOf(opener);
			expect(start, `${opener} block not found in index.ts`).toBeGreaterThanOrEqual(0);
			// Balanced-brace extraction of the whole branch body.
			let depth = 0;
			let end = start;
			for (; end < INDEX_SOURCE.length; end++) {
				if (INDEX_SOURCE[end] === "{") depth++;
				else if (INDEX_SOURCE[end] === "}") {
					depth--;
					if (depth === 0) break;
				}
			}
			const block = INDEX_SOURCE.slice(start, end + 1);
			expect(block, "the invalid-script branch has no closing brace").toContain("}");
			expect(block).toContain("return;");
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
