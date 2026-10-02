/*
 * Stdin backpressure tests (issue #37 F-017): drive the REAL exported
 * `writeToWorkerStdin` from ../index — no logic mirror. index.ts touches the
 * electron module surface at module scope (app.commandLine, the single-
 * instance lock, app.getPath for the vocabulary store, app.whenReady), so
 * electron is mocked here; whenReady never resolves, which keeps every
 * ready-time side effect (window creation, worker spawn, IPC registration)
 * out of the test while the production helper itself stays the real code.
 */

import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

// vi.hoisted: the mock factory below runs BEFORE the ../index import
// resolves electron, so any state it closes over must exist by then.
const electronMock = vi.hoisted(() => ({
	userData: `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/omsat-stdin-backpressure-${process.pid}`,
}));

vi.mock("electron", () => ({
	app: {
		commandLine: { appendSwitch: () => {} },
		getPath: () => electronMock.userData,
		on: () => {},
		requestSingleInstanceLock: () => true,
		// Never settles: the whenReady callback (window, spawn, IPC) never
		// runs — this suite exercises the exported helper only.
		whenReady: () => new Promise(() => {}),
		quit: () => {},
	},
	BrowserWindow: class {},
	ipcMain: { handle: () => {} },
	shell: {},
	systemPreferences: {},
}));

// `?asset` is an electron-vite build-time transform; mock it so the plain
// vitest module graph can load index.ts.
vi.mock("../../../resources/icon.png?asset", () => ({ default: "icon.png" }));

// The real toolkit pulls electron through a CJS require (its `require`
// interop cannot see the vi.mock namespace), and nothing it provides is
// exercised by this suite — mock it with inert shapes.
vi.mock("@electron-toolkit/utils", () => ({
	electronApp: { setAppUserModelId: () => {} },
	is: { dev: false },
	optimizer: { watchWindowShortcuts: () => {} },
}));

// REAL production import (the whole point of this suite — C5 pins the real
// function, not a re-implementation).
import { writeToWorkerStdin } from "../index";

