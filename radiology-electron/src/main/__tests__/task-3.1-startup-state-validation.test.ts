/**
 * Task 3.1: Startup State Validation for First-Run Classification
 * (rewritten source-anchored for issue #43).
 *
 * The first-run classifier is deliberately module-local in
 * src/main/index.ts, so this suite pins its contract against the real
 * source text (single-line probes, ipc-registry.test.ts style): the flag
 * path, the three first-run branches, the non-fatal freshness fallthrough,
 * and the per-spawn re-evaluation call site. The old local restatement of
 * the classifier is deleted.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

describe("Task 3.1: Startup State Validation for First-Run Classification", () => {
	describe("Check 1: Flag File Existence", () => {
		it("the flag lives at userData/warmup-complete", () => {
			expect(INDEX_SOURCE).toContain('join(app.getPath("userData"), "warmup-complete")');
		});

		it("a missing flag classifies as first-run", () => {
			expect(INDEX_SOURCE).toContain("if (!existsSync(flagFile)) {");
		});
	});

	describe("Check 2: Flag Content Validation", () => {
		it("flag content is read and trimmed before the emptiness test", () => {
			expect(INDEX_SOURCE).toContain('readFileSync(flagFile, "utf-8").trim()');
			expect(INDEX_SOURCE).toContain("if (!content || content.length === 0) {");
		});

		it("an empty-after-trim flag classifies as first-run (partial-write protection)", () => {
			expect(INDEX_SOURCE).toContain("Warmup flag exists but is empty");
		});

		it("a flag read that throws classifies as first-run (fail-safe)", () => {
			expect(INDEX_SOURCE).toContain("Failed to read warmup flag");
		});
	});

	describe("Check 3: Flag Freshness (vs Model Files)", () => {
		it("freshness compares the newest model mtimeMs against the flag's", () => {
			expect(INDEX_SOURCE).toContain("flagStat.mtimeMs");
			expect(INDEX_SOURCE).toContain("modelStat.mtimeMs");
			expect(INDEX_SOURCE).toContain("if (newestModelMtime > flagMtime) {");
		});

		it("a model newer than the flag classifies as first-run (stale warmup)", () => {
			expect(INDEX_SOURCE).toContain("Model files newer than warmup flag");
		});

		it("a freshness-validation failure is NON-fatal: warn and fall through to subsequent-run", () => {
			expect(INDEX_SOURCE).toContain("Could not validate warmup flag freshness");
			// The catch arm around that warn must fall through to the final
			// subsequent-run return — no first-run return inside it.
			// WINDOW_CHARS is a fragility-budgeted slice, not a semantic
			// boundary: it must span from the warn line to the arm's
			// `return false;` (the catch body is ~10 lines, so 400 chars
			// covers it with margin) while staying small enough that a
			// `return true;` belonging to THIS catch arm cannot hide beyond
			// the window. If index.ts formatting drifts so the arm's return
			// falls outside the window, the toContain below fails loudly —
			// widen the constant only after checking the new arm shape.
			const WINDOW_CHARS = 400;
			const warnAt = INDEX_SOURCE.indexOf("Could not validate warmup flag freshness");
			const tail = INDEX_SOURCE.slice(warnAt, warnAt + WINDOW_CHARS);
			expect(tail).toContain("return false;");
			expect(tail).not.toContain("return true;");
		});
	});

	describe("Per-spawn evaluation (no module-level freeze)", () => {
		it("the timeout budget re-classifies first-run at every spawn, never at module load", () => {
			expect(INDEX_SOURCE).toContain("const isFirstRunStartup = isFirstRun();");
			// The call-site comment documents the deliberate absence of a
			// module-level freeze of this classification.
			expect(INDEX_SOURCE).toContain("fresh isFirstRun() call");
			expect(INDEX_SOURCE).toContain("never at module load, where the flag state can");
		});
	});
});
