/**
 * Test-collection scope meta-test (issue #43, AC1 — the F-105 class guard).
 *
 * Binds the include globs vitest ACTUALLY collects to the on-disk test
 * inventory: every file under src/** whose name follows the test-or-spec
 * convention (*.test.* OR *.spec.*, any extension) must be claimed by a
 * PROJECT include of the REAL config — imported here, never restated — or
 * appear in the explicit exclusion list below. A test file present on disk
 * but collected by no project fails this suite listing the orphan, so the
 * "green suite that quietly skips files" regression class can never return.
 *
 * Only each project's test.projects[].test.include is loaded: under
 * vitest-4 `projects` the config's TOP-LEVEL test.include collects nothing
 * (execution-proven in the PR-59 review, where narrowing only the main
 * project's include to src/main/__tests__/** dropped the six root-level
 * files while the inert top-level glob still claimed them and an earlier
 * union-loading version of this test stayed falsely green). A loaded set
 * that is empty — or contains a negation glob ('!...') — is a hard error
 * naming the config: the guard never certifies vacuously or over syntax
 * it cannot interpret.
 *
 * The glob matcher is hand-rolled (picomatch is not a dependency): brace
 * expansion, zero-segment globstar, and picomatch's dot:false semantics —
 * a wildcard segment (`*`/`?`/`**`) never matches a dot-leading path
 * segment, while a glob naming a dot-leading segment explicitly still
 * matches. The main project's include must claim BOTH a root-level
 * src/main/foo.test.ts AND the nested committed .js file under __tests__.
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
 * Files deliberately NOT collected by any project include. This is a plain
 * path list: nothing here ENFORCES an inline reason — keep entries
 * documented by convention. Currently empty — every convention-matching
 * on-disk file is claimed.
 */
const EXPLICIT_EXCLUSIONS: readonly string[] = [];

/** Structural slice of the config module's default export (defensive cast). */
interface ConfigLike {
	test?: { include?: string[] | string; projects?: unknown };
}

/**
 * Collects the include globs vitest actually collects from a config shape:
 * ONLY test.projects[].test.include. Throws (rather than returns an empty
 * claim) when the projects expose no include globs at all, or when any
 * include glob is a negation — the matcher below does not implement
 * negation, and a '!'-glob must never silently narrow what this suite
 * certifies.
 */
function collectProjectGlobs(config: ConfigLike): string[] {
	const globs: string[] = [];
	for (const project of (config.test?.projects ?? []) as ConfigLike[]) {
		const include = project.test?.include;
		if (typeof include === "string") globs.push(include);
		else if (Array.isArray(include)) globs.push(...include);
	}
	const negated = globs.find((glob) => glob.startsWith("!"));
	if (negated !== undefined) {
		throw new Error(
			`vitest.config.ts project include contains a negation glob ('${negated}'); ` +
				`test-collection-scope.test.ts does not implement negation and refuses ` +
				`to certify a config it can misread — express exclusions explicitly.`,
		);
	}
	if (globs.length === 0) {
		throw new Error(
			`vitest.config.ts exposes no project include globs ` +
				`(test.projects[].test.include); test-collection-scope.test.ts ` +
				`refuses to certify a zero-glob config.`,
		);
	}
	return globs;
}

/** Loads every PROJECT include glob from the real config (see header). */
async function loadIncludeGlobs(): Promise<string[]> {
	const config = (await import("../../../vitest.config")).default as unknown as ConfigLike;
	return collectProjectGlobs(config);
}

/** Recursively collects convention-matching files (posix, APP_ROOT-relative). */
function walkTestFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const full = join(dir, entry.name);
		// entry.isDirectory() is false for symlinks/reparse points, so the
		// walk never follows them by design (fail-safe direction: a link
		// cycle can never loop the walk).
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

/**
 * picomatch-subset match: brace expansion + `**` matching zero+ segments,
 * with dot:false semantics — a wildcard segment (`*`/`?`/`**`) never
 * matches a dot-leading path segment; a glob naming a dot-leading segment
 * explicitly still matches it.
 */
function globMatches(glob: string, posixPath: string): boolean {
	return expandBraces(glob).some((pattern) => {
		const patternSegs = pattern.split("/");
		const pathSegs = posixPath.split("/");
		const dotLeading = pathSegs.map((seg) => seg.startsWith("."));
		const isWildcardSeg = (seg: string): boolean =>
			seg === "**" || seg.includes("*") || seg.includes("?");
		const matchFrom = (i: number, j: number): boolean => {
			if (i === patternSegs.length) return j === pathSegs.length;
			if (patternSegs[i] === "**") {
				// `**` absorbs pathSegs[j..k-1]; with dot:false, none of the
				// absorbed segments may be dot-leading (all larger k absorb
				// the same dot segment, so the loop can stop at the first).
				for (let k = j; k <= pathSegs.length; k++) {
					if (k > j && dotLeading[k - 1]) break;
					if (matchFrom(i + 1, k)) return true;
				}
				return false;
			}
			if (j === pathSegs.length) return false;
			if (isWildcardSeg(patternSegs[i]) && dotLeading[j]) return false;
			return segmentRegExp(patternSegs[i]).test(pathSegs[j]) && matchFrom(i + 1, j + 1);
		};
		return matchFrom(0, 0);
	});
}

