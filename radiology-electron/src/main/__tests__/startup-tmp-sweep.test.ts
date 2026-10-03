/*
 * Startup staged-tmp sweep tests (issue #38 F-045, Electron side): pin the
 * REAL exported `sweepStagedTmpFiles` from ../index — no logic mirror. The
 * call-site wiring (cleanupPreviousSession -> sweepStagedTmpFiles) is pinned
 * structurally by the frozen acceptance check C4 and by review; this suite
 * pins the sweep's behavior against a seeded userData directory with the
 * real node:fs, following the stdin-backpressure suite's electron-mock
 * pattern (whenReady never settles, so no ready-time side effects run).
 */

import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const electronMock = vi.hoisted(() => ({
	userData: `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/omsat-tmp-sweep-${process.pid}`,
}));

vi.mock("electron", () => ({
	app: {
		commandLine: { appendSwitch: () => {} },
		getPath: () => electronMock.userData,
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
	optimizer: { watchWindowShortcuts: () => {} },
}));

// REAL production import.
import { sweepStagedTmpFiles } from "../index";

const STAGED = ["worker.pid.tmp", "user_vocab.json.tmp", "warmup-complete.tmp"] as const;

function seed(names: readonly string[]): void {
	mkdirSync(electronMock.userData, { recursive: true });
	for (const name of names) {
		writeFileSync(join(electronMock.userData, name), "stale debris from a killed write");
	}
}

describe("sweepStagedTmpFiles (real index.ts export)", () => {
	it("removes exactly the staged sibling names seeded by killed atomic writes", () => {
		seed(STAGED);
		sweepStagedTmpFiles();
		for (const name of STAGED) {
			expect(existsSync(join(electronMock.userData, name))).toBe(false);
		}
	});

	it("keeps non-staged files, including a non-staged .tmp (no glob drift)", () => {
		const keep = ["user_vocab.json", "worker.pid", "warmup-complete", "keep-me.txt", "keep-me.tmp"];
		seed([...STAGED, ...keep]);
		sweepStagedTmpFiles();
		for (const name of keep) {
			// keep-me.tmp is the *.tmp-glob drift detector: the sweep is a
			// fixed allowlist and must leave it in place.
			expect(existsSync(join(electronMock.userData, name))).toBe(true);
		}
		rmSync(electronMock.userData, { recursive: true, force: true });
	});
});
