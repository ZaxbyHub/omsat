/**
 * Worker lifecycle regression tests (issue #13).
 *
 * These drive the REAL exported functions from `worker-lifecycle.ts` with
 * injected OS dependencies — no mock-module theater: every assertion runs
 * production logic and would fail if the corresponding fix line were
 * reverted. Test titles containing the issue-named fragments are frozen
 * contract surfaces gated by repro/check C1-C3 (and the suite gate C4).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
 captureProcessIdentity,
 cleanupStaleWorker,
 computeCpuPercentage,
 computeRestartDelayMs,
 createLogEngine,
 createStartupLineBuffer,
 escalateKillTree,
 parsePidRecord,
 serializePidRecord,
 verifyPidIdentity,
 waitForExit,
 type LifecycleDeps,
} from '../worker-lifecycle';

// ---------------------------------------------------------------------------
// Helpers: deterministic fake OS
// ---------------------------------------------------------------------------

interface FakeProcess {
	pid: number;
	exe: string;
	startTime: string;
	alive: boolean;
	/** Process-group leader pid this fake belongs to (group-membership model). */
	pgid?: number;
}

function makeDeps(opts?: {
	platform?: NodeJS.Platform;
	processes?: Map<number, FakeProcess>;
	execResults?: Record<string, string>;
	files?: Map<string, string>;
	unlinked?: string[];
	execCalls?: string[];
	signals?: Array<{ pid: number; signal: number | string; group: boolean }>;
	scheduledDelays?: number[];
}): LifecycleDeps & {
	processes: Map<number, FakeProcess>;
	files: Map<string, string>;
	unlinked: string[];
	execCalls: string[];
	signals: Array<{ pid: number; signal: number | string; group: boolean }>;
	warnings: string[];
	infos: string[];
} {
	const processes = opts?.processes ?? new Map<number, FakeProcess>();
	const files = opts?.files ?? new Map<string, string>();
	const unlinked = opts?.unlinked ?? [];
	const execCalls = opts?.execCalls ?? [];
	const signals = opts?.signals ?? [];
	const warnings: string[] = [];
	const infos: string[] = [];
	return {
		platform: opts?.platform ?? 'linux',
		processes,
		files,
		unlinked,
		execCalls,
		signals,
		warnings,
		infos,
		async exec(command: string): Promise<string | null> {
			execCalls.push(command);
			const results = opts?.execResults ?? {};
			for (const key of Object.keys(results)) {
				if (command.includes(key)) return results[key] ?? null;
			}
			return null;
		},
		readTextFile(path: string): string | null {
			return files.get(path) ?? null;
		},
		fileExists(path: string): boolean {
			return files.has(path);
		},
		unlinkFile(path: string): void {
			unlinked.push(path);
			files.delete(path);
		},
		writeTextFile(path: string, data: string): void {
			files.set(path, data);
		},
		renameFile(from: string, to: string): void {
			const data = files.get(from);
			if (data === undefined) throw new Error(`rename source missing: ${from}`);
			files.delete(from);
			files.set(to, data);
		},
		killProcess(pid: number, signal: number | string): void {
			signals.push({ pid, signal, group: false });
			if (signal !== 0 && typeof signal === 'string') {
				const proc = processes.get(pid);
				if (!proc) throw new Error(`ESRCH ${pid}`);
				if (signal === 'SIGKILL') proc.alive = false;
			}
		},
		isProcessAlive(pid: number): boolean {
			return processes.get(pid)?.alive ?? false;
		},
		killProcessGroup(pid: number, signal: number | string): void {
			signals.push({ pid, signal, group: true });
			if (signal === 'SIGKILL') {
				// Model real group semantics: the signal reaches the leader AND
				// every member of the group (OpenVINO JIT children).
				for (const p of processes.values()) {
					if (p.pid === pid || p.pgid === pid) p.alive = false;
				}
			}
		},
		sleep: (ms: number) => {
			(opts?.scheduledDelays ?? []).push(ms);
			return Promise.resolve();
		},
		warn: (message: string) => warnings.push(message),
		info: (message: string) => infos.push(message),
	};
}

function proc(pid: number, exe: string, startTime: string, alive = true): FakeProcess {
	return { pid, exe, startTime, alive };
}

function groupMember(pid: number, pgid: number): FakeProcess {
	return { pid, exe: `jit-worker-${pid}`, startTime: '1', alive: true, pgid };
}

const PID_FILE = '/mock/userData/worker.pid';

// ---------------------------------------------------------------------------
// AC1: identity-guarded kill
// ---------------------------------------------------------------------------

