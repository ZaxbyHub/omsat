/**
 * IPC registrar + preload unsubscribe runtime contract (issue #14 review
 * follow-up, findings F2/F3).
 *
 * F2: the registrar's rejection paths ({error:"Unauthorized IPC channel"}
 * for unknown channels, {error:"Unauthorized access"} for foreign senders)
 * had no runtime test — a refactor dropping the sender check inside
 * createIpcHandlerRegistrar would have passed every existing test (the
 * static checks only count registrar call sites).
 *
 * F3: preload `on()` now returns an unsubscribe closure, but only a static
 * source regex covered it. These tests drive the REAL preload module with a
 * mocked electron bridge and verify the register → deliver → unsubscribe →
 * no-more-deliveries round trip.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Registrar rejection + pass-through (F2)
// ---------------------------------------------------------------------------

import { createIpcHandlerRegistrar, createIpcGuard } from '../ipc-registry';

describe('createIpcHandlerRegistrar rejection contract (issue #14 F2)', () => {
	function makeHarness(senderId: number | null) {
		const registered = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		const ipcMain = {
			handle: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
				registered.set(channel, listener);
			}),
		};
		const guard = createIpcGuard({ getMainWindowId: () => senderId });
		const register = createIpcHandlerRegistrar({
			ipcMain,
			isValidNamespace: (channel) => channel.startsWith('omsat:'),
			validateSender: (event) => guard(event),
		});
		return { registered, register };
	}

	const liveSender = { sender: { id: 7, isDestroyed: () => false } };

	it('rejects an unknown namespace with { error: "Unauthorized IPC channel" } without invoking the handler', async () => {
		const { registered, register } = makeHarness(7);
		const handler = vi.fn(() => 'ok');
		register('omsat:startRecording', handler);

		// The registrar must still register the channel for later namespace
		// re-validation, per the original inline preambles' behavior.
		const listener = registered.get('omsat:startRecording');
		expect(listener).toBeDefined();

		// Registering a channel the harness's namespace predicate rejects.
		register('evil:channel', handler);
		const evil = registered.get('evil:channel') as (e: unknown) => unknown;
		const result = await evil(liveSender);
		expect(result).toEqual({ error: 'Unauthorized IPC channel' });
		expect(handler).not.toHaveBeenCalled();
		expect(registered.get('omsat:startRecording')).toBeDefined();
		void registered;
	});

	it('rejects a foreign-sender request with { error: "Unauthorized access" } without invoking the handler', async () => {
		const { registered, register } = makeHarness(7);
		const handler = vi.fn(() => 'ok');
		register('omsat:startRecording', handler);
		const listener = registered.get('omsat:startRecording') as (e: unknown) => unknown;

		const foreign = await listener({ sender: { id: 8, isDestroyed: () => false } });
		expect(foreign).toEqual({ error: 'Unauthorized access' });
		expect(handler).not.toHaveBeenCalled();
	});

	it('passes the handler result through untouched for a same-id live sender', async () => {
		const { registered, register } = makeHarness(7);
		const handler = vi.fn(() => ({ success: true }));
		register('omsat:startRecording', handler);
		const listener = registered.get('omsat:startRecording') as (
			e: unknown,
			...rest: unknown[]
		) => unknown;

		const result = await listener(liveSender, 'arg1', 'arg2');
		expect(result).toEqual({ success: true });
		expect(handler).toHaveBeenCalledWith(liveSender, 'arg1', 'arg2');
	});
});

// ---------------------------------------------------------------------------
// Preload on() unsubscribe round trip (F3)
// ---------------------------------------------------------------------------

type PreloadApi = {
	on: (channel: string, callback: (event: unknown, ...args: unknown[]) => void) => () => void;
};

const listeners = new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>();
let capturedApi: PreloadApi | null = null;

vi.mock('electron', () => ({
	contextBridge: {
		exposeInMainWorld: vi.fn((_tag: string, api: PreloadApi) => {
			capturedApi = api;
		}),
	},
	ipcRenderer: {
		invoke: vi.fn(async () => undefined),
		on: vi.fn((channel: string, callback: (event: unknown, ...args: unknown[]) => void) => {
			if (!listeners.has(channel)) listeners.set(channel, new Set());
			listeners.get(channel)?.add(callback);
		}),
		removeListener: vi.fn((channel: string, callback: (event: unknown, ...args: unknown[]) => void) => {
			listeners.get(channel)?.delete(callback);
		}),
	},
}));

describe('preload on() unsubscribe round trip (issue #14 F3)', () => {
	beforeEach(async () => {
		listeners.clear();
		capturedApi = null;
		vi.resetModules();
		// Force the contextBridge branch of the preload (the node-env process
		// has no contextIsolated flag, and the fallback branch needs `window`).
		(process as { contextIsolated?: boolean }).contextIsolated = true;
		await import('../../preload/index');
	});

	function deliver(channel: string, ...args: unknown[]) {
		for (const cb of listeners.get(channel) ?? []) cb({ type: 'event' }, ...args);
	}

	it('registered listener receives events; after unsubscribe() it does not', () => {
		const api = capturedApi as unknown as PreloadApi;
		expect(api, 'preload must expose its api object via contextBridge').toBeTruthy();

		const callback = vi.fn();
		const unsubscribe = api.on('backend-status', callback);

		deliver('backend-status', { status: 'ready' });
		expect(callback).toHaveBeenCalledTimes(1);

		expect(typeof unsubscribe, 'on() must return an unsubscribe function').toBe('function');
		unsubscribe();
		deliver('backend-status', { status: 'loading' });
		expect(callback).toHaveBeenCalledTimes(1);
	});

	it('unknown channels register nothing and the returned closure is a safe no-op', () => {
		const api = capturedApi as unknown as PreloadApi;
		const callback = vi.fn();
		const unsubscribe = api.on('audio-level', callback);

		expect(listeners.get('audio-level') ?? new Set()).not.toContain(callback);
		expect(() => unsubscribe()).not.toThrow();
		deliver('audio-level', 5);
		expect(callback).not.toHaveBeenCalled();
	});

	it("the preload api exposes no off() (a contextBridge callback never matches in removeListener; issue #74)", () => {
		expect(capturedApi).not.toBeNull();
		expect('off' in (capturedApi as object)).toBe(false);
	});

	it("on()'s unsubscribe removes the registered listener", () => {
		const api = capturedApi as unknown as PreloadApi;
		const callback = vi.fn();
		const unsubscribe = api.on('backend-progress', callback);
		deliver('backend-progress', { percent: 1, message: 'a' });
		expect(callback).toHaveBeenCalledTimes(1);
		unsubscribe();
		deliver('backend-progress', { percent: 2, message: 'b' });
		expect(callback).toHaveBeenCalledTimes(1);
	});
});
