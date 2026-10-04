/*
 * Log/observability admission tests (issue #41, Workstream L-1):
 *   - F-052 stderr admission: envelope-shaped chunks never persist, over-bound
 *     chunks are clipped with an explicit marker, short chunks pass through.
 *   - F-051 main.log rotation: a main.log grown past 10 MB is renamed to
 *     main.log.old by the real append path and the next line lands fresh.
 *   - F-050 metrics truth: the RSS label is sourced from
 *     process.memoryUsage().rss; the system-wide figure carries SYS_USED only.
 *   - F-053 ring honesty + F-011 echo gating: source-shape pins (the wiring
 *     lives inline in startWorker/writeToLog, same pattern as
 *     main-hardening-guardrail) beside behavioral coverage of the ring.
 *
 * electron is mocked with a never-settling whenReady (startup-tmp-sweep
 * pattern) so importing the real index.ts runs no ready-time side effects;
 * userData points at a per-run temp dir that the rotation test seeds.
 */

import { describe, expect, it, vi, afterAll } from "vitest";
import { mkdirSync, writeFileSync, existsSync, rmSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";

const electronMock = vi.hoisted(() => ({
	// Plain env access only: vi.hoisted factories run before imports settle.
	userData: `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/omsat-log-admission-${process.pid}-${Date.now()}`,
	isPackaged: false,
}));

vi.mock("electron", () => ({
	app: {
		commandLine: { appendSwitch: () => {} },
		getPath: () => electronMock.userData,
		get isPackaged() {
			return electronMock.isPackaged;
		},
		on: () => {},
		requestSingleInstanceLock: () => true,
		whenReady: () => new Promise(() => {}),
		quit: () => {},
	},
	BrowserWindow: class {},
	ipcMain: { handle: () => {} },
	shell: {},
	systemPreferences: {},
}));

vi.mock("../../../resources/icon.png?asset", () => ({ default: "icon.png" }));

vi.mock("@electron-toolkit/utils", () => ({
	electronApp: { setAppUserModelId: () => {} },
	is: { dev: false },
	optimizer: {},
}));

// Deterministic os figures so the SYS_USED line is assertable end-to-end
// (review PRR-201: the freemem/totalmem figures were previously unmocked,
// making the system-wide half of the metrics line unverifiable).
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return {
		...actual,
		freemem: () => 7 * 1024 * 1024 * 1024,
		totalmem: () => 16 * 1024 * 1024 * 1024,
	};
});

import { filterWorkerStderr } from "../worker-lifecycle";
import { logEngine, reportProcessMetrics } from "../index";

const MARKER = "[...clipped]";

describe("F-052 stderr admission filter", () => {
	it("test_stderr_envelope_line_not_persisted: envelope-shaped chunks are dropped", () => {
		expect(filterWorkerStderr('{"kind":"result","text":"PHI transcript"}')).toBeNull();
		expect(filterWorkerStderr("{")).toBeNull();
	});

	it("test_stderr_long_line_clipped: over-bound chunks clip at 2000 + marker", () => {
		const big = "x".repeat(5000);
		const out = filterWorkerStderr(big);
		expect(out).not.toBeNull();
		expect(out!.length).toBe(2000 + MARKER.length);
		expect(out!.endsWith(MARKER)).toBe(true);
		expect(out!.startsWith("x".repeat(100))).toBe(true);
		// a long envelope-shaped chunk is DROPPED entirely (envelope check first)
		expect(filterWorkerStderr(`{"trace": "${"y".repeat(5000)}"`)).toBeNull();
	});

	it("short normal chunks pass through unchanged (identity, not copy-mangling)", () => {
		const chunk = "INFO: model warmup complete\n";
		expect(filterWorkerStderr(chunk)).toBe(chunk);
	});
});

