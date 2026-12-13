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
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, vi, type Mock } from "vitest";
import { RESTART_MAX_DELAY_MS } from "../worker-lifecycle";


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

export {
  WINDOW_ID, FakeWorker, h, logSpy, warnSpy, errorSpy,
  flush, advance, advanceUntil, RESTART_BOUND_MS, worker, boot,
  backendStatus, transcribe, track, mainLogPath, flushMainLog, spyText,
};