/** Fake worker stdin: an EventEmitter with a recording write(). */
function fakeStdin(backpressure: boolean): EventEmitter & {
	write(chunk: unknown): boolean;
	written: unknown[];
} {
	const stream = new EventEmitter() as EventEmitter & {
		write(chunk: unknown): boolean;
		written: unknown[];
	};
	stream.written = [];
	stream.write = (chunk: unknown) => {
		stream.written.push(chunk);
		return !backpressure; // false = kernel buffer full (needs a drain)
	};
	return stream;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

describe("writeToWorkerStdin drain/backpressure (real index.ts export)", () => {
	it("drain-aware write holds the second frame until the worker stdin drains (backpressure ordering proof)", async () => {
		const stdin = fakeStdin(true);

		// Production sequence: the audio header first, awaited BEFORE the raw
		// bytes are queued (index.ts awaits both sequentially).
		const header = writeToWorkerStdin(stdin as unknown as NodeJS.WritableStream, "header-line");
		await tick();
		// The header was handed to the stream, the buffer reported full, and
		// the write promise is parked on 'drain' — NOT resolved.
		expect(stdin.written).toEqual(["header-line"]);
		let headerSettled = false;
		void header.then(() => {
			headerSettled = true;
		});
		await tick();
		expect(headerSettled).toBe(false);

		// The drain event releases the parked header write...
		stdin.emit("drain");
		await header;
		expect(headerSettled).toBe(true);

		// ...and only THEN does the caller send the frame bytes — the second
		// frame is written after the drain, never before it.
		const bytes = writeToWorkerStdin(stdin as unknown as NodeJS.WritableStream, Buffer.from("frame-2"));
		stdin.emit("drain");
		await bytes;
		expect(stdin.written).toEqual(["header-line", Buffer.from("frame-2")]);
	});

	it("a true-returning write never waits — no drain event is needed", async () => {
		const stdin = fakeStdin(false);

		await writeToWorkerStdin(stdin as unknown as NodeJS.WritableStream, "frame");
		expect(stdin.written).toEqual(["frame"]);

		// Immediate resolution without any event: prove settled-on-next-tick.
		let settled = false;
		const pending = writeToWorkerStdin(stdin as unknown as NodeJS.WritableStream, "another").then(
			() => {
				settled = true;
			},
		);
		await tick();
		expect(settled).toBe(true);
		await pending;
		expect(stdin.written).toEqual(["frame", "another"]);
	});

	it("the stream closes while draining — the helper settles (rejects) instead of hanging, releasing the caller's in-flight slot", async () => {
		const stdin = fakeStdin(true);

		const pending = writeToWorkerStdin(stdin as unknown as NodeJS.WritableStream, "frame-1");
		const assertion = expect(pending).rejects.toThrow("worker stdin closed before drain");
		await tick();
		expect(stdin.written).toEqual(["frame-1"]);

		// destroy-without-error: 'close' must break the drain wait — this is
		// the hang case the close branch exists for.
		stdin.emit("close");
		await assertion;
	});

	it("an error event while draining rejects the helper (the caller's catch returns the error response)", async () => {
		const stdin = fakeStdin(true);

		const pending = writeToWorkerStdin(stdin as unknown as NodeJS.WritableStream, "frame-1");
		const assertion = expect(pending).rejects.toThrow("stdin exploded");
		stdin.emit("error", new Error("stdin exploded"));
		await assertion;
	});

	it("no listeners are stranded on the stream after every settle path (PRR-007: the AbortController teardown is pinned, not narrated)", async () => {
		const countWaiters = (s: EventEmitter): string =>
			["drain", "close", "error"].map((evt) => `${evt}:${s.listenerCount(evt)}`).join(" ");

		// drain-wins path: the losing close-waiter must be detached on settle.
		const drainStdin = fakeStdin(true);
		const drainWrite = writeToWorkerStdin(drainStdin as unknown as NodeJS.WritableStream, "frame");
		drainStdin.emit("drain");
		await drainWrite;
		await tick();
		expect(countWaiters(drainStdin)).toBe("drain:0 close:0 error:0");

		// close-wins path: the losing drain-waiter must be detached on settle.
		const closeStdin = fakeStdin(true);
		const closeWrite = writeToWorkerStdin(closeStdin as unknown as NodeJS.WritableStream, "frame");
		const closeSettled = expect(closeWrite).rejects.toThrow("worker stdin closed before drain");
		closeStdin.emit("close");
		await closeSettled;
		await tick();
		expect(countWaiters(closeStdin)).toBe("drain:0 close:0 error:0");

		// true-returning write path: the helper returns before parking, so no
		// waiter is ever attached.
		const fastStdin = fakeStdin(false);
		await writeToWorkerStdin(fastStdin as unknown as NodeJS.WritableStream, "frame");
		expect(countWaiters(fastStdin)).toBe("drain:0 close:0 error:0");
	});

	it("a stream already destroyed before the call rejects immediately instead of parking on events that can never fire (PRR-003)", async () => {
		const stdin = fakeStdin(true);
		// Simulate the worker died before this write: the stream was destroyed
		// (and closed) before writeToWorkerStdin is invoked. Neither 'drain'
		// nor 'close' will ever fire again — the helper must reject up front,
		// not hang (a hang here leaks the caller's in-flight slot forever).
		stdin.emit("close");
		stdin.removeAllListeners("close");
		// Mirror the real Writable state: after destroy, `destroyed` is true
		// and close has already been delivered once.
		Object.assign(stdin, { destroyed: true });

		const pending = writeToWorkerStdin(stdin as unknown as NodeJS.WritableStream, "frame");
		const assertion = expect(pending).rejects.toThrow("worker stdin destroyed before drain");
		await tick();
		// Without the destroyed pre-check the helper would still be parked
		// here (nothing will ever emit); the rejection must already have
		// happened without any further event.
		await assertion;
		expect(stdin.written).toEqual(["frame"]);
	});
});