describe("F-050 metrics truth", () => {
	it("test_rss_label_matches_process_memoryusage: RSS label sources memoryUsage().rss; SYS_USED renders the mocked os figures", () => {
		const rssBytes = 300 * 1024 * 1024;
		const memSpy = vi
			.spyOn(process, "memoryUsage")
			.mockReturnValue({
				rss: rssBytes,
				heapTotal: 0,
				heapUsed: 0,
				external: 0,
				arrayBuffers: 0,
			} as NodeJS.MemoryUsage);
		const logs: string[] = [];
		const logSpy = vi
			.spyOn(console, "log")
			.mockImplementation((...args: unknown[]) => {
				logs.push(args.map(String).join(" "));
			});
		try {
			reportProcessMetrics();
		} finally {
			logSpy.mockRestore();
			memSpy.mockRestore();
		}
		// RSS comes from the mocked process.memoryUsage (first call: delta from
		// the 0 baseline always clears the 100MB gate).
		expect(logs.find((l) => l.includes("RSS: 300MB"))).toBeTruthy();
		// SYS_USED is computed from the MOCKED os figures: (16GiB - 7GiB) = 9216MB.
		expect(logs.find((l) => l.includes("SYS_USED: 9216MB"))).toBeTruthy();
		// The RSS line never carries the system-wide computation.
		for (const line of logs) {
			if (line.includes("RSS:")) {
				expect(line.includes("totalmem")).toBe(false);
				expect(line.includes("freemem")).toBe(false);
			}
		}
		// The system-wide figure never masquerades under the RSS label.
		expect(logs.find((l) => l.includes("RSS: 9216MB"))).toBeUndefined();
	});
});

describe("F-051 main.log rotation", () => {
	it("test_mainlog_rotates_at_10mb: oversized main.log renames to main.log.old (replacing any previous .old) and the next append lands fresh", async () => {
		const logDir = join(electronMock.userData, "logs");
		mkdirSync(logDir, { recursive: true });
		const mainLog = join(logDir, "main.log");
		const oldLog = join(logDir, "main.log.old");
		try {
			// A pre-existing .old generation must be REPLACED, not appended to
			// or preserved (issue #41 Design 3: single generation).
			writeFileSync(oldLog, "stale-previous-generation\n");
			// Seed a main.log one byte over the 10 MB bound.
			writeFileSync(mainLog, Buffer.alloc(10 * 1048576 + 1, 0x61));
			// Drive the REAL append path (the rotation lives in the wiring).
			logEngine.enqueue("post-rotation line\n");
			await vi.waitFor(() => {
				expect(readFileSync(oldLog, "utf8")).not.toContain("stale-previous-generation");
			});
			// The seeded oversized bytes moved to .old verbatim; the rotated
			// line landed in the fresh main.log.
			expect(statSync(oldLog).size).toBe(10 * 1048576 + 1);
			// Next line must land in a fresh main.log below the bound; wait on
			// flushed CONTENT (the drain is async — size/existence pass early).
			logEngine.enqueue("second line\n");
			await vi.waitFor(() => {
				expect(statSync(mainLog).size).toBeLessThan(10 * 1048576);
				const fresh = readFileSync(mainLog, "utf8");
				expect(fresh).toContain("post-rotation line");
				expect(fresh).toContain("second line");
			});
		} finally {
			rmSync(logDir, { recursive: true, force: true });
		}
	});

	it("a main.log under the bound never rotates", async () => {
		const logDir = join(electronMock.userData, "logs");
		mkdirSync(logDir, { recursive: true });
		const mainLog = join(logDir, "main.log");
		const oldLog = join(logDir, "main.log.old");
		try {
			writeFileSync(mainLog, "small log content\n");
			logEngine.enqueue("under-bound line\n");
			await vi.waitFor(() => {
				expect(readFileSync(mainLog, "utf8")).toContain("under-bound line");
			});
			expect(existsSync(oldLog)).toBe(false);
		} finally {
			rmSync(logDir, { recursive: true, force: true });
		}
	});

	it("a rotation failure is best-effort: the append still lands and nothing throws (review PRR-102/204 branch)", async () => {
		const logDir = join(electronMock.userData, "logs");
		mkdirSync(logDir, { recursive: true });
		const mainLog = join(logDir, "main.log");
		const oldLog = join(logDir, "main.log.old");
		try {
			writeFileSync(mainLog, Buffer.alloc(10 * 1048576 + 1, 0x61));
			// A directory at the .old path makes renameSync fail on every
			// platform (EEXIST/EISDIR/EPERM) — the standing Windows file-lock
			// shape without needing a real lock holder. The failure must be
			// swallowed (rate-limited report goes to the pre-override console,
			// outside the queue) and the append must still land.
			mkdirSync(oldLog);
			logEngine.enqueue("post-failed-rotation line\n");
			await vi.waitFor(() => {
				expect(readFileSync(mainLog, "utf8")).toContain("post-failed-rotation line");
			});
			// The bound is honestly not enforced while rotation fails: main.log
			// grew past 10 MB, the rename target never became a file, and the
			// append still landed.
			expect(statSync(mainLog).size).toBeGreaterThan(10 * 1048576);
			expect(statSync(oldLog).isDirectory()).toBe(true);
		} finally {
			rmSync(logDir, { recursive: true, force: true });
		}
	});
});

