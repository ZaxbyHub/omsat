/**
 * Committed census guard (issue #43, AC2 / F-143 regression family).
 *
 * Keeps the main-process test tree at zero lines of the classes the frozen
 * C2 check counts, forever:
 *   (a) a marker-word line that also names an audited symbol or says the
 *       i-word;
 *   (b) a function-form local binding for one of the four audited function
 *       symbols;
 *   (c) a constant-form local binding for one of the four audited constant
 *       names (inside the eight audit-named files only).
 *
 * Rules (a)/(b) are the SAME rules as the frozen check, scanned over a
 * WIDER file set: the walk below covers src/main (root-level test files
 * included), not __tests__ alone, so a root-level file can never host the
 * class either. The regexes and name sets are verbatim the frozen check's;
 * only the scanned file set differs (guard-wider, never narrower).
 *
 * GUARD-ONLY extensions, deliberately wider than the frozen check:
 *   (d) local bindings of the request-path cap constants anywhere under
 *       src/main (root-level included) — review round 1 of this PR found
 *       a collected root-level file re-declaring the in-flight cap with a
 *       copy-marker comment, invisible to every __tests__-scoped census;
 *   (e) the evasion forms and names the frozen regexes do not reach —
 *       export/var declaration forms, the REAL production constant
 *       spellings (FIRST_RUN_STARTUP_TIMEOUT_MS /
 *       SUBSEQUENT_STARTUP_TIMEOUT_MS, of which the audit files' re-typed
 *       short names were drifts), and .spec.-convention files — over the
 *       same src/main walk, using the collection meta-test's test-or-spec
 *       name predicate.
 *
 * This file scans its own text too; its own wording is deliberately
 * constructed so no single line carries BOTH a rule-(a) marker word AND a
 * rule-(a) trigger word (each word set lives on its own declaration line
 * below).
 */

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const TESTS_DIR = join(APP_ROOT, "src", "main", "__tests__");
const MAIN_DIR = join(APP_ROOT, "src", "main");

// Rule (a) word sets — kept on separate lines (see header note).
const RULE_A_MARKER_WORDS = /mirror|replicat/i;
const RULE_A_TRIGGER_WORDS =
	/isFirstRun|handleGetBackendStatus|verifyWorkerScriptIntegrity|getPythonScriptPath|FIRST_RUN_TIMEOUT_MS|RECOVERY_TIMEOUT_MS|MAX_RESTART_ATTEMPTS|validStatuses|implementation/i;

// Rule (b): local bindings of the four audited function symbols, either
// declaration form (function statement or function-valued const/let).
const RULE_B_FUNCTION_NAMES =
	"isFirstRun|handleGetBackendStatus|verifyWorkerScriptIntegrity|getPythonScriptPath";
const RULE_B_FUNC_DECL = new RegExp(
	`^[ \\t]*(async[ \\t]+)?function[ \\t]+(${RULE_B_FUNCTION_NAMES})\\b`,
);
const RULE_B_FUNC_EXPR = new RegExp(
	`^[ \\t]*(const|let)[ \\t]+(${RULE_B_FUNCTION_NAMES})[ \\t]*=[ \\t]*(async[ \\t]*)?(\\(|function)`,
);

// Rule (c): applies inside exactly these eight audit-named files. A
// missing file FAILS the census (below) — a rename or deletion must never
// silently shrink the audited set.
const RULE_C_AUDIT_FILES = [
	"backend-status.adversarial.test.ts",
	"task-2.1-backend-status.test.ts",
	"task-3.1-startup-state-validation.test.ts",
	"task-3.1-startup-state-validation.adversarial.test.ts",
	"worker-integrity-hash.adversarial.test.ts",
	"task-3.2-timeout-failure-transitions.test.ts",
	"startup-timeout.adversarial.test.ts",
	"worker-startup-adversarial.test.ts",
] as const;
const RULE_C_CONST_NAMES = "FIRST_RUN_TIMEOUT_MS|RECOVERY_TIMEOUT_MS|MAX_RESTART_ATTEMPTS|validStatuses";
const RULE_C_CONST_DECL = new RegExp(`^[ \\t]*(const|let)[ \\t]+(${RULE_C_CONST_NAMES})\\b`);

// Rule (d) — GUARD-ONLY extension, wider than the frozen check: zero local
// bindings of the request-path cap constants anywhere under src/main
// (root-level test files included). Word sets live on their own lines so
// this file never counts itself.
const RULE_D_MAIN_DIR = MAIN_DIR;
const RULE_D_CAP_NAMES = "MAX_IN_FLIGHT|MAX_AUDIO_BUFFER_SIZE";
const RULE_D_CAP_DECL = new RegExp(`^[ \\t]*(const|let)[ \\t]+(${RULE_D_CAP_NAMES})\\b`);