describe('cleanupStaleWorker (pid identity guard)', () => {
	it('stale pid wrong identity never kills a recycled process (windows)', async () => {
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[4242, proc(4242, 'C:\\Windows\\System32\\notepad.exe', '2026-09-21T10:00:00.000Z')]]),
			// One PowerShell call captures image path + UTC creation date.
			execResults: {
				'Get-Process -Id 4242':
					'C:\\Windows\\System32\\notepad.exe\n2026-09-21T10:00:00.000Z',
			},
			files: new Map([
				// Recorded worker: python.exe at a different start time.
				[PID_FILE, serializePidRecord({ pid: 4242, start_time: '2026-09-20T08:00:00.000Z', exe: 'C:\\app\\python-runtime\\python.exe', session_token: 'prev-session' })],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(false);
		// The identity PROBE may call PowerShell, but no kill command may run.
		expect(deps.execCalls.filter((c) => c.includes('taskkill'))).toStrictEqual([]);
		expect(deps.signals.filter((s) => !s.group && s.signal !== 0)).toStrictEqual([]);
		expect(deps.unlinked).toStrictEqual([PID_FILE]);
		expect(deps.warnings.join('\n')).toMatch(/NOT killed/);
	});

	it('stale pid wrong identity never kills (posix exe mismatch)', async () => {
		const stat = Array.from({ length: 30 }, (_, i) => (i === 19 ? '999999999' : `${i}`)).join(' ');
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[777, proc(777, '/usr/bin/python3', '999999999')]]),
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 777, start_time: '999999999', exe: '/app/runtime/python3', session_token: 'prev-session' })],
				['/proc/777/stat', `777 (some comm name) ${stat}`],
				['/proc/777/cmdline', '/usr/bin/python3\0'],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(false);
		expect(deps.signals.filter((s) => !s.group && s.signal !== 0)).toStrictEqual([]);
		expect(deps.unlinked).toStrictEqual([PID_FILE]);
	});

	it('windows same-second creation delta is unverifiable and never kills', async () => {
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[500, proc(500, 'C:\\app\\python-runtime\\python.exe', '2026-09-21T10:00:00.000Z')]]),
			// Same exe, creation within 2s of the stored stamp → suspect reuse.
			execResults: {
				'Get-Process -Id 500':
					'C:\\app\\python-runtime\\python.exe\n2026-09-21T10:00:01.000Z',
			},
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 500, start_time: '2026-09-21T10:00:00.000Z', exe: 'C:\\app\\python-runtime\\python.exe', session_token: 'prev-session' })],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(false);
		expect(deps.execCalls.filter((c) => c.includes('taskkill'))).toStrictEqual([]);
		expect(deps.unlinked).toStrictEqual([PID_FILE]);
	});

	it('verified windows identity runs the tree kill via taskkill', async () => {
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[600, proc(600, 'C:\\app\\python-runtime\\python.exe', '2026-09-01T00:00:00.000Z')]]),
			execResults: {
				'Get-Process -Id 600':
					'C:\\app\\python-runtime\\python.exe\n2026-09-01T00:00:00.000Z',
				// taskkill success output must be recognized for the kill to count.
				'taskkill /F /T /PID 600': 'SUCCESS: The process with PID 600 (child of PID 1) has been terminated.',
			},
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 600, start_time: '2026-09-01T00:00:00.000Z', exe: 'C:\\app\\python-runtime\\python.exe', session_token: 'prev-session' })],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(true);
		expect(result.reason).toBe('taskkill');
		expect(deps.execCalls.join('\n')).toMatch(/taskkill \/F \/T \/PID 600/);
		// The PowerShell identity probe used the pinned UTC ISO-8601 shape.
		expect(deps.execCalls.filter((c) => c.includes('Get-Process')).length).toBeGreaterThan(0);
	});

	it('taskkill failure after verified identity reports no-kill and keeps the record for retry', async () => {
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[610, proc(610, 'C:\\app\\python-runtime\\python.exe', '2026-09-01T00:00:00.000Z')]]),
			execResults: {
				'Get-Process -Id 610':
					'C:\\app\\python-runtime\\python.exe\n2026-09-01T00:00:00.000Z',
				// No taskkill key: the exec stub returns null = command failure.
			},
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 610, start_time: '2026-09-01T00:00:00.000Z', exe: 'C:\\app\\python-runtime\\python.exe', session_token: 'prev-session' })],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(false);
		expect(result.reason).toBe('taskkill-failed');
		// The record stays so the next session can retry (or discard if dead).
		expect(deps.unlinked).toStrictEqual([]);
	});

	it('verified posix identity escalates direct term then group term then group kill', async () => {
		const stat = Array.from({ length: 30 }, (_, i) => (i === 19 ? '424242' : `${i}`)).join(' ');
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[800, proc(800, '/app/runtime/python3', '424242')]]),
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 800, start_time: '424242', exe: '/app/runtime/python3', session_token: 'prev-session' })],
				['/proc/800/stat', `800 (python3) ${stat}`],
				['/proc/800/cmdline', '/app/runtime/python3\0'],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(true);
		const kills = deps.signals.filter((s) => s.signal !== 0);
		// Direct SIGTERM first; then group TERM; then group KILL (child never dies).
		expect(kills[0]).toMatchObject({ pid: 800, signal: 'SIGTERM', group: false });
		expect(kills[1]).toMatchObject({ pid: 800, signal: 'SIGTERM', group: true });
		expect(kills[2]).toMatchObject({ pid: 800, signal: 'SIGKILL', group: true });
	});

	it('cleanup never kills a current-session pid record (session_token guard)', async () => {
		// Issue #37 F-006: a record stamped with THIS instance's token is never
		// a cross-session orphan — the restart window (a fresh record written
		// by this instance during a kill escalation) must survive the
		// follow-up cleanup of the SAME instance.
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[630, proc(630, 'C:\\app\\python-runtime\\python.exe', '2026-09-01T00:00:00.000Z')]]),
			// A FULLY verifiable identity plus a working taskkill: without the
			// session guard this record WOULD be killed — the guard is the only
			// thing standing between it and the kill path.
			execResults: {
				'Get-Process -Id 630':
					'C:\\app\\python-runtime\\python.exe\n2026-09-01T00:00:00.000Z',
				'taskkill /F /T /PID 630': 'SUCCESS: The process with PID 630 has been terminated.',
			},
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 630, start_time: '2026-09-01T00:00:00.000Z', exe: 'C:\\app\\python-runtime\\python.exe', session_token: 'this-session' })],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'this-session' });

		expect(result.killed).toBe(false);
		expect(result.reason).toBe('current-session');
		// No kill command, no signal, no identity probe (the guard runs BEFORE
		// verifyPidIdentity), and the record is RETAINED.
		expect(deps.execCalls).toStrictEqual([]);
		expect(deps.signals).toStrictEqual([]);
		expect(deps.unlinked).toStrictEqual([]);
	});

	it('cleanup still kills a previous-session record with a different session_token (base-parity guard)', async () => {
		// The twin of the guard test: identical setup, DIFFERENT token — the
		// startup cleanup of a legit previous-session worker must still kill.
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[631, proc(631, 'C:\\app\\python-runtime\\python.exe', '2026-09-01T00:00:00.000Z')]]),
			execResults: {
				'Get-Process -Id 631':
					'C:\\app\\python-runtime\\python.exe\n2026-09-01T00:00:00.000Z',
				'taskkill /F /T /PID 631': 'SUCCESS: The process with PID 631 has been terminated.',
			},
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 631, start_time: '2026-09-01T00:00:00.000Z', exe: 'C:\\app\\python-runtime\\python.exe', session_token: 'previous-session' })],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'this-session' });

		expect(result.killed).toBe(true);
		expect(result.reason).toBe('taskkill');
		expect(deps.execCalls.join('\n')).toMatch(/taskkill \/F \/T \/PID 631/);
	});
});

