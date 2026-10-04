/*
 * Observability-truth guardrail (issue #41, Phase 4.2 recurrence sweep).
 *
 * Defect class: "observability sink truth gap — a diagnostics surface whose
 * label / bound / contract is not honored by the code feeding it." The
 * original defects: system-wide memory labeled RSS (F-050), an unfiltered
 * stderr forwarder into the durable log (F-052), an unbounded main.log
 * (F-051), a capture ring frozen by the console throttle (F-053), a tracer
 * record left open on failure paths (F-028), a dropped batch on append
 * failure (F-010), and an ungated console echo (F-011).
 *
 * This guardrail pins the CLASS invariants so a future sink or stream cannot
 * silently reintroduce a truth gap:
 *   G1: every RSS-labeled metrics line in index.ts sources
 *       process.memoryUsage (never os freemem/totalmem).
 *   G2: the worker stderr forwarder consults filterWorkerStderr before
 *       console.error (the one stream that historically bypassed admission).
 *   G3: the admission shape itself — envelope-shaped chunks are dropped and
 *       oversized chunks are clipped (behavioral).
 *   G4: the main.log append path stats and rotates inside the wiring
 *       (behavioral via the bounded-queue seam is covered by the log-engine
 *       suite; here the wiring literals are pinned).
 *   G5: a failed log-engine append retains its batch (behavioral — the
 *       F-010 contract that replaced silent loss).
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLogEngine, filterWorkerStderr } from "../worker-lifecycle";

const indexSrc = readFileSync(join(__dirname, "..", "index.ts"), "utf8");

describe("observability-truth guardrail (issue #41 class)", () => {
	it("G1: the RSS label interpolates the memoryUsage-derived variable, never an os-derived expression", () => {
		const fnStart = indexSrc.indexOf("function reportProcessMetrics");
		const body = indexSrc.slice(fnStart, fnStart + 2200);
		expect(body.includes("process.memoryUsage()")).toBe(true);
		// The RSS template must interpolate the rssMB variable (sourced from
		// memory.rss), so the base shape (a variable fed by
		// totalmem() - freemem()) cannot carry the label (review PRR-201).
		expect(body.includes("const rssMB = Math.round(memory.rss")).toBe(true);
		expect(/RSS: \$\{rssMB\}MB/.test(body)).toBe(true);
		for (const line of body.split("\n")) {
			if (line.includes("RSS:")) {
				expect(line.includes("totalmem()")).toBe(false);
				expect(line.includes("freemem()")).toBe(false);
			}
		}
	});

	it("G2: the worker stderr forwarder consults filterWorkerStderr and drops null before console.error", () => {
		// The WORKER forwarder is the LAST stderr hook in the file (earlier
		// ones are version-probe children whose output is admitted through the
		// same filter before it can reach a durable sink); anchor there, not
		// at the first occurrence.
		const hookIdx = indexSrc.lastIndexOf("child.stderr?.on(");
		expect(hookIdx).toBeGreaterThan(-1);
		const region = indexSrc.slice(hookIdx, hookIdx + 400);
		expect(region.includes("filterWorkerStderr")).toBe(true);
		expect(region.indexOf("filterWorkerStderr")).toBeLessThan(
			region.indexOf("console.error"),
		);
		// The null-drop is load-bearing at the wiring: without the guard, every
		// envelope-shaped chunk logs the literal "null" (review PRR-214).
		expect(region.includes("admitted !== null")).toBe(true);
		expect(region.indexOf("admitted !== null")).toBeLessThan(
			region.indexOf("console.error"),
		);
	});

	it("G3: admission shape — envelope dropped, oversized clipped, short identity", () => {
		expect(filterWorkerStderr('{"kind":"result","text":"PHI"}')).toBeNull();
		const big = filterWorkerStderr("x".repeat(5000));
		expect(big!.endsWith("[...clipped]")).toBe(true);
		expect(big!.length).toBe(2012);
		expect(filterWorkerStderr("INFO ok")).toBe("INFO ok");
	});

	it("G4: the main.log append path stats and rotates inside the wiring", () => {
		const wiringIdx = indexSrc.indexOf("createLogEngine({");
		const block = indexSrc.slice(wiringIdx, wiringIdx + 1200);
		const statIdx = block.indexOf("statSync");
		const renameIdx = block.indexOf("renameSync");
		const appendIdx = block.indexOf("appendFile");
		expect(statIdx).toBeGreaterThan(-1);
		expect(renameIdx).toBeGreaterThan(statIdx);
		expect(appendIdx).toBeGreaterThan(renameIdx);
		expect(indexSrc.includes("MAIN_LOG_MAX_BYTES = 10 * 1048576")).toBe(true);
		expect(indexSrc.includes('"main.log.old"')).toBe(true);
	});

	it("G5: a failed append retains its batch (F-010 contract)", async () => {
		const written: string[] = [];
		let failFirst = true;
		const engine = createLogEngine({
			append: async (line) => {
				if (failFirst) {
					failFirst = false;
					throw new Error("transient");
				}
				written.push(line);
			},
			scheduleTick: (fn) => setImmediate(fn),
			syncError: () => {},
			batchSize: 4,
		});
		engine.enqueue("kept\n");
		await new Promise((r) => setTimeout(r, 10));
		engine.enqueue("after\n");
		await new Promise((r) => setTimeout(r, 10));
		expect(written.join("")).toContain("kept\n");
		expect(engine.pendingCount()).toBe(0);
	});
});
