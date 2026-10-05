/**
 * Test-collection scope meta-test (issue #43, AC1 — the F-105 class guard).
 *
 * Binds vitest's include globs to the on-disk test inventory: every file
 * under src/** whose name follows the test-or-spec convention (*.test.* OR
 * *.spec.*, any extension) must be claimed by an include glob of the REAL
 * config — imported here, never restated — or appear in the explicit
 * exclusion list below. A test file present on disk but collected by no
 * project fails this suite listing the orphan, so the "green suite that
 * quietly skips files" regression class can never return.
 *
 * The glob matcher is hand-rolled (picomatch is not a dependency): brace
 * expansion plus zero-segment globstar cover the config's globs — the main
 * project's include must claim BOTH a root-level src/main/foo.test.ts AND
 * the nested committed .js file under __tests__.
 */

import { describe, expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const SRC_DIR = join(APP_ROOT, "src");

/** File-name convention: `*.test.*` OR `*.spec.*`, any extension. */
const TEST_FILE_NAME_RE = /(?:^|[.])(?:test|spec)[.][^.]+$/;

/**
 * Files deliberately NOT collected; each entry needs an inline reason.
 * Currently empty — every convention-matching on-disk file is claimed.
 */
const EXPLICIT_EXCLUSIONS: readonly string[] = [];

/** Structural slice of the config module's default export (defensive cast). */
interface ConfigLike {
	test?: { include?: string[] | string; projects?: unknown };
}

/** Loads every include glob from the real config (top level + each project). */
async function loadIncludeGlobs(): Promise<string[]> {
	const config = (await import("../../../vitest.config")).default as unknown as ConfigLike;
	const globs: string[] = [];
	const pushInclude = (include: string[] | string | undefined): void => {
		if (typeof include === "string") globs.push(include);
		else if (Array.isArray(include)) globs.push(...include);
	};
	pushInclude(config.test?.include);
	const projects = (config.test?.projects ?? []) as ConfigLike[];
	for (const project of projects) {
		pushInclude(project.test?.include);
	}
	return globs;
}

/** Recursively collects convention-matching files (posix, APP_ROOT-relative). */
function walkTestFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			walkTestFiles(full, out);
		} else if (TEST_FILE_NAME_RE.test(entry.name)) {
			out.push(relative(APP_ROOT, full).replace(/\\/g, "/"));
		}
	}
	return out;
}

/** Expands one brace group at a time: `a.{ts,js}` -> ["a.ts", "a.js"]. */
function expandBraces(glob: string): string[] {
	const group = glob.match(/\{([^{}]+)\}/);
	if (!group) return [glob];
	const expanded: string[] = [];
	for (const alternative of group[1].split(",")) {
		expanded.push(...expandBraces(glob.replace(group[0], alternative)));
	}
	return expanded;
}

/** One glob segment as a segment regexp (`*`/`?` never cross a `/`). */
function segmentRegExp(segment: string): RegExp {
	const body = segment
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]");
	return new RegExp(`^${body}$`);
}

/** picomatch-subset match: brace expansion + `**` matching zero+ segments. */
function globMatches(glob: string, posixPath: string): boolean {
	return expandBraces(glob).some((pattern) => {
		const patternSegs = pattern.split("/");
		const pathSegs = posixPath.split("/");
		const matchFrom = (i: number, j: number): boolean => {
			if (i === patternSegs.length) return j === pathSegs.length;
			if (patternSegs[i] === "**") {
				for (let k = j; k <= pathSegs.length; k++) {
					if (matchFrom(i + 1, k)) return true;
				}
				return false;
			}
			if (j === pathSegs.length) return false;
			return segmentRegExp(patternSegs[i]).test(pathSegs[j]) && matchFrom(i + 1, j + 1);
		};
		return matchFrom(0, 0);
	});
}

describe("test collection scope", () => {
	it("imports the real vitest config and loads its include globs", async () => {
		const globs = await loadIncludeGlobs();
		expect(globs.length).toBeGreaterThan(0);
		// Both the main and the renderer projects' globs are in the loaded set.
		expect(globs.some((g) => g.startsWith("src/main/"))).toBe(true);
		expect(globs.some((g) => g.startsWith("src/renderer/"))).toBe(true);
	});

	it("claims every on-disk test file (no orphan the includes silently miss)", async () => {
		const globs = await loadIncludeGlobs();
		const onDisk = walkTestFiles(SRC_DIR).sort();
		// Sanity: the walk is not vacuous — it at least sees this very file.
		expect(onDisk).toContain("src/main/__tests__/test-collection-scope.test.ts");
		const orphans = onDisk.filter(
			(pathName) =>
				!EXPLICIT_EXCLUSIONS.includes(pathName) &&
				!globs.some((glob) => globMatches(glob, pathName)),
		);
		const message =
			`on-disk test files claimed by no vitest include glob (and absent from ` +
			`EXPLICIT_EXCLUSIONS): [${orphans.join(", ")}]. Add the file to a project ` +
			`include in vitest.config.ts, or document it in EXPLICIT_EXCLUSIONS with ` +
			`a reason.`;
		expect(orphans, message).toEqual([]);
	});

	it("matcher honors brace expansion and zero-segment globstar on the config's own globs", () => {
		const mainGlob = "src/main/**/*.test.{ts,js}";
		// `**/` matches ZERO segments: a root-level main test file is claimed...
		expect(globMatches(mainGlob, "src/main/handleTranscribe.contract.test.ts")).toBe(true);
		// ...and one nested level, including a committed .js test file.
		expect(globMatches(mainGlob, "src/main/__tests__/verify-gates.test.js")).toBe(true);
		// Brace expansion excludes extensions not listed.
		expect(globMatches(mainGlob, "src/main/__tests__/verify-gates.test.mjs")).toBe(false);
		const rendererGlob = "src/renderer/__tests__/**/*.test.{ts,tsx}";
		expect(globMatches(rendererGlob, "src/renderer/__tests__/c16-audio-pipeline.test.ts")).toBe(true);
		expect(globMatches(rendererGlob, "src/renderer/__tests__/c5-a11y-baseline.test.tsx")).toBe(true);
		// A future spec-convention file is NOT claimed by a test-only glob —
		// it surfaces as an orphan above instead of silently never collecting.
		expect(globMatches(mainGlob, "src/main/__tests__/future.spec.ts")).toBe(false);
	});
});