// ---------------------------------------------------------------------------
// AC2: detached spawn + group-kill order
// ---------------------------------------------------------------------------

describe('POSIX process groups', () => {
	it('unix spawn detached and group kill order (direct term, wait, direct kill, wait, group kill, final group kill)', async () => {
		// The process ignores everything, including the group SIGKILL — the
		// final POSIX stage (issue #36 F-009) re-fires the group signal.
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[900, proc(900, '/app/runtime/python3', '1')]]),
		});
		const signals: string[] = [];
		const signalChild = (signal: NodeJS.Signals): void => {
			signals.push(signal);
		};

		const verdict = await escalateKillTree({
			pid: 900,
			allowGroupKill: true,
			signalChild,
			waitForChildExit: async () => false, // worker ignores every signal
			deps,
		});

		// Stage order: direct SIGTERM → direct SIGKILL → group SIGKILL →
		// final-stage group SIGKILL (issue #36).
		expect(signals).toStrictEqual(['SIGTERM', 'SIGKILL']);
		const group = deps.signals.filter((s) => s.group);
		expect(group).toHaveLength(2);
		expect(group[0]).toMatchObject({ pid: 900, signal: 'SIGKILL', group: true });
		expect(group[1]).toMatchObject({ pid: 900, signal: 'SIGKILL', group: true });
		expect(deps.signals.filter((s) => s.signal === 'SIGTERM' && s.group)).toStrictEqual([]);
		expect(verdict).toBe('survived');
	});

	it('POSIX final escalation keeps record for survivor', async () => {
		// Issue #36 AC8: a worker that survives SIGTERM, direct SIGKILL AND the
		// stage-3 group SIGKILL gets the FINAL POSIX stage (group re-fire when
		// the spawn was detached), and the survival verdict is what tells
		// killWorkerTree to KEEP the pid record for the next session's retry
		// (worker-lifecycle keep-for-retry contract).
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[950, proc(950, '/app/runtime/python3', '1')]]),
		});
		const signals: string[] = [];
		const signalChild = (signal: NodeJS.Signals): void => {
			signals.push(signal);
		};

		const verdict = await escalateKillTree({
			pid: 950,
			allowGroupKill: true,
			signalChild,
			waitForChildExit: async () => false, // survives every bounded wait
			deps,
		});

		const groupKills = deps.signals.filter((s) => s.group && s.signal === 'SIGKILL');
		expect(groupKills.length).toBeGreaterThanOrEqual(2);
		expect(verdict).toBe('survived');
		// The record decision keyed on this verdict KEEPS the pid record for a
		// live worker; that half is pinned by worker-state.test.ts's
		// retainOrReleasePidRecord scenarios (the fake OS here cannot model an
		// uninterruptible survivor — its group kill flips the alive flag).
	});

	it('POSIX final stage terminates a stubborn non-group worker and reports it', async () => {
		// allowGroupKill false (non-detached POSIX spawn): stages are
		// direct-only; the worker IGNORES the stage-2 SIGKILL and dies only on
		// the FINAL-stage re-fire — so this test genuinely reaches the final
		// block (deleting it flips the verdict to survived and fails here).
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[960, proc(960, '/app/runtime/python3', '1')]]),
		});
		const signals: string[] = [];
		let killCount = 0;
		const signalChild = (signal: NodeJS.Signals): void => {
			signals.push(signal);
			if (signal === 'SIGKILL') {
				killCount++;
				if (killCount === 2) {
					// Only the FINAL direct SIGKILL lands: mark the process dead
					// so the next waitForChildExit reports the exit event.
					const target = deps.processes.get(960);
					if (target) target.alive = false;
				}
			}
		};
		let waits = 0;
		const waitForChildExit = async (): Promise<boolean> => {
			waits++;
			const target = deps.processes.get(960);
			return target ? !target.alive : false;
		};

		const verdict = await escalateKillTree({
			pid: 960,
			allowGroupKill: false,
			signalChild,
			waitForChildExit,
			deps,
		});

		// Reached the final stage: SIGTERM, stage-2 SIGKILL, final SIGKILL —
		// and the verdict came from the exit-event wait (>= 3 waits), never a
		// liveness poll.
		expect(signals).toStrictEqual(['SIGTERM', 'SIGKILL', 'SIGKILL']);
		expect(waits).toBeGreaterThanOrEqual(3);
		expect(verdict).toBe('terminated');
		expect(deps.signals.filter((s) => s.signal === 'SIGKILL' && s.group)).toStrictEqual([]);
	});

	it('windows verdict is survived while the worker lives (taskkill fallback gate)', async () => {
		// The never-waited path: on win32 there is no POSIX final stage; the
		// verdict comes from the final liveness poll. index.ts runs the
		// taskkill /F /T fallback ONLY on survived — deleting the poll would
		// return undefined and silently disable the only tree-correct kill.
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[970, proc(970, '/app/runtime/python.exe', '1')]]),
		});
		const signalChild = (signal: NodeJS.Signals): void => {
			signals.push(signal);
		};
		const signals: string[] = [];

		const verdict = await escalateKillTree({
			pid: 970,
			allowGroupKill: false,
			signalChild,
			waitForChildExit: async () => false, // worker survives every wait
			deps,
		});

		expect(verdict).toBe('survived');
		// No group signal and no POSIX final stage on Windows.
		expect(deps.signals.filter((s) => s.group)).toStrictEqual([]);
		expect(signals).toStrictEqual(['SIGTERM', 'SIGKILL']);
	});

	it('windows verdict is terminated once the child exits (no poll override)', async () => {
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[971, proc(971, '/app/runtime/python.exe', '1')]]),
		});
		const signalChild = (signal: NodeJS.Signals): void => {
			if (signal === 'SIGTERM') {
				const target = deps.processes.get(971);
				if (target) target.alive = false;
			}
		};

		const verdict = await escalateKillTree({
			pid: 971,
			allowGroupKill: false,
			signalChild,
			waitForChildExit: async () => {
				const target = deps.processes.get(971);
				return target ? !target.alive : false;
			},
			deps,
		});

		// Exit-event proof wins; a poll never overrides it.
		expect(verdict).toBe('terminated');
	});
	it('group kill is guarded: never signalled when the spawn was not detached', async () => {
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[901, proc(901, 'python.exe', '1')]]),
		});
		const signalChild = (): void => {};

		await escalateKillTree({
			pid: 901,
			allowGroupKill: false, // spawn was not detached (Windows path)
			signalChild,
			waitForChildExit: async () => false,
			deps,
		});

		expect(deps.signals.filter((s) => s.group)).toStrictEqual([]);
	});

	it('early exit stops the escalation at stage 1 (no kill storms)', async () => {
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[902, proc(902, 'python3', '1')]]),
		});
		const signals: string[] = [];

		await escalateKillTree({
			pid: 902,
			allowGroupKill: true,
			// Simulate the worker dying on SIGTERM: the first direct signal ends it.
			signalChild: (signal) => {
				signals.push(signal);
				if (signal === 'SIGTERM') {
					const p = deps.processes.get(902);
					if (p) p.alive = false;
				}
			},
			waitForChildExit: async () => !deps.isProcessAlive(902),
			deps,
		});

		expect(signals).toStrictEqual(['SIGTERM']);
		expect(deps.signals.filter((s) => s.group)).toStrictEqual([]);
	});

	it('index.ts spawns detached exactly on non-Windows platforms (wiring guard)', () => {
		const source = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8');
		expect(source).toMatch(/const posixDetached = process\.platform !== "win32";/);
		expect(source).toMatch(/detached: posixDetached/);
		expect(source).toMatch(/allowGroupKill: lastWorkerGroupKillAllowed/);
	});
});

