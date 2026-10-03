/*
 * Pid-record write retry tests (PRR-001, PR #54 review): pin the
 * retry-once-on-rename-ENOENT self-heal in the REAL exported writePidRecord.
 * The worker's startup .tmp sweep can unlink the staged pid tmp inside the
 * microsecond write->rename window; the retry rewrites and renames again.
 * node:fs is mocked per-file (vitest isolates module registries per test
 * file, so the startup-tmp-sweep suite's real-fs tests are unaffected).
 */

import { describe, expect, it, vi, beforeEach } from "vitest";

const fsMock = vi.hoisted(() => ({
	writeFileSync: vi.fn(),
	renameSync: vi.fn(),
	unlinkSync: vi.fn(),
}));

vi.mock("node:fs", () => ({
	existsSync: vi.fn(() => false),
	readFileSync: vi.fn(),
	writeFileSync: fsMock.writeFileSync,
	renameSync: fsMock.renameSync,
	unlinkSync: fsMock.unlinkSync,
	mkdirSync: vi.fn(),
	lstatSync: vi.fn(),
	statSync: vi.fn(),
	mkdtempSync: vi.fn(),
	rmSync: vi.fn(),
	promises: {},
}));

const electronMock = vi.hoisted(() => ({
	userData: `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/omsat-pid-retry-${process.pid}`,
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

// Identity capture is mocked at the lifecycle layer: a fixed startTime means
// writePidRecord proceeds straight to its write/rename sequence.
vi.mock("../worker-lifecycle", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../worker-lifecycle")>();
	return {
		...actual,
		captureProcessIdentity: vi.fn(async () => ({ startTime: 1234567 })),
	};
});

import { writePidRecord } from "../index";

const enoent = (): NodeJS.ErrnoException & Error => {
	const err = new Error("ENOENT: no such file or directory, rename") as NodeJS.ErrnoException & Error;
	err.code = "ENOENT";
	return err;
};

describe("writePidRecord retry-on-ENOENT (PRR-001)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("retries the write+rename once when the staged tmp is swept mid-window", async () => {
		fsMock.renameSync.mockImplementationOnce(() => {
			throw enoent();
		});
		await writePidRecord(4242, "python.exe");
		expect(fsMock.writeFileSync).toHaveBeenCalledTimes(2);
		expect(fsMock.renameSync).toHaveBeenCalledTimes(2);
		// both renames target the same final pid file
		expect(fsMock.renameSync.mock.calls[0][1]).toBe(fsMock.renameSync.mock.calls[1][1]);
		expect(fsMock.unlinkSync).not.toHaveBeenCalled();
	});

	it("propagates a second ENOENT to the fail-safe catch (tmp cleanup + error log)", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		fsMock.renameSync.mockImplementation(() => {
			throw enoent();
		});
		await writePidRecord(4242, "python.exe");
		expect(fsMock.writeFileSync).toHaveBeenCalledTimes(2);
		expect(fsMock.renameSync).toHaveBeenCalledTimes(2);
		expect(fsMock.unlinkSync).toHaveBeenCalled();
		expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("[PID file write failed]"));
		consoleError.mockRestore();
	});

	it("does not retry on non-ENOENT rename failures (rethrow to the outer catch)", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const eperm = new Error("EPERM") as NodeJS.ErrnoException & Error;
		eperm.code = "EPERM";
		fsMock.renameSync.mockImplementationOnce(() => {
			throw eperm;
		});
		await writePidRecord(4242, "python.exe");
		expect(fsMock.writeFileSync).toHaveBeenCalledTimes(1);
		expect(fsMock.renameSync).toHaveBeenCalledTimes(1);
		expect(fsMock.unlinkSync).toHaveBeenCalled();
		consoleError.mockRestore();
	});
});
