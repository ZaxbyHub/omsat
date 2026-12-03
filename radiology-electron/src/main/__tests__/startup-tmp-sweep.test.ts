/*
 * Startup staged-tmp sweep tests (issue #38 F-045, Electron side): pin the
 * REAL exported `sweepStagedTmpFiles` AND the wiring — `cleanupPreviousSession`
 * must actually call it. The wiring test awaits the real
 * cleanupPreviousSession (which also drives the real cleanupStaleWorker
 * against the seeded temp userData); the frozen structural check C4 pins the
 * literals' placement but cannot prove the call executes, so this suite is
 * the load-bearing behavioral pin. electron is mocked with a
 * never-settling whenReady (stdin-backpressure pattern) so no ready-time
 * side effects run while the exported functions stay real.
 */

import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync, existsSync, rmSync, utimesSync } from "node:fs";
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
import { sweepStagedTmpFiles, cleanupPreviousSession } from "../index";

const STAGED = ["worker.pid.tmp", "user_vocab.json.tmp", "warmup-complete.tmp"] as const;

function seed(names: readonly string[]): void {
	mkdirSync(electronMock.userData, { recursive: true });
	for (const name of names) {
		writeFileSync(join(electronMock.userData, name), "stale debris from a killed write");
	}
	// Debris from a killed write is old; a fresh vocabulary tmp is a save in
	// progress (see the dedicated test below).
	const old = new Date(Date.now() - 10 * 60_000);
	for (const name of names) utimesSync(join(electronMock.userData, name), old, old);
}

describe("sweepStagedTmpFiles (real index.ts export)", () => {
	it("removes exactly the staged sibling names seeded by killed atomic writes", () => {
		seed(STAGED);
		sweepStagedTmpFiles();
		for (const name of STAGED) {
			expect(existsSync(join(electronMock.userData, name))).toBe(false);
		}
		rmSync(electronMock.userData, { recursive: true, force: true });
	});

	it("keeps non-staged files, including a non-staged .tmp (no glob drift)", () => {
		const keep = ["user_vocab.json", "worker.pid", "warmup-complete", "keep-me.txt", "keep-me.tmp"];
		seed([...STAGED, ...keep]);
		sweepStagedTmpFiles();
		// Both directions asserted (PRR-011): a complete no-op sweep must fail
		// the staged-gone assertions below, not just this test's keep checks.
		for (const name of STAGED) {
			expect(existsSync(join(electronMock.userData, name))).toBe(false);
		}
		for (const name of keep) {
			// keep-me.tmp is the *.tmp-glob drift detector: the sweep is a
			// fixed allowlist and must leave it in place.
			expect(existsSync(join(electronMock.userData, name))).toBe(true);
		}
		rmSync(electronMock.userData, { recursive: true, force: true });
	});

	it("leaves a fresh user_vocab.json.tmp (save in progress) and removes an old one", async () => {
		seed(["user_vocab.json.tmp"]);
		const tmp = join(electronMock.userData, "user_vocab.json.tmp");
		const now = new Date();
		utimesSync(tmp, now, now);
		sweepStagedTmpFiles();
		expect(existsSync(tmp)).toBe(true);
		// Just inside the 60 s window is still a save in progress.
		const nearlyOld = new Date(Date.now() - 59_000);
		utimesSync(tmp, nearlyOld, nearlyOld);
		sweepStagedTmpFiles();
		expect(existsSync(tmp)).toBe(true);
		// The manual-restart path runs the same sweep.
		await cleanupPreviousSession();
		expect(existsSync(tmp)).toBe(true);
		const old = new Date(Date.now() - 61_000);
		utimesSync(tmp, old, old);
		sweepStagedTmpFiles();
		expect(existsSync(tmp)).toBe(false);
		rmSync(electronMock.userData, { recursive: true, force: true });
	});

	it("cleanupPreviousSession wiring: the real ready-path cleanup sweeps the staged set", async () => {
		// Drives the real cleanupPreviousSession (real cleanupStaleWorker with
		// the missing-pid noop path + the sweep). If the sweepStagedTmpFiles()
		// call is ever removed from cleanupPreviousSession, this goes red even
		// though every structural check stays green.
		seed(STAGED);
		await cleanupPreviousSession();
		for (const name of STAGED) {
			expect(existsSync(join(electronMock.userData, name))).toBe(false);
		}
		rmSync(electronMock.userData, { recursive: true, force: true });
	});
});