// ---------------------------------------------------------------------------
// AC3: worker.pid JSON schema + unknown-identity cleanup
// ---------------------------------------------------------------------------

describe('worker pid file record', () => {
	it('pid file schema round-trips pid, start_time, exe and rejects everything else', () => {
		const record = { pid: 1234, start_time: '2026-09-21T10:00:00.000Z', exe: 'C:\\app\\python.exe', session_token: 'session-a' };
		expect(parsePidRecord(serializePidRecord(record))).toStrictEqual(record);

		// Legacy bare-pid file (pre-upgrade) and garbage are NOT the schema.
		expect(parsePidRecord('4242')).toBeNull();
		expect(parsePidRecord('')).toBeNull();
		expect(parsePidRecord('{"pid": "4242"}')).toBeNull();
		expect(parsePidRecord('{"pid": 0, "start_time": "x", "exe": "y"}')).toBeNull();
		expect(parsePidRecord('{"pid": -1, "start_time": "x", "exe": "y"}')).toBeNull();
		expect(parsePidRecord('{"pid": 1, "start_time": "", "exe": "y"}')).toBeNull();
		expect(parsePidRecord('{"pid": 1, "start_time": "x", "exe": ""}')).toBeNull();
		// Pre-token record (issue #37 F-006): all base fields valid but the
		// session token missing — fails parse, so the cleanup path deletes it
		// without killing (fail-safe: never kill an unverifiable owner).
		expect(parsePidRecord('{"pid": 1, "start_time": "x", "exe": "y"}')).toBeNull();
		expect(parsePidRecord('{"pid": 1, "start_time": "x", "exe": "y", "session_token": ""}')).toBeNull();
		expect(parsePidRecord('not json at all')).toBeNull();
	});

	it('unparseable or legacy record: file deleted, no kill, warning logged', async () => {
		for (const raw of ['4242', 'garbage{', '']) {
			const deps = makeDeps({
				platform: 'linux',
				processes: new Map([[4242, proc(4242, 'python3', '1')]]),
				files: new Map([[PID_FILE, raw]]),
			});
			const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });
			expect(result.killed).toBe(false);
			expect(deps.unlinked).toStrictEqual([PID_FILE]);
			expect(deps.warnings.join('\n')).toMatch(/NOT killed/);
		}
	});

	it('unreadable process metadata is unverifiable: no kill, file removed', async () => {
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[810, proc(810, '/app/runtime/python3', '424242')]]),
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 810, start_time: '424242', exe: '/app/runtime/python3', session_token: 'prev-session' })],
				// /proc files deliberately absent → identity unreadable.
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(false);
		expect(deps.signals.filter((s) => !s.group && s.signal !== 0)).toStrictEqual([]);
		expect(deps.unlinked).toStrictEqual([PID_FILE]);
	});

	it('darwin identity captures command token and lstart in one wall-clock domain', async () => {
		const deps = makeDeps({
			platform: 'darwin',
			processes: new Map([[700, proc(700, '/app/runtime/python3', 'Sun Sep 20 10:00:00 2026')]]),
			execResults: {
				'ps -o command= -p 700': '/app/runtime/python3 -u worker.py',
				'ps -o lstart= -p 700': 'Sun Sep 20 10:00:00 2026',
			},
		});
		const identity = await captureProcessIdentity(700, deps);
		expect(identity).toStrictEqual({
			exe: '/app/runtime/python3',
			startTime: 'Sun Sep 20 10:00:00 2026',
		});

		const verified = await verifyPidIdentity(
			{ pid: 700, start_time: 'Sun Sep 20 10:00:00 2026', exe: '/app/runtime/python3', session_token: 'prev-session' },
			deps,
		);
		expect(verified).toBe('verified');
	});

	it('linux stat parser survives comm containing spaces and parens', async () => {
		const statBody = Array.from({ length: 30 }, (_, i) => (i === 19 ? '987654' : `f${i}`)).join(' ');
		const deps = makeDeps({
			platform: 'linux',
			files: new Map([
				// comm is "(weird (comm) name)" — the parser must anchor on the LAST ')'.
				['/proc/950/stat', `950 (weird (comm) name) ${statBody}`],
				['/proc/950/cmdline', '/app/runtime/python3\0'],
			]),
			processes: new Map([[950, proc(950, '/app/runtime/python3', '987654')]]),
		});
		const identity = await captureProcessIdentity(950, deps);
		expect(identity.startTime).toBe('987654');
		expect(await verifyPidIdentity({ pid: 950, start_time: '987654', exe: '/app/runtime/python3', session_token: 'prev-session' }, deps)).toBe('verified');
	});
});

