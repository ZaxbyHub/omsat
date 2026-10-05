/**
 * Task 3.1: Adversarial — backend-dependent model selection for the
 * first-run freshness check (rewritten source-anchored for issue #43).
 *
 * The adversarial surface that matters in the real source is the
 * freshness check's model-directory selection: it must resolve the SAME
 * normalized backend the spawned worker loads, pick the matching model
 * dir/files per backend, and branch dev-vs-packaged model roots. These
 * pins read index.ts at runtime; the old local restatement of the
 * classifier (with its fake fs fixtures) is deleted.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/
const INDEX_SOURCE = readFileSync(join(APP_ROOT, "src/main/index.ts"), "utf8");

describe("Task 3.1: Adversarial - First-Run Freshness Model Selection", () => {
	describe("ATTACK VECTOR 4: Contradictory Model-File Conditions", () => {
		it("sherpa backend resolves the medasr-onnx model dir (the files the worker loads)", () => {
			expect(INDEX_SOURCE).toContain(
				'activeBackend === "sherpa" ? "medasr-onnx" : "medasr-openvino"',
			);
		});

		it("sherpa freshness checks model.int8.onnx and tokens.txt", () => {
			expect(INDEX_SOURCE).toContain('["model.int8.onnx", "tokens.txt"]');
		});

		it("openvino freshness checks openvino_model.xml and openvino_model.bin", () => {
			expect(INDEX_SOURCE).toContain('["openvino_model.xml", "openvino_model.bin"]');
		});

		it("the freshness check reads the SAME normalized backend resolver the spawn env uses", () => {
			// Mixed-case INFERENCE_BACKEND values previously branched the
			// freshness check to the wrong file set while the worker loaded
			// the other backend (issue #39 F-086).
			expect(INDEX_SOURCE).toContain("const activeBackend = resolveBackend(process.env.INFERENCE_BACKEND);");
		});
	});

	describe("ATTACK VECTOR 2: dev-vs-packaged model roots", () => {
		it("the model-dir branch keys on the dev flag", () => {
			expect(INDEX_SOURCE).toContain("const modelDir = is.dev");
		});

		it("an absent model dir skips freshness safely (the guard's other branch)", () => {
			// PR-59 review PRR-016: the freshness guard's existsSync branch
			// (model dir missing — fresh install before first model fetch)
			// had no pin; deleting it silently changed the fall-through
			// classification for the no-models case.
			expect(INDEX_SOURCE).toContain("if (existsSync(modelDir)) {");
		});

		it("dev mode reads models from the working directory tree", () => {
			expect(INDEX_SOURCE).toContain('join(process.cwd(), "data", "models", modelDirName)');
		});

		it("packaged mode reads models from the bundled resources tree", () => {
			expect(INDEX_SOURCE).toContain(
				'join(process.resourcesPath, "data", "models", modelDirName)',
			);
		});
	});
});
