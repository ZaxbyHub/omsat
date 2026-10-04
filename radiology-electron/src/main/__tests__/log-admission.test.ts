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

import { describe, expect, it, vi } from "vitest";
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

import { filterWorkerStderr, createStartupLineBuffer } from "../worker-lifecycle";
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
	it("test_rss_label_matches_process_memoryusage: RSS label sources memoryUsage().rss; system-wide figure is SYS_USED only", () => {
		const rssBytes = 300 * 1024 * 1024;
		const sysUsedBytes = 9 * 1024 * 1024 * 1024;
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
		const rssLine = logs.find((l) => l.includes("RSS: 300MB"));
		expect(rssLine).toBeTruthy();
		// no RSS-labeled line may carry the system-wide sources (F-050's lie shape)
		for (const line of logs) {
			if (line.includes("RSS:")) {
				expect(line.includes("freemem")).toBe(false);
				expect(line.includes("totalmem")).toBe(false);
			}
		}
		const sysLine = logs.find((l) => l.includes("SYS_USED:"));
		expect(sysLine).toBeTruthy();
		expect(sysLine!.includes("RSS:")).toBe(false);
		expect(logs.some((l) => l.includes("RSS: 9000MB"))).toBe(false);
		void sysUsedBytes;
	});
});

describe("F-051 main.log rotation", () => {
	it("test_mainlog_rotates_at_10mb: oversized main.log renames to main.log.old and the next append lands fresh", async () => {
		const logDir = join(electronMock.userData, "logs");
		mkdirSync(logDir, { recursive: true });
		const mainLog = join(logDir, "main.log");
		const oldLog = join(logDir, "main.log.old");
		try {
			// Seed a main.log one byte over the 10 MB bound.
			writeFileSync(mainLog, Buffer.alloc(10 * 1048576 + 1, 0x61));
			// Drive the REAL append path (the rotation lives in the wiring).
			logEngine.enqueue("post-rotation line\n");
			await vi.waitFor(() => {
				expect(existsSync(oldLog)).toBe(true);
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
});

describe("F-053 ring honesty (source-shape pins + ring behavior)", () => {
	it("test_ring_keeps_capturing_past_50: ring add and stdout count sit OUTSIDE the 50-line echo gate", () => {
		const src = readFileSync(join(__dirname, "..", "index.ts"), "utf8");
		const gateIdx = src.indexOf("stdoutLineCount < MAX_STARTUP_STDOUT_LINES");
		// The gate now throttles the echo only; both the increment and the
		// ring add are unconditional (F-053 rewiring).
		expect(gateIdx).toBe(-1);
		expect(src.includes("stdoutLineCount++;")).toBe(true);
		expect(src.match(/startupLines\.add\(/g)?.length).toBe(1);
		const report = src.indexOf("non-envelope lines (console echo capped at");
		expect(report).toBeGreaterThan(-1);
	});

	it("the ring keeps the LAST N non-envelope lines once capture is unconditional", () => {
		const ring = createStartupLineBuffer(3);
		ring.add('{"kind":"result","text":"PHI"}');
		for (let i = 0; i < 60; i++) ring.add(`line-${i}`);
		expect(ring.lines()).toStrictEqual(["line-57", "line-58", "line-59"]);
	});
});

describe("F-011 console-echo gating", () => {
	it("writeToLog gates the raw console echo by app.isPackaged (source pin)", () => {
		const src = readFileSync(join(__dirname, "..", "index.ts"), "utf8");
		const fnIdx = src.indexOf("function writeToLog(");
		const body = src.slice(fnIdx, fnIdx + 900);
		expect(body.includes("!app.isPackaged")).toBe(true);
		expect(body.includes('level === "ERROR"')).toBe(true);
		expect(body.includes('level === "WARN"')).toBe(true);
	});
});