describe("F-053 ring honesty (source-shape pins)", () => {
	// Brace-span helper: return the full `if (...) { ... }` block starting at
	// the gate so the pin inspects the BLOCK the gate wraps, not just its line.
	function gateBlock(src: string, gateIdx: number): string {
		const openBrace = src.indexOf("{", gateIdx);
		let depth = 0;
		for (let i = openBrace; i < src.length; i++) {
			if (src[i] === "{") depth++;
			else if (src[i] === "}") {
				depth--;
				if (depth === 0) return src.slice(gateIdx, i + 1);
			}
		}
		return src.slice(gateIdx, gateIdx + 200);
	}

	it("test_ring_keeps_capturing_past_50: NO 50-line gate form (either spelling) wraps the count or the ring add", () => {
		const src = readFileSync(join(__dirname, "..", "index.ts"), "utf8");
		// Both regression spellings: the original `<` form and the `<=` variant
		// the code now uses for the log-write throttle (review PRR-202: the old
		// pin only rejected `<`, so reintroducing the freeze as `<=` passed).
		for (const spelling of [
			"stdoutLineCount < MAX_STARTUP_STDOUT_LINES",
			"stdoutLineCount <= MAX_STARTUP_STDOUT_LINES",
		]) {
			const gateIdx = src.indexOf(spelling);
			if (gateIdx === -1) continue; // that spelling is absent — nothing to inspect
			const block = gateBlock(src, gateIdx);
			expect(block.includes("stdoutLineCount++")).toBe(false);
			expect(block.includes("startupLines.add(")).toBe(false);
		}
		// Count and ring add are unconditional (exactly one add call site).
		expect(src.includes("stdoutLineCount++;")).toBe(true);
		expect(src.match(/startupLines\.add\(/g)?.length).toBe(1);
		// The timeout report keeps its truthful wording (ring recency + cap).
		expect(src.includes("non-envelope lines (stdout logging capped at")).toBe(true);
	});
});

describe("F-011 console-echo gating", () => {
	it("writeToLog gates the raw console echo by app.isPackaged (source pin: gate precedes both echo arms)", () => {
		const src = readFileSync(join(__dirname, "..", "index.ts"), "utf8");
		const fnIdx = src.indexOf("function writeToLog(");
		const body = src.slice(fnIdx, fnIdx + 900);
		const gateIdx = body.indexOf("!app.isPackaged");
		// The gate must exist AND precede both echo arms — a gate moved below
		// the echoes, or removed, fails this (ordering, not lexical wrapping).
		expect(gateIdx).toBeGreaterThan(-1);
		const errIdx = body.indexOf('level === "ERROR"');
		const warnIdx = body.indexOf('level === "WARN"');
		expect(errIdx).toBeGreaterThan(gateIdx);
		expect(warnIdx).toBeGreaterThan(gateIdx);
	});
});

// The per-run userData root is removed only per-test (logs/ child) above;
// sweep the root itself once the whole file is done (review PRR-211).
afterAll(() => {
	rmSync(electronMock.userData, { recursive: true, force: true });
});