// ---------------------------------------------------------------------------
// AC4 suite-covered behaviors
// ---------------------------------------------------------------------------

describe('restart backoff', () => {
	it('restart backoff has jitter and cap (bounded, phase-breaking, never zero)', () => {
		for (let attempt = 0; attempt < 12; attempt++) {
			for (const rng of [() => 0, () => 0.5, () => 0.999999]) {
				const delay = computeRestartDelayMs(attempt, rng);
				expect(delay).toBeGreaterThanOrEqual(1);
				expect(delay).toBeLessThanOrEqual(16000);
			}
		}
		// Jitter actually moves the delay (not deterministic): low vs high rng.
		const low = computeRestartDelayMs(0, () => 0);
		const high = computeRestartDelayMs(0, () => 0.999999);
		expect(low).toBeLessThan(high);
		// Base schedule shape: attempt 0 centers on 1000ms, attempt >= 4 caps at 16000ms.
		expect(computeRestartDelayMs(0, () => 0.5)).toBe(1000);
		expect(computeRestartDelayMs(1, () => 0.5)).toBe(2000);
		expect(computeRestartDelayMs(4, () => 0.5)).toBe(16000);
		expect(computeRestartDelayMs(10, () => 0.5)).toBe(16000);
	});
});

describe('process metrics', () => {
	it('cpu metrics use cpuusage not loadavg (idle 0%, busy scales by core capacity)', () => {
		// Idle process over a 30s window on 8 cores → 0%.
		expect(computeCpuPercentage(0, 30000, 8)).toBe(0);
		// One full core busy for the whole window on 8 cores = 12.5% (>10 threshold).
		expect(computeCpuPercentage(30_000_000, 30000, 8)).toBeCloseTo(12.5);
		// Half a core on 4 cores = 12.5%; whole process on 1 core = 100%.
		expect(computeCpuPercentage(15_000_000, 30000, 4)).toBeCloseTo(12.5);
		expect(computeCpuPercentage(30_000_000, 30000, 1)).toBe(100);
		// Degenerate windows never divide by zero.
		expect(computeCpuPercentage(1000, 0, 8)).toBe(0);
		expect(computeCpuPercentage(1000, 30000, 0)).toBe(0);

		// Wiring guard: the os import no longer carries loadavg and metrics
		// come from process.cpuUsage() deltas.
		const source = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8');
		expect(source).toMatch(/import \{ cpus, freemem, totalmem \} from "node:os";/);
		expect(source).toMatch(/process\.cpuUsage\(\)/);
	});
});

describe('probe reaping', () => {
	it('probe timeout awaits child exit instead of resolving immediately', async () => {
		const closeHandlers: Array<() => void> = [];
		const fakeChild = {
			pid: 4321,
			kill: () => true,
			once(event: string, listener: () => void) {
				if (event === 'close') closeHandlers.push(listener);
				return this;
			},
		} as never;

		const pending = waitForExit(fakeChild, 2000);
		let settled = false;
		void pending.then(() => {
			settled = true;
		});

		// The close event (not the timer) is what resolves the wait.
		await new Promise((r) => setTimeout(r, 5));
		for (const handler of closeHandlers) handler();
		const exited = await pending;
		expect(exited).toBe(true);
		expect(settled).toBe(true);
	});

	it('waitForExit times out when the child never exits', async () => {
		const fakeChild = {
			pid: 4322,
			kill: () => true,
			once: () => undefined,
		} as never;
		const exited = await waitForExit(fakeChild, 10);
		expect(exited).toBe(false);
	});
});

