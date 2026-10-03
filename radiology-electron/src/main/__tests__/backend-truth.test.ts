/**
 * Backend truth contract (issue #39, trace wsk-pr2, AC2b): the UI/main
 * process must report the ACTIVE inference backend as reported by the worker
 * — never a raw local process.env comparison that diverges from what the
 * worker actually loaded (F-086/F-088).
 *
 * Authored acceptance checks — STATIC-SOURCE pins on index.ts (they run and
 * fail against the pre-fix tree for the reasons the audit names; nothing is
 * imported from index.ts, which needs Electron) plus a behavioral test of
 * the new shared helper.
 *
 * Contract being authored (absent at base):
 * - src/shared/backend.ts exports
 *     resolveBackend(raw: string | undefined): "sherpa" | "openvino"
 *   mirroring the worker's own normalization (inference_worker.py:42 does
 *   os.getenv("INFERENCE_BACKEND", "sherpa").lower()).
 * - index.ts never reads process.env.INFERENCE_BACKEND WITHOUT wrapping it
 *   in resolveBackend(...) (raw comparison is the defect; the spawn env
 *   pass-through may wrap the read the same way).
 * - The worker "ready" event carries a backend field; the ready handler
 *   reads payload.backend and stores it in a module-level workerBackend
 *   truth variable (worker-truth, not env-truth).
 * - handleGetBackendInfo derives device/model from workerBackend (no
 *   process.env.INFERENCE_BACKEND in its body).
 * - The backend-changed event routes through sendBackendStatus (the durable
 *   cached-status path feeding lastBackendStatus/getBackendInfo) instead of
 *   a direct, uncached renderer send.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url)); // radiology-electron/

function readSource(rel: string): string {
	return readFileSync(join(APP_ROOT, rel), "utf8");
}

function extractFunctionBody(src: string, name: string): string | null {
	const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src);
	if (m === null) return null;
	const rest = src.slice(m.index);
	const end = rest.indexOf("\n}");
	return end === -1 ? rest : rest.slice(0, end + 2);
}

function extractOnEventBranch(src: string, kind: string): string | null {
	const marker = `payload.kind === "${kind}"`;
	const start = src.indexOf(marker);
	if (start === -1) return null;
	const rest = src.slice(start);
	const end = rest.indexOf("} else if");
	return end === -1 ? rest.slice(0, 4000) : rest.slice(0, end);
}

describe("backend resolution goes through the shared helper (F-086)", () => {
	const index = readSource("src/main/index.ts");

	it("every process.env.INFERENCE_BACKEND read is wrapped in resolveBackend", () => {
		// DISCRIMINATING: at base all three reads (isFirstRun, spawn env,
		// handleGetBackendInfo) are raw — count(raw) 3 vs count(wrapped) 0.
		const raw = index.match(/process\.env\.INFERENCE_BACKEND/g) ?? [];
		const wrapped =
			index.match(/resolveBackend\(\s*process\.env\.INFERENCE_BACKEND/g) ?? [];
		expect(
			wrapped.length,
			`index.ts reads process.env.INFERENCE_BACKEND raw ${raw.length}x but wraps only ${wrapped.length}x in resolveBackend — env-derived backend truth is the F-086 defect`,
		).toBe(raw.length);
	});

	it("index.ts imports resolveBackend from the shared backend module", () => {
		// DISCRIMINATING: no shared backend module is imported at base.
		const m = /import\s*\{[^}]*\bresolveBackend\b[^}]*\}\s*from\s*["'][^"']*shared\/backend["']/.exec(
			index,
		);
		expect(
			m,
			"index.ts must import resolveBackend from src/shared/backend.ts",
		).not.toBeNull();
	});
});

describe("worker-reported backend truth (F-086/F-088)", () => {
	const index = readSource("src/main/index.ts");

	it("the ready handler captures payload.backend into the workerBackend truth variable", () => {
		// DISCRIMINATING: at base the ready branch neither sees a backend
		// field nor records any backend truth (the ready event carries no
		// backend field at all).
		const branch = extractOnEventBranch(index, "ready");
		expect(branch, "ready event branch not found in index.ts").not.toBeNull();
		expect(
			branch!.includes("payload.backend"),
			"ready handler must read the worker-reported payload.backend",
		).toBe(true);
		expect(
			/workerBackend\s*=/.test(branch!),
			"ready handler must store the reported backend in the workerBackend truth variable",
		).toBe(true);
	});

	it("handleGetBackendInfo derives from workerBackend, not local env", () => {
		// DISCRIMINATING: at base the body reads process.env.INFERENCE_BACKEND
		// and branches on it directly.
		const body = extractFunctionBody(index, "handleGetBackendInfo");
		expect(body, "handleGetBackendInfo not found in index.ts").not.toBeNull();
		expect(
			body!.includes("process.env.INFERENCE_BACKEND"),
			"handleGetBackendInfo must not derive the backend from local env",
		).toBe(false);
		expect(
			body!.includes("workerBackend"),
			"handleGetBackendInfo must derive device/model from the worker-reported workerBackend",
		).toBe(true);
	});

	it("backend-changed routes through the durable cached status path", () => {
		// DISCRIMINATING: at base the branch sends a transient, deliberately
		// uncached renderer message via mainWindow?.webContents.send.
		const branch = extractOnEventBranch(index, "backend-changed");
		expect(branch, "backend-changed branch not found in index.ts").not.toBeNull();
		expect(
			branch!.includes("mainWindow?.webContents.send"),
			"backend-changed must not bypass the cached-status path with a direct renderer send",
		).toBe(false);
		expect(
			branch!.includes("sendBackendStatus"),
			"backend-changed must route through sendBackendStatus so the flip is cached into lastBackendStatus",
		).toBe(true);
	});
});

describe("resolveBackend behavioral contract (NEW-SURFACE: src/shared/backend.ts)", () => {
	it("normalizes case exactly like the worker's INFERENCE_BACKEND capture", async () => {
		const mod = await import("../../shared/backend");
		const resolve = mod.resolveBackend as (
			raw: string | undefined,
		) => "sherpa" | "openvino";
		// The F-086 repro shape: main spawned the worker with "SHERPA" — the
		// worker lowercases and loads sherpa, so resolution must agree.
		expect(resolve("SHERPA")).toBe("sherpa");
		expect(resolve("Sherpa")).toBe("sherpa");
		expect(resolve("sherpa")).toBe("sherpa");
		expect(resolve("OpenVINO")).toBe("openvino");
		expect(resolve("OPENVINO")).toBe("openvino");
		expect(resolve("openvino")).toBe("openvino");
		// Unset mirrors the worker's os.getenv default.
		expect(resolve(undefined)).toBe("sherpa");
		// Totality: any garbage still resolves to a real backend name (the
		// worker's runtime dispatch treats non-"sherpa" as the openvino path,
		// so the result must never be a third value).
		for (const odd of ["", "gpu", "sherpa-onnx"]) {
			const got = resolve(odd);
			expect(got === "sherpa" || got === "openvino", `resolve(${JSON.stringify(odd)}) -> ${got}`).toBe(true);
		}
	});
});
