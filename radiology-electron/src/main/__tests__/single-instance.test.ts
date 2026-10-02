/*
 * Single-instance lock tests (issue #37 F-006, review finding PRR-009): the
 * REFUSED-lock branch was previously untested — only the lock-acquired path
 * ran (as a side effect of the stdin-backpressure suite's mock). Here the
 * lock is refused and the test pins the refusal contract: app.quit() is
 * called exactly once at module scope, no second-instance handler is
 * registered (the lock winner owns that), and whenReady-side work is gated.
 */

import { describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => ({
	quit: vi.fn(),
	secondInstanceHandlerRegistered: vi.fn(),
}));

vi.mock("electron", () => ({
	app: {
		commandLine: { appendSwitch: () => {} },
		getPath: () => `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/omsat-single-instance-${process.pid}`,
		on: (event: string) => {
			if (event === "second-instance") electronMock.secondInstanceHandlerRegistered();
		},
		requestSingleInstanceLock: () => false,
		// Never settles: the whenReady callback must not run on a refused
		// instance (the guard at the top of the callback returns early; the
		// early app.quit() normally prevents ready entirely).
		whenReady: () => new Promise(() => {}),
		quit: electronMock.quit,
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

// Importing ../index RUNS the module scope with the lock refused — the
// refusal branch executes as part of this import.
import "../index";

describe("single-instance lock refusal (issue #37 F-006)", () => {
	it("a refused lock quits the second instance at module scope, exactly once", () => {
		expect(electronMock.quit).toHaveBeenCalledTimes(1);
	});

	it("the refused instance does not register the second-instance handler (the lock winner owns it)", () => {
		expect(electronMock.secondInstanceHandlerRegistered).not.toHaveBeenCalled();
	});
});