describe('windows identity probe (real API contract)', () => {
	it('identity probe command uses the real Get-Process StartTime property, not the CIM CreationDate name', () => {
		// Executed falsification: Get-Process objects expose StartTime;
		// CreationDate exists only on the CIM/WMI Win32_Process object, so a
		// command built on $p.CreationDate throws and the probe fails closed
		// forever (caught by the final critic's live probe on Windows).
		const source = readFileSync(fileURLToPath(new URL('../worker-lifecycle.ts', import.meta.url)), 'utf8');
		const commandLine = source
			.split('\n')
			.find((l) => l.includes('powershell -NoProfile'));
		expect(commandLine).toBeDefined();
		expect(commandLine).toMatch(/\$p\.StartTime\.ToUniversalTime\(\)\.ToString\('o'\)/);
		// The EXECUTED command must not reference the CIM-only property name
		// (comments elsewhere may explain why it is wrong).
		expect(commandLine).not.toMatch(/CreationDate/);
	});

	it.skipIf(process.platform !== 'win32')('captureProcessIdentity reads a REAL live process on Windows end to end', async () => {
		const { execSync: realExec } = require('node:child_process') as typeof import('node:child_process');
		const realDeps: LifecycleDeps = {
			platform: 'win32',
			exec: async (command) => {
				try {
					return realExec(command, { windowsHide: true, stdio: 'pipe' }).toString().trim();
				} catch {
					return null;
				}
			},
			readTextFile: () => null,
			fileExists: () => false,
			unlinkFile: () => {},
			writeTextFile: () => {},
			renameFile: () => {},
			killProcess: () => {},
			isProcessAlive: () => true,
			killProcessGroup: () => {},
			sleep: async () => {},
			warn: () => {},
			info: () => {},
		};
		const identity = await captureProcessIdentity(process.pid, realDeps);
		expect(identity.exe).toBeTruthy(); // this test process's own image path
		expect(identity.startTime).not.toBeNull();
		expect(Number.isFinite(Date.parse(identity.startTime as string))).toBe(true); // UTC ISO-8601
		// The captured identity verifies against itself through the real probe.
		const verdict = await verifyPidIdentity(
			{ pid: process.pid, start_time: identity.startTime as string, exe: identity.exe as string, session_token: 'live-session' },
			realDeps,
		);
		expect(verdict).toBe('verified');
	});
});

describe('bounded log engine', () => {
	it('drains in batches, preserves FIFO order, drops oldest past the bound with a synchronous rate-limited report', async () => {
		const writes: string[] = [];
		let ticks = 0;
		const syncErrors: string[] = [];
		const engine = createLogEngine({
			append: async (line) => {
				writes.push(line);
			},
			scheduleTick: (fn) => {
				ticks += 1;
				fn();
			},
			syncError: (msg) => syncErrors.push(msg),
			maxEntries: 10,
			batchSize: 4,
			dropReportInterval: 3,
		});

		// 25 enqueues against a 10-entry bound with an interleaved drain:
		// line-0 is spliced into the first batch before the bound applies,
		// lines 1-14 are dropped oldest-first, lines 15-24 survive in order.
		for (let i = 0; i < 25; i++) engine.enqueue(`line-${i}\n`);
		await new Promise((r) => setTimeout(r, 10));

		expect(engine.pendingCount()).toBe(0);
		const written = writes.join('');
		expect(written).toMatch(/line-0\n/);
		expect(written).toMatch(/line-15\n/);
		for (const dropped of [1, 7, 14]) {
			expect(written).not.toMatch(new RegExp(`line-${dropped}\\n`));
		}
		expect(written.indexOf('line-15')).toBeLessThan(written.indexOf('line-24'));
		expect(engine.droppedCount()).toBe(14);
		// Reports are synchronous (not queued) and rate-limited: drops at
		// 1, 4, 7, 10, 13 → 5 reports for 14 drops.
		expect(syncErrors.length).toBe(5);
		expect(syncErrors[0]).toMatch(/Dropped 1 log line/);
		expect(ticks).toBeGreaterThan(0);
	});

	it('append failures surface synchronously once per burst and never throw', async () => {
		const syncErrors: string[] = [];
		const engine = createLogEngine({
			append: async () => {
				throw new Error('disk full');
			},
			scheduleTick: (fn) => fn(),
			syncError: (msg) => syncErrors.push(msg),
			batchSize: 2,
		});
		engine.enqueue('a\n');
		engine.enqueue('b\n');
		await new Promise((r) => setTimeout(r, 10));
		// Issue #41 F-010: a failed batch is RETAINED for retry (capped at 3
		// consecutive attempts per drain), not silently lost — so the two
		// enqueued lines stay pending instead of draining to 0.
		expect(engine.pendingCount()).toBe(2);
		expect(syncErrors.join('\n')).toMatch(/disk full/);
	});
});

describe('startup stdout diagnostics buffer', () => {
	it('keeps only non-envelope lines, last-N, in order, for the timeout report', () => {
		const buffer = createStartupLineBuffer(3);
		buffer.add('{"kind":"result","text":"PHI"}'); // envelope — never stored
		buffer.add('DIAG warmup start');
		buffer.add('{"kind":"ready"}');
		buffer.add('banner line 1');
		buffer.add('banner line 2');
		expect(buffer.lines()).toStrictEqual(['DIAG warmup start', 'banner line 1', 'banner line 2']);
		expect(buffer.text()).toBe('DIAG warmup start\nbanner line 1\nbanner line 2');
	});

	it('max=0 keeps nothing (degenerate bound is safe)', () => {
		const buffer = createStartupLineBuffer(0);
		buffer.add('line');
		expect(buffer.lines()).toStrictEqual([]);
		expect(buffer.text()).toBe('');
	});
});

// ---------------------------------------------------------------------------
// swarm-pr-review follow-up coverage (PR #29 review, findings TC-2..TC-11)
// ---------------------------------------------------------------------------

