/**
 * handleTranscribe path validation (rewritten for issue #43, Design item 5
 * fold).
 *
 * The old suite validated a temp-WAV filename/containment contract that no
 * production code ever implemented (the main process writes no temp WAV);
 * those phantom fixtures are deleted. The REAL path-containment surface in
 * src/main/index.ts is the Python path validator used by the bundled
 * interpreter resolution — pinned here as single-line source probes: the
 * relative()-based containment, the symlink refusal, and the regular-file
 * requirement.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

describe("Python path validation (the real path-containment surface)", () => {
	describe("relative()-based containment", () => {
		it("containment is decided by path.relative against each allowed base", () => {
			expect(INDEX_SOURCE).toContain("const relPath = relative(normalizedBase, resolvedPath);");
		});

		it("a relative path escaping the base (dot-dot, either separator) is outside", () => {
			expect(INDEX_SOURCE).toContain('return !relPath.startsWith("..") && !relPath.startsWith("..\\\\");');
		});

		it("traversal rejections name the candidate in the reason", () => {
			expect(INDEX_SOURCE).toContain("Path traversal detected: ");
		});

		it("bundled resolution allows exactly the resources root and the cwd", () => {
			expect(INDEX_SOURCE).toContain("const allowedBases = [resourcesPath, process.cwd()];");
		});
	});

	describe("symlink rejection (bundled paths)", () => {
		it("bundled candidates are lstat'd so links cannot masquerade as files", () => {
			expect(INDEX_SOURCE).toContain("const lstats = lstatSync(candidatePath);");
			expect(INDEX_SOURCE).toContain("if (lstats.isSymbolicLink()) {");
		});

		it("the refusal reason names the symlink policy for bundled paths", () => {
			expect(INDEX_SOURCE).toContain("Symlink rejected for bundled path");
		});
	});

	describe("regular-file requirement", () => {
		it("the target must exist as a regular file", () => {
			expect(INDEX_SOURCE).toContain("if (!stats.isFile()) {");
			expect(INDEX_SOURCE).toContain("Not a regular file: ");
		});

		it("a minimum size floor rejects a truncated executable", () => {
			expect(INDEX_SOURCE).toContain("stats.size < 100 * 1024");
		});

		it("the final gate probes the executable with --version via spawn (no shell)", () => {
			expect(INDEX_SOURCE).toContain('spawn(executablePath, ["--version"], {');
		});
	});
});
