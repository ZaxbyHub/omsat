/*
 * Engine supervision (issue #73): boots the REAL index.ts main process —
 * electron mocked, whenReady resolving, node:child_process spawn returning a
 * scripted fake worker — and drives the real spawn routine, protocol reader,
 * health check, kill path, close handler and transcribe IPC handler. No
 * production logic is mirrored here; thresholds are imported from
 * worker-supervision.ts so the tests follow the real values.
 *
 * Timers: setTimeout/setInterval/Date are faked (health pings, request
 * timeouts, restart backoff, the drain bound). setImmediate stays REAL: the
 * fake worker answers through it, and real file I/O (main.log) needs real
 * event-loop turns. `advance()` therefore steps fake time in 1 s slices and
 * lets real immediates run between slices, so a pong written in response to
 * a ping lands before that ping's timeout, as it would with a live worker.
 *
 * Worker bytes: every spawn runs the REAL integrity check, which reads
 * python/inference_worker.py. verify-gates.test.js (scripts/adversarial-test.js
 * runAllAttacks) rewrites that file IN PLACE while the suite runs in
 * parallel, so a spawn that lands mid-attack hashes the attacker's bytes and
 * is (correctly) refused — that was this suite's flake. readFileSync for that
 * one path is served from a snapshot taken once the real file hashes to the
 * committed pin; the integrity check itself still runs unmodified on it.
 */

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { RESTART_MAX_DELAY_MS } from "../worker-lifecycle";
import {
	HEALTH_PING_INTERVAL_MS,
	HEALTH_PING_TIMEOUT_MS,
	MISSED_PONGS_BEFORE_HUNG,
	STDIN_DRAIN_TIMEOUT_MS,
	WORKER_STABLE_UPTIME_MS,
	buildWorkerEnv,
	bundledRuntimeEnv,
	createPongTracker,
	isBundledPythonRuntime,
} from "../worker-supervision";
import { ProtocolReader } from "../protocol-reader";

const WINDOW_ID = 4242;

type Envelope = Record<string, unknown>;

class FakeStdin extends EventEmitter {
	writes: Array<string | Buffer> = [];
	destroyed = false;
	/** Pipe full and the worker not reading: writes report backpressure, nothing drains. */
	stalled = false;
	constructor(private readonly owner: FakeWorker) {
		super();
	}
	write(chunk: string | Buffer): boolean {
		if (this.destroyed) return false;
		this.writes.push(chunk);
		if (this.stalled) return false;
		this.owner.consume(chunk);
		return true;
	}
	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.emit("close");
	}
}

class FakeWorker extends EventEmitter {
	readonly pid: number;
	readonly stdin: FakeStdin;
	readonly stdout = new EventEmitter();
	readonly stderr = new EventEmitter();
	answerPings = true;
	exited = false;
	signals: Array<string | number | undefined> = [];
	audioIds: string[] = [];
	audioReply: (id: string) => Envelope = (id) => ({
		id,
		type: "result",
		payload: { text: "the lungs are clear" },
		v: 1,
	});
	private awaitingAudio: string | null = null;

	constructor(index: number) {
		super();
		// A pid no live process has: process.kill(pid, 0) fails, so the real
		// kill path sees the worker as gone once it has exited.
		this.pid = 1_999_000_000 + index;
		this.stdin = new FakeStdin(this);
	}

	consume(chunk: string | Buffer): void {
		if (typeof chunk === "string") {
			for (const raw of chunk.split("\n")) {
				if (!raw.trim()) continue;
				const env = JSON.parse(raw) as Envelope;
				if (env.type === "ping" && this.answerPings) {
					this.reply({ id: env.id, type: "result", payload: { status: "pong", timestamp: 1 }, v: 1 });
				} else if (env.type === "audio") {
					this.awaitingAudio = String(env.id);
					this.audioIds.push(String(env.id));
				}
			}
			return;
		}
		if (this.awaitingAudio !== null) {
			const id = this.awaitingAudio;
			this.awaitingAudio = null;
			this.reply(this.audioReply(id));
		}
	}

	/** Worker stdout line, delivered on a later real event-loop turn. */
	reply(envelope: Envelope | string): void {
		setImmediate(() => this.emitLine(envelope));
	}

	emitLine(envelope: Envelope | string): void {
		if (this.exited) return;
		const line = typeof envelope === "string" ? envelope : JSON.stringify(envelope);
		this.stdout.emit("data", Buffer.from(`${line}\n`, "utf8"));
	}

	ready(): void {
		this.emitLine({ id: "worker-event", type: "event", payload: { kind: "ready", backend: "sherpa" }, v: 1 });
	}

	kill(signal?: string | number): boolean {
		this.signals.push(signal);
		this.exit(null, typeof signal === "string" ? signal : "SIGTERM");
		return true;
	}

	exit(code: number | null, signal: string | null = null): void {
		if (this.exited) return;
		this.exited = true;
		setImmediate(() => {
			this.emit("exit", code, signal);
			this.stdin.destroy();
			this.emit("close", code, signal);
		});
	}
}