describe('cleanup failure accounting (review follow-ups)', () => {
	it('worker dying between identity verification and the signal reports no-kill and keeps the record', async () => {
		const stat = Array.from({ length: 30 }, (_, i) => (i === 19 ? '777777' : `${i}`)).join(' ');
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[820, proc(820, '/app/runtime/python3', '777777')]]),
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 820, start_time: '777777', exe: '/app/runtime/python3', session_token: 'prev-session' })],
				['/proc/820/stat', `820 (python3) ${stat}`],
				['/proc/820/cmdline', '/app/runtime/python3\0'],
			]),
		});
		// The verified process exits in the TOCTOU window: SIGTERM hits a corpse.
		deps.killProcess = (pid, signal) => {
			deps.signals.push({ pid, signal, group: false });
			if (signal === 'SIGTERM') throw new Error('ESRCH: no such process');
		};

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(false);
		expect(result.reason).toBe('died before signal');
		// Record kept: harmless either way, but the code must not have deleted it.
		expect(deps.unlinked).toStrictEqual([]);
	});

	it('worker surviving the full POSIX group escalation reports no-kill and keeps the record', async () => {
		const stat = Array.from({ length: 30 }, (_, i) => (i === 19 ? '888888' : `${i}`)).join(' ');
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[830, proc(830, '/app/runtime/python3', '888888')]]),
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 830, start_time: '888888', exe: '/app/runtime/python3', session_token: 'prev-session' })],
				['/proc/830/stat', `830 (python3) ${stat}`],
				['/proc/830/cmdline', '/app/runtime/python3\0'],
			]),
		});
		// An unkillable (uninterruptible-I/O) worker ignores every signal.
		deps.killProcessGroup = (pid, signal) => {
			deps.signals.push({ pid, signal, group: true });
		};

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(false);
		expect(result.reason).toBe('survived-escalation');
		expect(deps.unlinked).toStrictEqual([]);
		expect(deps.warnings.join('\n')).toMatch(/survived full kill escalation/);
	});

	it('malformed PowerShell output (fewer than 2 lines) is unverifiable: no kill', async () => {
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[620, proc(620, 'C:\\app\\python.exe', '2026-09-01T00:00:00.000Z')]]),
			// Probe returns only the creation line (Path empty/filtered out).
			execResults: { 'Get-Process -Id 620': '2026-09-01T00:00:00.000Z' },
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 620, start_time: '2026-09-01T00:00:00.000Z', exe: 'C:\\app\\python.exe', session_token: 'prev-session' })],
			]),
		});

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(false);
		expect(deps.execCalls.filter((c) => c.includes('taskkill'))).toStrictEqual([]);
		expect(deps.unlinked).toStrictEqual([PID_FILE]);
	});

	it('malformed /proc stat (missing close paren, or too few fields) is unverifiable: no kill', async () => {
		for (const statBody of ['840 (truncated', `840 (python3) ${Array.from({ length: 10 }, (_, i) => `${i}`).join(' ')}`]) {
			const deps = makeDeps({
				platform: 'linux',
				processes: new Map([[840, proc(840, '/app/runtime/python3', '999999')]]),
				files: new Map([
					[PID_FILE, serializePidRecord({ pid: 840, start_time: '999999', exe: '/app/runtime/python3', session_token: 'prev-session' })],
					['/proc/840/stat', statBody],
					['/proc/840/cmdline', '/app/runtime/python3\0'],
				]),
			});

			const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

			expect(result.killed).toBe(false);
			expect(deps.signals.filter((s) => !s.group && s.signal !== 0)).toStrictEqual([]);
			expect(deps.unlinked).toStrictEqual([PID_FILE]);
		}
	});
});

describe('schema and metric edges (review follow-ups)', () => {
	it('parsePidRecord rejects JSON arrays (typeof object quirk)', () => {
		expect(parsePidRecord('[1,2]')).toBeNull();
		expect(parsePidRecord('[]')).toBeNull();
	});

	it('cpu percentage covers single-core partial utilization', () => {
		expect(computeCpuPercentage(15_000_000, 30000, 1)).toBeCloseTo(50);
	});
});

describe('group-kill fidelity (review follow-ups)', () => {
	it('the group SIGKILL stage reaps group members, not just the leader', async () => {
		const leader = proc(900, '/app/runtime/python3', '1');
		leader.pgid = 900;
		const jitChild = groupMember(901, 900);
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([
				[900, leader],
				[901, jitChild],
			]),
		});
		const signals: string[] = [];

		await escalateKillTree({
			pid: 900,
			allowGroupKill: true,
			signalChild: (signal) => signals.push(signal),
			waitForChildExit: async () => !deps.isProcessAlive(900),
			deps,
		});

		// Leader survived TERM and direct KILL in the fake; the group stage
		// must reap BOTH the leader and the JIT group member.
		expect(leader.alive).toBe(false);
		expect(jitChild.alive).toBe(false);
		expect(deps.warnings.join('\n')).not.toMatch(/survived full kill escalation/);
	});
});

describe('waitForExit double-event (review follow-ups)', () => {
	it('resolves exactly once when close and error both fire', async () => {
		const handlers: Record<string, Array<() => void>> = { close: [], error: [] };
		const fakeChild = {
			pid: 4330,
			kill: () => true,
			once(event: string, listener: () => void) {
				handlers[event]?.push(listener);
				return undefined;
			},
		} as never;

		const pending = waitForExit(fakeChild, 5000);
		handlers.close.forEach((h) => h());
		handlers.error.forEach((h) => h()); // second event must be a no-op
		await expect(pending).resolves.toBe(true);
	});
});

describe('log engine recovery (review follow-ups)', () => {
	it('retains the failed batch and writes it first once writes recover', async () => {
		const writes: string[] = [];
		let failNext = true;
		const engine = createLogEngine({
			append: async (line) => {
				if (failNext) throw new Error('transient');
				writes.push(line);
			},
			scheduleTick: (fn) => fn(),
			syncError: () => {},
			batchSize: 2,
		});

		engine.enqueue('lost\n');
		await new Promise((r) => setTimeout(r, 5));
		failNext = false;
		engine.enqueue('recovered\n');
		await new Promise((r) => setTimeout(r, 5));

		// Issue #41 F-010: the failed batch is re-enqueued at the head, so the
		// recovery drain writes it FIRST, in original order. batchSize 2
		// splices both retained lines into one joined append segment.
		expect(writes).toStrictEqual(['lost\nrecovered\n']);
		expect(engine.pendingCount()).toBe(0);
	});
});


