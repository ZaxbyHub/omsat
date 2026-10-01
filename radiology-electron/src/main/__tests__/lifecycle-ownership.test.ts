import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------------
// Permanent structural guardrail (issue #36, Phase 4.2): the worker lifecycle
// FSM must stay owned by worker-state.ts. This is the frozen C1 check
// institutionalized — it pins, against the LIVE source:
//   (a) lifecycle-holder assignments live ONLY in worker-state.ts;
//   (b) finalizeWorker is wired from the close handler, the error handler,
//       and killWorkerTree regions of index.ts (proximity pins, comments
//       excluded — bare occurrence counts are comment-blind);
//   (c) the IPC transcribe handler validates through the narrowed
//       workerState.validateAudioInput (Uint8Array-only gate).
// ---------------------------------------------------------------------------

const MAIN_DIR = join(__dirname, "..");
const indexSrc = readFileSync(join(MAIN_DIR, "index.ts"), "utf8");
const stateSrc = readFileSync(join(MAIN_DIR, "worker-state.ts"), "utf8");

/** Strip // line comments and /* block comments so prose can never trip a
 * code-shape pin (the comment-blind-grep trap). */
function stripComments(src: string): string {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
		.replace(/(^|[^:])\/\/[^\n]*/g, (_m, p1: string) => `${p1}  `);
}

const indexCode = stripComments(indexSrc);
const stateCode = stripComments(stateSrc);

/** Lines of the comment-stripped source, for proximity windows. */
const indexLines = indexCode.split("\n");

function findLine(pattern: RegExp): number {
	const found = indexLines.findIndex((line) => pattern.test(line));
	return found;
}

/** First line at or after `fromLine` matching `pattern` (unique-anchor pins). */
function findAfter(pattern: RegExp, fromLine: number): number {
	for (let i = Math.max(0, fromLine); i < indexLines.length; i++) {
		if (pattern.test(indexLines[i])) return i;
	}
	return -1;
}

/** True when `pattern` appears within `window` lines after `fromLine`. */
function appearsNear(pattern: RegExp, fromLine: number, window = 60): boolean {
	if (fromLine < 0) return false;
	const slice = indexLines.slice(fromLine, fromLine + window).join("\n");
	return pattern.test(slice);
}

describe("worker lifecycle ownership guardrail (issue #36)", () => {
	it("worker-state.ts owns the FSM and exports the finalize owner", () => {
		expect(stateSrc.length).toBeGreaterThan(0);
		// Assert on COMMENT-STRIPPED source so a prose mention cannot satisfy
		// the export pin: the standalone `export function finalizeWorker(`
		// declaration must exist as code.
		expect(/export function finalizeWorker\s*\(/.test(stateCode)).toBe(true);
		expect(/createWorkerState/.test(stateCode)).toBe(true);
	});

	it("close and error handlers are registered in the spawn routine's synchronous post-spawn block", () => {
		// Fast-exit-close invariant (issue #36 clause 4): no `await` between
		// the spawn() call and BOTH handler registrations.
		// Unique anchor: the WORKER spawn passes the -u flag; the python
		// --version probe (and findSystemPython) spawn earlier in the file and
		// a bare `const child = spawn(` pin would anchor the wrong block.
		const spawnLine = findLine(/const child = spawn\(pythonExe, \["-u"/);
		expect(spawnLine).toBeGreaterThanOrEqual(0);
		const errLine = findAfter(/child\.on\(\s*["']error["']/, spawnLine);
		const closeLine = findAfter(/child\.on\(\s*["']close["']/, spawnLine);
		expect(errLine).toBeGreaterThan(spawnLine);
		expect(closeLine).toBeGreaterThan(errLine);
		const window = indexLines.slice(spawnLine, closeLine + 1).join("\n");
		expect(/\bawait\b/.test(window)).toBe(false);
	});

	it("lifecycle-holder assignments exist only inside worker-state.ts", () => {
		// Assignment shape (`x =` with a non-`=` successor); comparisons
		// (==, ===, !=) never match. Prose in index.ts comments is stripped.
		// worker-state.ts owns the lifecycle holders through the session
		// object — index.ts must hold neither assignment at all.
		const pythonWorkerAssign = /[^\w.]pythonWorker\s*=[^=]/;
		const startupTimerAssign = /[^\w.]workerStartupTimeout\s*=[^=]/;
		expect(pythonWorkerAssign.test(indexCode)).toBe(false);
		expect(startupTimerAssign.test(indexCode)).toBe(false);
	});

	it("the close handler finalizes its session (proximity pin)", () => {
		// Anchored on the WORKER close handler's unique log line — the probe
		// and findSystemPython also register close handlers on their own
		// short-lived children, and a bare on("close") pin would match those.
		const closeLine = findLine(/Python worker exited with code/);
		expect(closeLine).toBeGreaterThanOrEqual(0);
		expect(appearsNear(/finalizeWorker\s*\(/, Math.max(0, closeLine - 5), 20)).toBe(true);
	});

	it("the error handler finalizes its session (proximity pin)", () => {
		const errorLine = findLine(/Python worker error:/);
		expect(errorLine).toBeGreaterThanOrEqual(0);
		expect(appearsNear(/finalizeWorker\s*\(/, Math.max(0, errorLine - 5), 20)).toBe(true);
	});

	it("killWorkerTree re-derives the verdict from liveness on escalation failure", () => {
		// Base-parity pin (issue #52 review PRR-002): if the escalation throws,
		// the catch must re-derive the verdict from isProcessAlive so the
		// Windows taskkill fallback cannot be silently skipped.
		const killLine = findLine(/function\s+killWorkerTree/);
		expect(killLine).toBeGreaterThanOrEqual(0);
		const region = indexLines.slice(killLine, killLine + 90).join("\n");
		expect(/catch \(e\)[\s\S]*?isProcessAlive\(pid\)[\s\S]*?\? "survived" : "terminated"/.test(region)).toBe(true);
	});

	it("killWorkerTree finalizes before escalation (proximity pin)", () => {
		const killLine = findLine(/function\s+killWorkerTree/);
		expect(killLine).toBeGreaterThanOrEqual(0);
		expect(appearsNear(/finalizeWorker\s*\(/, killLine, 40)).toBe(true);
	});

	it("the IPC transcribe gate is the narrowed Uint8Array-only validator", () => {
		const ipcLine = findLine(/["']omsat:transcribeAudio["']/);
		expect(ipcLine).toBeGreaterThanOrEqual(0);
		expect(appearsNear(/validateAudioInput\s*\(/, ipcLine, 15)).toBe(true);
		// INVALID_AUDIO is the issue-prescribed rejection token at that gate.
		expect(appearsNear(/INVALID_AUDIO/, ipcLine, 15)).toBe(true);
	});

	it("index.ts funnels spawn entries through the worker-state latch", () => {
		expect(/ensureSpawning\s*\(/.test(indexCode)).toBe(true);
		// The old bare check-then-act entry guard must not return.
		expect(/if\s*\(\s*pythonWorker\s*\)\s*return/.test(indexCode)).toBe(false);
	});

	it("the ready race consumes the session's armed budget", () => {
		// WORKER_STARTUP_TIMEOUT semantics live in the transcribe path.
		expect(/raceSessionReady|Promise\.race\(\s*\[/.test(indexCode)).toBe(true);
		expect(/WORKER_STARTUP_TIMEOUT/.test(indexCode)).toBe(true);
	});
});