const h = vi.hoisted(() => ({
	userData: "",
	workers: [] as unknown[],
	spawnOptions: [] as Array<{ env?: Record<string, string> }>,
	spawnCommands: [] as string[],
	onSpawn: null as null | ((worker: unknown, index: number) => void),
	ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
	statuses: [] as Array<{ status: string; message: string }>,
	makeWorker: null as null | ((index: number) => unknown),
	realReadFileSync: null as null | ((...args: unknown[]) => unknown),
	workerPath: "",
	workerSnapshot: null as null | Buffer,
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const { join: joinPath, resolve: resolvePath } = await import("node:path");
	h.realReadFileSync = actual.readFileSync as unknown as (...args: unknown[]) => unknown;
	// Same expression index.ts uses for the worker script under is.dev.
	h.workerPath = resolvePath(joinPath(process.cwd(), "python", "inference_worker.py"));
	const isWorker = (target: unknown): boolean =>
		typeof target === "string" && resolvePath(target).toLowerCase() === h.workerPath.toLowerCase();
	const readFileSync = (target: unknown, options?: unknown): unknown => {
		if (h.workerSnapshot !== null && isWorker(target)) {
			const encoding = typeof options === "string" ? options : (options as { encoding?: string } | undefined)?.encoding;
			return encoding ? h.workerSnapshot.toString(encoding as BufferEncoding) : Buffer.from(h.workerSnapshot);
		}
		return (actual.readFileSync as unknown as (...args: unknown[]) => unknown)(target, options);
	};
	return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

vi.mock("electron", () => {
	class BrowserWindow {
		static getAllWindows(): unknown[] {
			return [];
		}
		webContents = {
			id: 4242,
			send: (channel: string, payload: { status: string; message: string }) => {
				if (channel === "backend-status") h.statuses.push(payload);
			},
			on: () => {},
			setWindowOpenHandler: () => {},
			session: { setPermissionRequestHandler: () => {}, setPermissionCheckHandler: () => {} },
		};
		on(): void {}
		show(): void {}
		loadFile(): void {}
		loadURL(): void {}
		isMinimized(): boolean {
			return false;
		}
		restore(): void {}
		focus(): void {}
		setAlwaysOnTop(): void {}
	}
	return {
		app: {
			commandLine: { appendSwitch: () => {} },
			getPath: () => h.userData,
			on: () => {},
			requestSingleInstanceLock: () => true,
			whenReady: () => Promise.resolve(),
			quit: () => {},
			isPackaged: false,
		},
		BrowserWindow,
		Menu: {
			buildFromTemplate: (template: unknown[]) => template,
			setApplicationMenu: () => {},
		},
		ipcMain: {
			handle: (channel: string, fn: (...args: unknown[]) => unknown) => h.ipcHandlers.set(channel, fn),
		},
		shell: { openExternal: () => {} },
		systemPreferences: {
			getMediaAccessStatus: () => "granted",
			askForMediaAccess: async () => true,
		},
	};
});

vi.mock("../../../resources/icon.png?asset", () => ({ default: "icon.png" }));

// is.dev: the worker script resolves to <cwd>/python/inference_worker.py and
// the interpreter to "python" — the real integrity check still runs against
// the real worker file and its committed pin.
vi.mock("@electron-toolkit/utils", () => ({
	electronApp: { setAppUserModelId: () => {} },
	is: { dev: true },
	optimizer: { watchWindowShortcuts: () => {} },
}));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: (command: string, _args: string[], options: { env?: Record<string, string> }) => {
			const index = h.workers.length;
			const worker = h.makeWorker!(index);
			h.workers.push(worker);
			h.spawnOptions.push(options);
			h.spawnCommands.push(command);
			h.onSpawn?.(worker, index);
			return worker;
		},
		// Identity capture shells out (PowerShell / ps); refuse it quickly so
		// no real process is ever queried for a fake pid.
		exec: (_command: string, options: unknown, callback?: (err: Error | null) => void) => {
			const cb = typeof options === "function" ? (options as (err: Error | null) => void) : callback;
			setImmediate(() => cb?.(new Error("exec disabled in engine-supervision test")));
			return new EventEmitter();
		},
	};
});

const realConsole = { log: console.log, warn: console.warn, error: console.error };
type ConsoleSpy = Mock<(...args: unknown[]) => void>;
let logSpy: ConsoleSpy;
let warnSpy: ConsoleSpy;
let errorSpy: ConsoleSpy;
const savedEnv = { ...process.env };

async function flush(rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i++) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