describe('PID-recycling guard (final-critic CS-1)', () => {
	it('cross-session escalation stops before group signals when the target identity changes mid-kill', async () => {
		const originalStart = '555555';
		const recycledStart = '999999';
		let currentStart = originalStart;
		const stat = () =>
			`850 (python3) ${Array.from({ length: 30 }, (_, i) => (i === 19 ? currentStart : `${i}`)).join(' ')}`;
		const deps = makeDeps({
			platform: 'linux',
			// The ORIGINAL worker; its PID gets recycled mid-escalation.
			processes: new Map([[850, proc(850, '/app/runtime/python3', originalStart)]]),
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 850, start_time: originalStart, exe: '/app/runtime/python3', session_token: 'prev-session' })],
				['/proc/850/stat', stat()],
				['/proc/850/cmdline', '/app/runtime/python3'],
			]),
		});
		// The /proc reader must reflect the LIVE machine state (stat() is
		// dynamic), not the snapshot taken at makeDeps construction.
		deps.readTextFile = (path: string) =>
			path === '/proc/850/stat' ? stat() : (deps.files.get(path) ?? null);
		// Simulate the worker dying and its PID being recycled: after the
		// direct SIGTERM, /proc/<pid> describes a DIFFERENT live process.
		deps.killProcess = (pid, signal) => {
			deps.signals.push({ pid, signal, group: false });
			if (signal === 'SIGTERM') currentStart = recycledStart;
		};

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		// Escalation must stop BEFORE any group signal hits the recycled PID.
		expect(result.killed).toBe(true);
		expect(result.reason).toBe('exited-during-escalation');
		expect(deps.signals.filter((s) => s.group)).toStrictEqual([]);
	});

	it('group SIGKILL throw + exit reports exited-during-escalation, not an undelivered sigkill', async () => {
		const start = '666666';
		const stat = Array.from({ length: 30 }, (_, i) => (i === 19 ? start : `${i}`)).join(' ');
		const deps = makeDeps({
			platform: 'linux',
			processes: new Map([[860, proc(860, '/app/runtime/python3', start)]]),
			files: new Map([
				[PID_FILE, serializePidRecord({ pid: 860, start_time: start, exe: '/app/runtime/python3', session_token: 'prev-session' })],
				['/proc/860/stat', `860 (python3) ${stat}`],
				['/proc/860/cmdline', '/app/runtime/python3'],
			]),
		});
		// Group signal fails AND the worker exits in the same window: the
		// outcome must not claim the undelivered 'sigkill' was what killed it.
		deps.killProcessGroup = (pid, signal) => {
			deps.signals.push({ pid, signal, group: true });
			if (signal === 'SIGKILL') {
				const proc = deps.processes.get(pid);
				if (proc) proc.alive = false; // exits concurrently with the failed group call
				throw new Error('group vanished mid-kill');
			}
		};

		const result = await cleanupStaleWorker({ pidFile: PID_FILE, deps, currentSessionToken: 'cur-session' });

		expect(result.killed).toBe(true);
		expect(result.reason).toBe('exited-during-escalation');
	});
});

// ---------------------------------------------------------------------------
// AC: async identity capture (issue #37 F-013)
// ---------------------------------------------------------------------------

describe('async identity capture (issue #37 F-013)', () => {
	it('identity capture is async: a pending exec never blocks and settles with the parsed identity', async () => {
		// A PowerShell probe that never returns until released: the capture
		// must return a Promise immediately (the old synchronous form returned
		// a fully-resolved value) and settle only when the exec does.
		let releaseExec: (value: string) => void = () => {};
		const gate = new Promise<string>((resolve) => {
			releaseExec = resolve;
		});
		const deps = makeDeps({
			platform: 'win32',
			processes: new Map([[640, proc(640, 'C:\\app\\python-runtime\\python.exe', '2026-01-01T00:00:00.000Z')]]),
		});
		deps.exec = (command: string) => {
			deps.execCalls.push(command);
			return gate.then((out) => out);
		};

		const pendingIdentity = captureProcessIdentity(640, deps);
		expect(pendingIdentity instanceof Promise).toBe(true);

		let settled = false;
		void pendingIdentity.then(() => {
			settled = true;
		});

		// While the exec is pending, the capture has neither blocked the
		// caller nor resolved early.
		await new Promise((r) => setTimeout(r, 10));
		expect(settled).toBe(false);

		releaseExec('C:\\app\\python-runtime\\python.exe\n2026-01-01T00:00:00.000Z');
		const identity = await pendingIdentity;
		expect(identity).toStrictEqual({
			exe: 'C:\\app\\python-runtime\\python.exe',
			startTime: '2026-01-01T00:00:00.000Z',
		});
		expect(deps.execCalls.length).toBe(1);
	});

	it('identity capture is async: an exec failure (the production wrapper resolves null) still yields null identity fields', async () => {
		// Parity with the pre-fix behavior: a FAILED command (the wrapper's
		// null form) produces { exe: null, startTime: null } — callers treat
		// that as unverifiable and never kill.
		const deps = makeDeps({
			platform: 'darwin',
			processes: new Map([[701, proc(701, '/app/runtime/python3', 'Sun Sep 20 10:00:00 2026')]]),
		});
		deps.exec = () => Promise.resolve(null);

		const identity = await captureProcessIdentity(701, deps);
		expect(identity).toStrictEqual({ exe: null, startTime: null });
	});
});