// Rule (e) — GUARD-ONLY extension: the frozen regexes bind the
// un-prefixed `const`/`let` (and un-prefixed function-declaration) forms;
// prefixing the declaration with `export`, or spelling it with `var`,
// evades every one of them. Rule (e) closes those forms over ALL
// test-or-spec files under src/main (root-level included) and extends the
// constant name set with the REAL production spellings of the startup
// budgets. Word sets live on their own lines so this file never counts
// itself.
const RULE_E_FUNCTION_NAMES = RULE_B_FUNCTION_NAMES;
const RULE_E_CONST_NAMES = `${RULE_C_CONST_NAMES}|${RULE_D_CAP_NAMES}|FIRST_RUN_STARTUP_TIMEOUT_MS|SUBSEQUENT_STARTUP_TIMEOUT_MS`;
const RULE_E_FUNC_DECL = new RegExp(
	`^[ \\t]*export[ \\t]+(async[ \\t]+)?function[ \\t]+(${RULE_E_FUNCTION_NAMES})\\b`,
);
const RULE_E_CONST_DECL = new RegExp(
	`^[ \\t]*(export[ \\t]+)?(const|let|var)[ \\t]+(${RULE_E_CONST_NAMES})\\b`,
);

/** The collection meta-test's name predicate: `*.test.*` OR `*.spec.*`, any extension. */
const TEST_OR_SPEC_NAME_RE = /(?:^|[.])(?:test|spec)[.][^.]+$/;

/** Recursively lists test-or-spec convention files under `dir` (guard-only
 *  widening: the frozen check's drivers scan .test.ts/.js; this census scans
 *  the same test-or-spec convention the collection meta-test walks, so a
 *  .spec.-convention file cannot hide re-declarations from any rule). */
function listTestOrSpecFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const full = join(dir, entry.name);
		// entry.isDirectory() is false for symlinks/reparse points: the walk
		// never follows them (fail-safe — a link cycle can never loop it).
		if (entry.isDirectory()) {
			listTestOrSpecFiles(full, out);
		} else if (TEST_OR_SPEC_NAME_RE.test(entry.name)) {
			out.push(full);
		}
	}
	return out;
}

function readLines(file: string): string[] {
	return readFileSync(file, "utf8").split(/\r?\n/);
}

function displayPath(file: string): string {
	return relative(APP_ROOT, file).replace(/\\/g, "/");
}

describe("no local re-statement census (frozen C2 rules, total must stay 0)", () => {
	it("rule (a): zero marker-word lines that also name an audited symbol (scanned over src/main, root-level included)", () => {
		const offenders: string[] = [];
		for (const file of listTestOrSpecFiles(MAIN_DIR)) {
			readLines(file).forEach((line, index) => {
				if (RULE_A_MARKER_WORDS.test(line) && RULE_A_TRIGGER_WORDS.test(line)) {
					offenders.push(`${displayPath(file)}:${index + 1}: ${line.trim()}`);
				}
			});
		}
		expect(offenders, `rule (a) hits:\n${offenders.join("\n")}`).toEqual([]);
	});

	it("rule (b): zero function-form local bindings for the four audited function symbols (scanned over src/main, root-level included)", () => {
		const offenders: string[] = [];
		for (const file of listTestOrSpecFiles(MAIN_DIR)) {
			readLines(file).forEach((line, index) => {
				if (RULE_B_FUNC_DECL.test(line) || RULE_B_FUNC_EXPR.test(line)) {
					offenders.push(`${displayPath(file)}:${index + 1}: ${line.trim()}`);
				}
			});
		}
		expect(offenders, `rule (b) hits:\n${offenders.join("\n")}`).toEqual([]);
	});

	it("rule (c): zero constant-form local bindings for the audited constant names in the eight audit files (all eight must exist)", () => {
		const offenders: string[] = [];
		for (const name of RULE_C_AUDIT_FILES) {
			const file = join(TESTS_DIR, name);
			let lines: string[];
			try {
				lines = readLines(file);
			} catch {
				// A renamed/deleted audit file must FAIL the census, not
				// silently shrink the audited set to the survivors.
				offenders.push(`audit file missing: ${name}`);
				continue;
			}
			lines.forEach((line, index) => {
				if (RULE_C_CONST_DECL.test(line)) {
					offenders.push(`${displayPath(file)}:${index + 1}: ${line.trim()}`);
				}
			});
		}
		expect(offenders, `rule (c) hits:\n${offenders.join("\n")}`).toEqual([]);
	});

	it("rule (d) guard-only: zero local cap-constant bindings anywhere under src/main, root-level files included", () => {
		const offenders: string[] = [];
		for (const file of listTestOrSpecFiles(RULE_D_MAIN_DIR)) {
			readLines(file).forEach((line, index) => {
				if (RULE_D_CAP_DECL.test(line)) {
					offenders.push(`${displayPath(file)}:${index + 1}: ${line.trim()}`);
				}
			});
		}
		expect(offenders, `rule (d) hits:\n${offenders.join("\n")}`).toEqual([]);
	});

	it("rule (e) guard-only: zero export/var-form re-bindings and real-production-name re-typings anywhere under src/main, .spec. files included", () => {
		const offenders: string[] = [];
		for (const file of listTestOrSpecFiles(MAIN_DIR)) {
			readLines(file).forEach((line, index) => {
				if (RULE_E_FUNC_DECL.test(line) || RULE_E_CONST_DECL.test(line)) {
					offenders.push(`${displayPath(file)}:${index + 1}: ${line.trim()}`);
				}
			});
		}
		expect(offenders, `rule (e) hits:\n${offenders.join("\n")}`).toEqual([]);
	});
});