/** Real-time bounded wait (Date is faked; hrtime is not), robust to a loaded host. */
async function waitUntil(condition: () => boolean, budgetMs = 30_000): Promise<void> {
	const deadline = process.hrtime.bigint() + BigInt(budgetMs) * 1_000_000n;
	while (process.hrtime.bigint() < deadline) {
		if (condition()) return;
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
	throw new Error("condition not reached");
}

/** Advance fake time in 1 s slices, letting real immediates (worker replies, exits) run between slices. */
async function advance(ms: number): Promise<void> {
	let left = ms;
	while (left > 0) {
		const step = Math.min(1000, left);
		await vi.advanceTimersByTimeAsync(step);
		await flush();
		left -= step;
	}
}

/**
 * Steps fake time (1 s slices, real immediates between) until `condition`
 * holds, failing after `maxMs` of fake time. Used where the expected event
 * sits behind a jittered backoff: the bound is the backoff cap plus slack,
 * so the assertion still requires the event, just not at a guessed instant.
 */
async function advanceUntil(condition: () => boolean, maxMs: number): Promise<void> {
	let elapsed = 0;
	while (!condition()) {
		if (elapsed >= maxMs) throw new Error(`condition not reached within ${maxMs}ms of fake time`);
		await advance(1000);
		elapsed += 1000;
	}
}

/** Any single restart backoff is clamped to RESTART_MAX_DELAY_MS. */
const RESTART_BOUND_MS = RESTART_MAX_DELAY_MS + 2000;

/**
 * Reads the real worker until its LF-normalized sha256 equals the pin in
 * index.ts (an in-place attack from verify-gates restores the original bytes
 * before it ends), then freezes those bytes for this file's spawns.
 */
async function snapshotWorker(): Promise<void> {
	const read = h.realReadFileSync!;
	const indexSrc = String(read(join(__dirname, "..", "index.ts"), "utf8"));
	const pin = /const EXPECTED_PYTHON_WORKER_HASH = "([0-9a-f]{64})"/.exec(indexSrc)?.[1];
	if (!pin) throw new Error("worker hash pin not found in index.ts");
	const deadline = Date.now() + 60_000;
	for (;;) {
		const bytes = read(h.workerPath) as Buffer;
		const hash = createHash("sha256").update(bytes.toString("utf8").replace(/\r\n/g, "\n")).digest("hex");
		if (hash === pin) {
			h.workerSnapshot = Buffer.from(bytes);
			return;
		}
		if (Date.now() > deadline) throw new Error(`python/inference_worker.py never matched the pin ${pin} (stale pin?)`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

function worker(index: number): FakeWorker {
	return h.workers[index] as FakeWorker;
}

/** Imports a fresh copy of index.ts and waits for its first worker spawn and health check. */
async function boot(): Promise<void> {
	vi.resetModules();
	await import("../index");
	try {
		await waitUntil(() => h.workers.length >= 1);
	} catch {
		throw new Error(`worker never spawned; backend statuses: ${JSON.stringify(h.statuses)}`);
	}
	await flush(10);
}

/** What the renderer sees through the getBackendInfo IPC handler. */
async function backendStatus(): Promise<{ status: string; ready: boolean }> {
	const handler = h.ipcHandlers.get("omsat:getBackendInfo");
	if (!handler) throw new Error("backend info handler not registered");
	const event = { sender: { id: WINDOW_ID, isDestroyed: () => false } };
	return (await handler(event)) as { status: string; ready: boolean };
}

function wav(bytes = 2048): Uint8Array {
	const data = new Uint8Array(bytes);
	data.set([0x52, 0x49, 0x46, 0x46]); // "RIFF"
	return data;
}

function transcribe(): Promise<Record<string, unknown>> {
	const handler = h.ipcHandlers.get("omsat:transcribeAudio");
	if (!handler) throw new Error("transcribe handler not registered");
	const event = { sender: { id: WINDOW_ID, isDestroyed: () => false } };
	// #71 made the keep range required end to end.
	return handler(event, wav(), { keepFromS: 0, keepToS: null }) as Promise<Record<string, unknown>>;
}

/** Tracks settlement without awaiting (a parked request must not hang the test). */
function track<T>(promise: Promise<T>): { settled: boolean; value?: T } {
	const state: { settled: boolean; value?: T } = { settled: false };
	void promise.then((value) => {
		state.settled = true;
		state.value = value;
	});
	return state;
}

function mainLogPath(): string {
	return join(h.userData, "logs", "main.log");
}

/** Waits until every log line written so far has reached main.log. */
async function flushMainLog(): Promise<string> {
	const marker = `log-flush-marker-${Math.random().toString(36).slice(2)}`;
	console.log(marker);
	await waitUntil(() => existsSync(mainLogPath()) && readFileSync(mainLogPath(), "utf8").includes(marker));
	return readFileSync(mainLogPath(), "utf8");
}

function spyText(spy: ConsoleSpy): string {
	return spy.mock.calls.map((args) => args.map((a: unknown) => (typeof a === "string" ? a : JSON.stringify(a) ?? String(a))).join(" ")).join("\n");
}

beforeAll(async () => {
	await snapshotWorker();
}, 90_000);

beforeEach(() => {
	h.userData = mkdtempSync(join(tmpdir(), "omsat-engine-supervision-"));
	h.workers = [];
	h.spawnOptions = [];
	h.spawnCommands = [];
	h.onSpawn = null;
	h.ipcHandlers = new Map();
	h.statuses = [];
	h.makeWorker = (index) => new FakeWorker(index);
	// index.ts captures these as its pre-override console at import time.
	logSpy = vi.fn<(...args: unknown[]) => void>();
	warnSpy = vi.fn<(...args: unknown[]) => void>();
	errorSpy = vi.fn<(...args: unknown[]) => void>();
	console.log = logSpy;
	console.warn = warnSpy;
	console.error = errorSpy;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(async () => {
	vi.clearAllTimers();
	vi.useRealTimers();
	await flush(20);
	console.log = realConsole.log;
	console.warn = realConsole.warn;
	console.error = realConsole.error;
	for (const key of Object.keys(process.env)) {
		if (!(key in savedEnv)) delete process.env[key];
	}
	Object.assign(process.env, savedEnv);
	try {
		rmSync(h.userData, { recursive: true, force: true });
	} catch {
		/* a log handle may still be closing on Windows; the dir is in tmp */
	}
});

// Real index.ts boots per test and fake time is stepped in 1 s slices: allow
// well over the 5 s default on a loaded host (full-suite runs in parallel).
describe("engine supervision (issue #73)", { timeout: 120_000 }, () => {
	it("missed pings restart a hung worker", async () => {
		await boot();
		const w0 = worker(0);
		w0.ready();
		await flush();

		// One answered ping proves the read loop is alive.
		await advance(HEALTH_PING_INTERVAL_MS + 1000);
		expect(w0.signals).toEqual([]);
		expect((await backendStatus()).ready).toBe(true);
		// A hung worker that ignores the kill signal stays alive, so the
		// not-ready report below comes from the hung path itself, not from
		// the close handler.
		const realKill = w0.kill.bind(w0);
		w0.kill = (signal?: string | number): boolean => {
			w0.signals.push(signal);
			return true;
		};

		// The worker stops reading. One miss short of the threshold: no kill.
		w0.answerPings = false;
		await advance(HEALTH_PING_INTERVAL_MS * (MISSED_PONGS_BEFORE_HUNG - 1) + HEALTH_PING_TIMEOUT_MS);
		expect(w0.signals).toEqual([]);
		expect(h.workers).toHaveLength(1);

		// The threshold miss kills the tree; the close handler restarts it.
		await advance(HEALTH_PING_INTERVAL_MS);
		expect(w0.signals.length).toBeGreaterThan(0);
		// The app reports not-ready from the moment the hang is detected,
		// before the worker has exited and before any replacement is ready.
		expect(h.workers).toHaveLength(1);
		expect(w0.exited).toBe(false);
		expect((await backendStatus()).ready).toBe(false);
		realKill("SIGTERM");
		await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
		expect(h.workers).toHaveLength(2);
		// The replacement is not ready until it says so.
		expect((await backendStatus()).ready).toBe(false);
		worker(1).ready();
		await flush();
		expect((await backendStatus()).ready).toBe(true);
		expect(h.statuses.some((s) => /stopped responding/i.test(s.message))).toBe(true);
	});

	it("a superseded worker's late close does not clear a live replacement's readiness", async () => {
		await boot();
		const w0 = worker(0);
		w0.ready();
		await flush();
		// The old worker ignores the kill (a grandchild holding its stdio can
		// delay its close well past the restart).
		w0.kill = (signal?: string | number): boolean => {
			w0.signals.push(signal);
			return true;
		};
		const restart = h.ipcHandlers.get("omsat:restartBackend");
		if (!restart) throw new Error("restart handler not registered");
		const done = track(restart({ sender: { id: WINDOW_ID, isDestroyed: () => false } }) as Promise<unknown>);
		await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
		await advanceUntil(() => done.settled, RESTART_BOUND_MS);
		worker(1).ready();
		await flush();
		expect((await backendStatus()).ready).toBe(true);

		w0.exit(1); // the superseded worker finally closes
		await advance(1000);
		expect(w0.exited).toBe(true);
		const status = await backendStatus();
		expect(status.ready).toBe(true);
		expect(h.workers).toHaveLength(2); // and it did not trigger another restart
		// The replacement is still the active session: main routes a
		// transcription to it and the fake worker answers.
		const next = track(transcribe());
		await advance(1000);
		expect(next.settled).toBe(true);
		expect(next.value).toMatchObject({ text: "the lungs are clear" });
		expect(worker(1).audioIds).toHaveLength(1); // routed to the replacement
		expect(w0.audioIds).toHaveLength(0); // never to the superseded worker
	});

	it("overlapping restartBackend invocations share one restart and spawn one worker", async () => {
		await boot();
		const w0 = worker(0);
		w0.ready();
		await flush();
		const restart = h.ipcHandlers.get("omsat:restartBackend");
		if (!restart) throw new Error("restart handler not registered");
		const event = { sender: { id: WINDOW_ID, isDestroyed: () => false } };
		const restartLog = vi.spyOn(console, "log");
		const first = track(restart(event) as Promise<unknown>);
		const second = track(restart(event) as Promise<unknown>);
		await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
		await advanceUntil(() => first.settled && second.settled, RESTART_BOUND_MS);
		expect(first.value).toEqual({ success: true });
		expect(second.value).toEqual({ success: true });
		// Settle any straggler spawn before counting.
		await advance(RESTART_BOUND_MS);
		expect(h.workers).toHaveLength(2);
		// The second call joined the first instead of running its own
		// kill/respawn sequence.
		const runs = restartLog.mock.calls.filter((c) => /Manual backend restart requested/.test(String(c[0])));
		restartLog.mockRestore();
		expect(runs).toHaveLength(1);
		// The latch clears: a later restart runs again.
		const third = track(restart(event) as Promise<unknown>);
		await advanceUntil(() => h.workers.length >= 3, RESTART_BOUND_MS);
		await advanceUntil(() => third.settled, RESTART_BOUND_MS);
		expect(third.value).toEqual({ success: true });
		expect(h.workers).toHaveLength(3);
	});

	it("a restart whose new worker is refused reports failure, not success", async () => {
		await boot();
		worker(0).ready();
		await flush();
		const restart = h.ipcHandlers.get("omsat:restartBackend");
		if (!restart) throw new Error("restart handler not registered");
		const event = { sender: { id: WINDOW_ID, isDestroyed: () => false } };
		const pinned = h.workerSnapshot;
		h.workerSnapshot = Buffer.from("# tampered worker\n");
		try {
			const refused = track(restart(event) as Promise<unknown>);
			await advanceUntil(() => refused.settled, RESTART_BOUND_MS);
			// The old worker was stopped and the integrity check refused the new
			// one: the renderer must hear a failure, not "restart started".
			expect(refused.value).toMatchObject({ code: "INTERNAL_ERROR" });
			expect(h.workers).toHaveLength(1);
			expect((await backendStatus()).ready).toBe(false);
			expect(h.statuses.some((s) => s.status === "error")).toBe(true);
		} finally {
			h.workerSnapshot = pinned;
		}
		// The health check still runs: a worker started later by a
		// transcription is supervised and killed when it hangs.
		const pending = track(transcribe());
		await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
		const w1 = worker(1);
		w1.ready();
		await advanceUntil(() => pending.settled, RESTART_BOUND_MS);
		await advance(HEALTH_PING_INTERVAL_MS + 1000); // one answered ping ends warm-up
		w1.answerPings = false;
		await advance(HEALTH_PING_INTERVAL_MS * (MISSED_PONGS_BEFORE_HUNG + 1) + HEALTH_PING_TIMEOUT_MS);
		expect(w1.signals.length).toBeGreaterThan(0);
		// The latch cleared and nothing was left disabled: Retry restarts.
		const before = h.workers.length;
		const retried = track(restart(event) as Promise<unknown>);
		await advanceUntil(() => h.workers.length > before, RESTART_BOUND_MS);
		await advanceUntil(() => retried.settled, RESTART_BOUND_MS);
		expect(retried.value).toEqual({ success: true });
	});

	describe("a superseded worker's late error or close leaves the live replacement's state", () => {
		async function replacementLive(): Promise<FakeWorker> {
			await boot();
			const w0 = worker(0);
			w0.ready();
			await flush();
			w0.kill = (signal?: string | number): boolean => {
				w0.signals.push(signal);
				return true; // the process survives the kill
			};
			const restart = h.ipcHandlers.get("omsat:restartBackend");
			if (!restart) throw new Error("restart handler not registered");
			const done = track(restart({ sender: { id: WINDOW_ID, isDestroyed: () => false } }) as Promise<unknown>);
			await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
			await advanceUntil(() => done.settled, RESTART_BOUND_MS);
			worker(1).emitLine({ id: "worker-event", type: "event", payload: { kind: "ready", backend: "openvino" }, v: 1 });
			await flush();
			expect(await deviceText()).toContain("OpenVINO");
			expect((await backendStatus()).ready).toBe(true);
			return w0;
		}

		async function deviceText(): Promise<string> {
			const info = h.ipcHandlers.get("omsat:getBackendInfo");
			if (!info) throw new Error("backend info handler not registered");
			const result = (await info({ sender: { id: WINDOW_ID, isDestroyed: () => false } })) as { device: string };
			return result.device;
		}

		it("late error", async () => {
			const w0 = await replacementLive();
			w0.emit("error", new Error("EPERM kill failed"));
			await advance(1000);
			expect((await backendStatus()).ready).toBe(true);
			expect(await deviceText()).toContain("OpenVINO");
			expect(h.workers).toHaveLength(2);
		});

		it("late close", async () => {
			const w0 = await replacementLive();
			w0.exit(1);
			await advance(1000);
			expect((await backendStatus()).ready).toBe(true);
			expect(await deviceText()).toContain("OpenVINO");
			expect(h.workers).toHaveLength(2);
		});

		it("late non-retryable error event does not disable the replacement's restart", async () => {
			const w0 = await replacementLive();
			const statusesBefore = h.statuses.length;
			w0.emitLine({
				id: "worker-event",
				type: "event",
				payload: { kind: "backend-status", status: "error", message: "stale", error: "IMPORT_FAILED" },
				v: 1,
			});
			await flush();
			expect((await backendStatus()).ready).toBe(true);
			expect(h.statuses.slice(statusesBefore).some((s) => s.status === "error")).toBe(false);
			// The replacement still restarts when it crashes.
			worker(1).exit(1);
			await advanceUntil(() => h.workers.length >= 3, RESTART_BOUND_MS);
			expect(h.workers).toHaveLength(3);
		});

		it("late ready event does not mark a loading replacement ready", async () => {
			await boot();
			const w0 = worker(0);
			w0.ready();
			await flush();
			w0.kill = (signal?: string | number): boolean => {
				w0.signals.push(signal);
				return true;
			};
			const restart = h.ipcHandlers.get("omsat:restartBackend");
			if (!restart) throw new Error("restart handler not registered");
			track(restart({ sender: { id: WINDOW_ID, isDestroyed: () => false } }) as Promise<unknown>);
			await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
			await flush();
			expect((await backendStatus()).ready).toBe(false);
			w0.ready(); // the superseded worker flushes a stale ready
			await flush();
			expect((await backendStatus()).ready).toBe(false);
		});
	});

	it("silence before the first pong is warm-up, not a hang", async () => {
		await boot();
		const w0 = worker(0);
		w0.answerPings = false;
		w0.ready();
		await advance(HEALTH_PING_INTERVAL_MS * (MISSED_PONGS_BEFORE_HUNG + 2));
		expect(w0.signals).toEqual([]);
		expect(h.workers).toHaveLength(1);
	});

	it("a stalled stdin write releases its slot", async () => {
		await boot();
		const w0 = worker(0);
		w0.ready();
		await flush();
		// The worker stops reading stdin: every write reports backpressure and
		// nothing ever drains.
		w0.answerPings = false;
		w0.stdin.stalled = true;

		const first = track(transcribe());
		const second = track(transcribe());
		await flush();
		// Both in-flight slots are held by parked writes.
		expect(await transcribe()).toEqual({ error: "BUSY_TRY_LATER" });

		// Fact check for the issue's INFERENCE: the requests' own reader
		// timeouts (10 s and 20 s) fire, yet the slots stay held — the handler
		// is parked in the write, not awaiting the response.
		await advance(21_000);
		expect(first.settled).toBe(false);
		expect(second.settled).toBe(false);
		expect(await transcribe()).toEqual({ error: "BUSY_TRY_LATER" });

		// Past the drain bound: both requests fail, the worker is treated as
		// hung and killed, and the backoff path starts a replacement.
		await advance(STDIN_DRAIN_TIMEOUT_MS - 21_000 + 1000);
		expect(first.settled).toBe(true);
		expect(second.settled).toBe(true);
		expect(first.value).toHaveProperty("error");
		expect(second.value).toHaveProperty("error");
		expect(w0.signals.length).toBeGreaterThan(0);

		await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
		expect(h.workers).toHaveLength(2);
		const w1 = worker(1);
		w1.ready();
		await flush();
		const next = track(transcribe());
		await advance(1000);
		expect(next.settled).toBe(true);
		expect(next.value).toMatchObject({ text: "the lungs are clear" });
	});

	it("import failure is not retried", async () => {
		await boot();
		const w0 = worker(0);
		w0.emitLine({
			id: "worker-event",
			type: "event",
			payload: {
				kind: "backend-status",
				status: "error",
				message: "Missing 2 required package(s): numpy, scipy",
				error: "IMPORT_FAILED",
			},
			v: 1,
		});
		w0.exit(1);
		await advance(60_000);

		expect(h.workers).toHaveLength(1);
		const last = h.statuses[h.statuses.length - 1];
		expect(last.status).toBe("error");
		expect(last.message).toContain("numpy, scipy");
		expect(h.statuses.some((s) => /Recovering/.test(s.message))).toBe(false);
	});

	it("a crash after ready counts toward the limit", async () => {
		// Every worker reports ready, then dies before completing a request.
		h.onSpawn = (spawned) => {
			const w = spawned as FakeWorker;
			setImmediate(() => {
				w.ready();
				setImmediate(() => w.exit(3221225477));
			});
		};
		await boot();
		await advance(300_000);

		// The cap is read from the production status text ("(n/cap)"), not
		// restated here.
		const attempts = h.statuses
			.map((s) => /\((\d+)\/(\d+)\)/.exec(s.message))
			.filter((m): m is RegExpExecArray => m !== null);
		expect(attempts.length).toBeGreaterThan(0);
		const cap = Number(attempts[0][2]);
		expect(attempts.map((m) => Number(m[1]))).toEqual(Array.from({ length: cap }, (_, i) => i + 1));
		expect(h.workers).toHaveLength(1 + cap);
		const last = h.statuses[h.statuses.length - 1];
		expect(last.status).toBe("error");
		expect(last.message).toContain("Multiple recovery attempts failed");
	});

	it("the restart ladder resets after the stable period", async () => {
		await boot();
		const w0 = worker(0);
		w0.ready();
		w0.exit(1); // crash right after ready: attempt 1
		await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
		expect(h.workers).toHaveLength(2);
		expect(h.statuses.some((s) => s.message.includes("(1/5)"))).toBe(true);

		const w1 = worker(1);
		w1.ready();
		await advance(WORKER_STABLE_UPTIME_MS + 1000);
		h.statuses = [];
		w1.exit(1);
		await advanceUntil(() => h.statuses.some((s) => /\(\d+\/\d+\)/.test(s.message)), RESTART_BOUND_MS);
		// Reset by the stable period: this is attempt 1 again, not 2.
		expect(h.statuses.some((s) => s.message.includes("(1/5)"))).toBe(true);
		expect(h.statuses.some((s) => s.message.includes("(2/5)"))).toBe(false);
	});

	it("the restart ladder resets after a completed transcription", async () => {
		await boot();
		const w0 = worker(0);
		w0.ready();
		w0.exit(1);
		await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
		expect(h.workers).toHaveLength(2);

		const w1 = worker(1);
		w1.ready();
		await flush();
		const done = track(transcribe());
		await advance(1000);
		expect(done.value).toMatchObject({ text: "the lungs are clear" });
		h.statuses = [];
		w1.exit(1);
		await advanceUntil(() => h.statuses.some((s) => /\(\d+\/\d+\)/.test(s.message)), RESTART_BOUND_MS);
		expect(h.statuses.some((s) => s.message.includes("(1/5)"))).toBe(true);
		expect(h.statuses.some((s) => s.message.includes("(2/5)"))).toBe(false);
	});

	it("dropped envelopes never log payload text", async () => {
		const SECRET = "PATIENT-SECRET-7731";
		await boot();
		const w0 = worker(0);
		w0.ready();
		await flush();
		// A result that fails the transcription schema (unknown key) carries
		// transcript text: it must be dropped without logging that text.
		w0.audioReply = (id) => ({ id, type: "result", payload: { text: SECRET, extra: SECRET }, v: 1 });
		const pending = track(transcribe());
		await advance(1000);
		const requestId = w0.audioIds[0];
		expect(requestId).toBeTruthy();

		w0.emitLine(`{not json ${SECRET}`);
		w0.emitLine(JSON.stringify({ note: SECRET }));
		w0.emitLine({ id: "req-not-pending", type: "result", payload: { text: SECRET }, v: 1 });
		w0.emitLine({ id: "req-x", type: SECRET, payload: { text: SECRET }, v: 1 });
		w0.emitLine({ id: "worker-event", type: "event", payload: { kind: SECRET, text: SECRET }, v: 1 });
		await advance(11_000); // the dropped request times out
		expect(pending.settled).toBe(true);

		const log = await flushMainLog();
		expect(log).not.toContain(SECRET);
		expect(spyText(warnSpy)).not.toContain(SECRET);
		expect(spyText(errorSpy)).not.toContain(SECRET);
		expect(spyText(logSpy)).not.toContain(SECRET);
		// The drops are still visible, by reason and request id.
		const schemaLine = log.split("\n").find((l) => l.includes("schema-invalid-payload"));
		expect(schemaLine).toBeDefined();
		expect(schemaLine).toContain(requestId);
		for (const reason of ["not-json", "malformed-envelope", "unknown-id", "unknown-type"]) {
			expect(log).toContain(`(${reason})`);
		}
	});

	it("dropped envelopes never log payload text (reader detail, every drop site)", () => {
		const SECRET = "PATIENT-SECRET-4410";
		const drops: Array<[string, string]> = [];
		const reader = new ProtocolReader({ onDropped: (reason, detail) => drops.push([reason, detail]) });
		const pending = reader.createRequest({ timeoutMs: 60_000, validate: () => false });
		reader.feed(`{broken ${SECRET}\n`);
		reader.feed(`${JSON.stringify({ text: SECRET })}\n`);
		reader.feed(`${JSON.stringify({ id: "nobody", type: "result", payload: { text: SECRET }, v: 1 })}\n`);
		reader.feed(`${JSON.stringify({ id: pending.id, type: "result", payload: { text: SECRET }, v: 1 })}\n`);
		reader.feed(`${JSON.stringify({ id: "x", type: SECRET, v: 1 })}\n`);
		// An id that is neither main's generated format nor a worker pseudo-id
		// may carry content: it is reported by length only.
		const SECRET_ID = "PATIENT-SECRET-7731";
		reader.feed(`${JSON.stringify({ id: SECRET_ID, type: "result", payload: {}, v: 1 })}\n`);
		reader.feed(`${JSON.stringify({ id: "worker", type: "result", payload: {}, v: 1 })}\n`);
		clearTimeout(pending.timer);
		expect(drops.map(([reason]) => reason)).toEqual([
			"not-json",
			"malformed-envelope",
			"unknown-id",
			"schema-invalid-payload",
			"unknown-type",
			"unknown-id",
			"unknown-id",
		]);
		for (const [, detail] of drops) expect(detail).not.toContain(SECRET);
		expect(drops[3][1]).toContain(pending.id);
		expect(drops[5][1]).not.toContain(SECRET_ID);
		expect(drops[5][1]).toContain(`<${SECRET_ID.length}-char id>`);
		expect(drops[6][1]).toContain("id=worker");
	});

	it("worker environment is an allow-list", async () => {
		process.env.PYTHONPATH = "C:\\evil\\site";
		process.env.PYTHONHOME = "C:\\evil\\home";
		process.env.PYTHONSTARTUP = "C:\\evil\\startup.py";
		process.env.HF_HUB_OFFLINE = "0";
		process.env.TRANSFORMERS_OFFLINE = "0";
		process.env.HTTPS_PROXY = "http://proxy.invalid:8080";
		process.env.OMSAT_SPELL_CORRECT = "1";
		process.env.PYTHONNOUSERSITE = "0";
		await boot();

		const env = h.spawnOptions[0].env ?? {};
		// This boot resolves the dev/PATH interpreter ("python"): its user
		// site-packages (pip --user) must stay visible, and a parent value is
		// not forwarded either.
		expect(h.spawnCommands[0]).toBe(process.platform === "win32" ? "python" : "python3");
		expect(Object.keys(env).map((k) => k.toUpperCase())).not.toContain("PYTHONNOUSERSITE");
		const names = Object.keys(env).map((k) => k.toUpperCase());
		expect(names).not.toContain("PYTHONPATH");
		expect(names).not.toContain("PYTHONHOME");
		expect(names).not.toContain("PYTHONSTARTUP");
		expect(names).not.toContain("HTTPS_PROXY");
		expect(env.HF_HUB_OFFLINE).toBe("1");
		expect(env.TRANSFORMERS_OFFLINE).toBe("1");
		expect(env.OMSAT_SPELL_CORRECT).toBe("1");
		expect(env.PYTHONUNBUFFERED).toBe("1");
		expect(env.ELECTRON_USER_DATA_PATH).toBe(h.userData);
		// What the interpreter genuinely needs still arrives.
		expect(names).toContain("PATH");
		if (process.platform === "win32") expect(names).toContain("SYSTEMROOT");
	});

	it("PYTHONNOUSERSITE is forced only for the bundled runtime, and wins over the parent", () => {
		const bundled = "C:\\Program Files\\OMSAT\\resources\\python-runtime\\Scripts\\python.exe";
		const bundledPosix = "/opt/omsat/resources/python-runtime/bin/python3";
		expect(isBundledPythonRuntime(bundled)).toBe(true);
		expect(isBundledPythonRuntime(bundledPosix)).toBe(true);
		for (const dev of ["python", "python3", "C:\\Python311\\python.exe", "/usr/bin/python3"]) {
			expect(isBundledPythonRuntime(dev)).toBe(false);
			expect(bundledRuntimeEnv(dev)).toEqual({});
		}
		// Same composition index.ts uses: the explicit value replaces a parent "0".
		const withBundled = buildWorkerEnv({ PYTHONNOUSERSITE: "0" }, { ...bundledRuntimeEnv(bundled) });
		expect(withBundled.PYTHONNOUSERSITE).toBe("1");
		const withDev = buildWorkerEnv({ PYTHONNOUSERSITE: "0" }, { ...bundledRuntimeEnv("python") });
		expect(Object.keys(withDev)).not.toContain("PYTHONNOUSERSITE");
	});

	it("first launch reports no rotation failure", async () => {
		expect(existsSync(mainLogPath())).toBe(false);
		await boot();
		const log = await flushMainLog();
		expect(log.length).toBeGreaterThan(0);
		expect(spyText(errorSpy)).not.toContain("rotation failed");
	});

	it("a real rotation failure is still reported", async () => {
		const logDir = join(h.userData, "logs");
		mkdirSync(logDir, { recursive: true });
		writeFileSync(join(logDir, "main.log"), Buffer.alloc(10 * 1048576 + 1, 0x61));
		mkdirSync(join(logDir, "main.log.old")); // rename target is a directory: rename fails
		await boot();
		await flushMainLog();
		expect(spyText(errorSpy)).toContain("rotation failed");
	});
});

describe("pong tracker (issue #73)", () => {
	it("counts misses only after a pong, resets on pong and on a new session", () => {
		const tracker = createPongTracker(3);
		expect(tracker.miss(1)).toBe(false);
		expect(tracker.miss(1)).toBe(false);
		expect(tracker.miss(1)).toBe(false); // never answered: warm-up
		tracker.pong(1);
		expect(tracker.miss(1)).toBe(false);
		expect(tracker.miss(1)).toBe(false);
		tracker.pong(1);
		expect(tracker.miss(1)).toBe(false);
		expect(tracker.miss(1)).toBe(false);
		expect(tracker.miss(1)).toBe(true);
		expect(tracker.miss(2)).toBe(false); // new session starts clean
	});
});
