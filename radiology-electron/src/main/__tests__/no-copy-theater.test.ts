/**
 * Committed census guard (issue #43, AC2 / F-143 regression family).
 *
 * Keeps the main-process test tree at zero lines of the classes the frozen
 * C2 check counts, forever:
 *   (a) a marker-word line that also names an audited symbol or says the
 *       i-word (repo-wide over __tests__);
 *   (b) a function-form local binding for one of the four audited function
 *       symbols (repo-wide over __tests__);
 *   (c) a constant-form local binding for one of the four audited constant
 *       names (inside the eight audit-named files only).
 *
 * WIDER THAN THE FROZEN CHECK (deliberately): rules (a)-(c) mirror the
 * check; rule (d) below is a guard-only extension. Review round 1 (PR for
 * issue #43) found a collected root-level file (src/main/handleTranscribe
 * .test.ts) re-declaring the in-flight cap with a copy-marker comment,
 * invisible to every __tests__-scoped census. Rule (d) scans ALL main
 * test files (root-level included) for local bindings of the request-path
 * cap constants, so a root-level file can never escape the class again.
 *
 * The rules here are the check's rules, verbatim, so guard and check can
 * never disagree. This file scans its own text too; its own wording is
 * deliberately constructed so no single line carries BOTH a rule-(a)
 * marker word AND a rule-(a) trigger word (each word set lives on its own
 * declaration line below).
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

// Rule (c): applies inside exactly these eight audit-named files.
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

/** Recursively lists *.test.ts / *.test.js files under `dir`. */
function listTestFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			listTestFiles(full, out);
		} else if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.js")) {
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
	it("rule (a): zero marker-word lines that also name an audited symbol", () => {
		const offenders: string[] = [];
		for (const file of listTestFiles(TESTS_DIR)) {
			readLines(file).forEach((line, index) => {
				if (RULE_A_MARKER_WORDS.test(line) && RULE_A_TRIGGER_WORDS.test(line)) {
					offenders.push(`${displayPath(file)}:${index + 1}: ${line.trim()}`);
				}
			});
		}
		expect(offenders, `rule (a) hits:\n${offenders.join("\n")}`).toEqual([]);
	});

	it("rule (b): zero function-form local bindings for the four audited function symbols", () => {
		const offenders: string[] = [];
		for (const file of listTestFiles(TESTS_DIR)) {
			readLines(file).forEach((line, index) => {
				if (RULE_B_FUNC_DECL.test(line) || RULE_B_FUNC_EXPR.test(line)) {
					offenders.push(`${displayPath(file)}:${index + 1}: ${line.trim()}`);
				}
			});
		}
		expect(offenders, `rule (b) hits:\n${offenders.join("\n")}`).toEqual([]);
	});

	it("rule (c): zero constant-form local bindings for the audited constant names in the eight audit files", () => {
		const offenders: string[] = [];
		for (const name of RULE_C_AUDIT_FILES) {
			const file = join(TESTS_DIR, name);
			let lines: string[];
			try {
				lines = readLines(file);
			} catch {
				continue; // deleted or renamed: nothing left to declare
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
		for (const file of listTestFiles(RULE_D_MAIN_DIR)) {
			readLines(file).forEach((line, index) => {
				if (RULE_D_CAP_DECL.test(line)) {
					offenders.push(`${displayPath(file)}:${index + 1}: ${line.trim()}`);
				}
			});
		}
		expect(offenders, `rule (d) hits:\n${offenders.join("\n")}`).toEqual([]);
	});
});