describe("test collection scope", () => {
	it("imports the real vitest config and loads its PROJECT include globs", async () => {
		const globs = await loadIncludeGlobs();
		expect(globs.length).toBeGreaterThan(0);
		// Both the main and the renderer projects' globs are in the loaded
		// set (the inert top-level include contributes nothing).
		expect(globs.some((g) => g.startsWith("src/main/"))).toBe(true);
		expect(globs.some((g) => g.startsWith("src/renderer/"))).toBe(true);
	});

	it("fails loudly on a config it cannot certify (no project globs, or negation)", () => {
		// The loader must hard-error rather than let the census below
		// certify a vacuous or misread claim (PR-59 review: PRR-002/010).
		expect(() => collectProjectGlobs({ test: { projects: [] } })).toThrow(
			/no project include globs/,
		);
		expect(() => collectProjectGlobs({ test: { projects: [{ test: { include: [] } }] } })).toThrow(
			/no project include globs/,
		);
		expect(() =>
			collectProjectGlobs({ test: { projects: [{ test: { include: ["!src/main/**"] } }] } }),
		).toThrow(/negation glob/);
	});

	it("claims every on-disk test file (no orphan the includes silently miss)", async () => {
		const globs = await loadIncludeGlobs();
		const onDisk = walkTestFiles(SRC_DIR).sort();
		// Sanity: the walk is not vacuous — it sees known MAIN and RENDERER
		// test files, so a regression in either project surfaces as orphans
		// instead of an empty walk passing silently.
		expect(onDisk).toContain("src/main/__tests__/test-collection-scope.test.ts");
		expect(onDisk).toContain("src/renderer/__tests__/c1-backend-info.test.tsx");
		const orphans = onDisk.filter(
			(pathName) =>
				!EXPLICIT_EXCLUSIONS.includes(pathName) &&
				!globs.some((glob) => globMatches(glob, pathName)),
		);
		const message =
			`on-disk test files claimed by no vitest project include glob (and absent from ` +
			`EXPLICIT_EXCLUSIONS): [${orphans.join(", ")}]. Add the file to a project ` +
			`include in vitest.config.ts, or document it in EXPLICIT_EXCLUSIONS with ` +
			`a reason.`;
		expect(orphans, message).toEqual([]);
	});

	it("matcher honors brace expansion, zero-segment globstar, and dot:false on the config's own globs", async () => {
		const globs = await loadIncludeGlobs();
		// The glob literals are picked FROM the loaded set (what vitest
		// collects), never retyped here.
		const mainGlob = globs.find((g) => g.startsWith("src/main/"));
		const rendererGlob = globs.find((g) => g.startsWith("src/renderer/"));
		expect(mainGlob).toBeDefined();
		expect(rendererGlob).toBeDefined();
		// `**/` matches ZERO segments: a root-level main test file is claimed...
		expect(globMatches(mainGlob as string, "src/main/handleTranscribe.contract.test.ts")).toBe(
			true,
		);
		// ...and one nested level, including a committed .js test file.
		expect(globMatches(mainGlob as string, "src/main/__tests__/verify-gates.test.js")).toBe(true);
		// Brace expansion excludes extensions not listed.
		expect(globMatches(mainGlob as string, "src/main/__tests__/verify-gates.test.mjs")).toBe(
			false,
		);
		expect(
			globMatches(rendererGlob as string, "src/renderer/__tests__/c16-audio-pipeline.test.ts"),
		).toBe(true);
		expect(
			globMatches(rendererGlob as string, "src/renderer/__tests__/c5-a11y-baseline.test.tsx"),
		).toBe(true);
		// A future spec-convention file is NOT claimed by a test-only glob —
		// it surfaces as an orphan above instead of silently never collecting.
		expect(globMatches(mainGlob as string, "src/main/__tests__/future.spec.ts")).toBe(false);
		// dot:false (picomatch semantics): a wildcard segment (`*`/`**`)
		// never matches a dot-leading path segment...
		expect(globMatches("src/main/**/*.test.ts", "src/main/.hidden/foo.test.ts")).toBe(false);
		expect(globMatches("src/main/*/*.test.ts", "src/main/.hidden/foo.test.ts")).toBe(false);
		// ...while a glob naming the dot-leading segment explicitly matches.
		expect(globMatches("src/main/.hidden/**/*.test.ts", "src/main/.hidden/foo.test.ts")).toBe(
			true,
		);
	});
});
