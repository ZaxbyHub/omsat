/**
 * IPC registry core (issue #14) — the single source of truth for the
 * omsat:* channel surface.
 *
 * This module has NO Electron runtime imports: `ipcMain` and the
 * main-window identity arrive injected, so the sender-identity guard, the
 * external-URL scheme guard, and the registrar that replaced the eleven
 * copy-pasted security preambles are honestly testable from any host
 * (the worker-lifecycle.ts injected-deps pattern).
 */

/**
 * Every IPC channel the main process serves. The static registry contract
 * (src/main/__tests__/ipc-registry.test.ts) cross-checks this list against
 * the preload bridge, the type declarations, and API.md — do not add an
 * entry without its preload method (and vice versa).
 */
export const ValidIpcNamespaces = new Set([
	"omsat:startRecording",
	"omsat:stopRecording",
	"omsat:transcribeAudio",
	"omsat:getBackendInfo",
	"omsat:getBackendStatus",
	"omsat:addVocabularyTerm",
	"omsat:deleteVocabularyTerm",
	"omsat:getVocabularyTerms",
	"omsat:clearTranscript",
	"omsat:restartBackend",
	"omsat:setAlwaysOnTop",
]);

/** Structural view of an IPC invoke event (only what the guard needs). */
export interface IpcEventLike {
	sender?: {
		id?: number;
		isDestroyed?: () => boolean;
	};
}

// CRITICAL: IPC handler isolation - validates namespaces before handling (S2-04)
export function validateIpcNamespace(channel: string): boolean {
	if (!ValidIpcNamespaces.has(channel)) {
		console.warn(`[Security] Attempt to access unauthorized IPC channel: ${channel}`);
		return false;
	}
	return true;
}

export interface IpcGuardOptions {
	/** The main window's webContents id, or null while no window exists. */
	getMainWindowId: () => number | null;
}

/**
 * Sender guard that authenticates IDENTITY, not just liveness (issue #14):
 * a sender must be a live webContents belonging to the main window. A
 * foreign webContents (compromised guest, secondary window) is rejected;
 * so is every sender while no main window exists.
 */
export function createIpcGuard(
	options: IpcGuardOptions,
): (event: IpcEventLike) => boolean {
	const { getMainWindowId } = options;
	return function validateIpcSender(event: IpcEventLike): boolean {
		const sender = event?.sender;
		if (!sender) {
			return false;
		}
		if (typeof sender.isDestroyed !== "function") {
			return false;
		}
		if (sender.isDestroyed()) {
			return false;
		}
		const mainWindowId = getMainWindowId();
		if (mainWindowId === null) {
			return false;
		}
		return sender.id === mainWindowId;
	};
}

/**
 * Scheme guard for URLs handed to the OS shell: only http(s) may reach
 * shell.openExternal; file:, javascript:, data:, and custom application
 * schemes are denied.
 */
export function isSafeExternalUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

export interface IpcHandlerRegistrarDeps {
	/** Electron's ipcMain (structural: only .handle is needed). */
	ipcMain: {
		handle(
			channel: string,
			listener: (event: unknown, ...args: unknown[]) => unknown,
		): void;
	};
	isValidNamespace: (channel: string) => boolean;
	/** Untyped on purpose: invoke events arrive as Electron's any-shaped rest arg. */
	validateSender: (event: any) => boolean;
	log?: { warn: (...args: unknown[]) => void };
}

/**
 * Electron-shaped IPC handler boundary: invoke handlers receive the
 * IpcMainInvokeEvent plus untyped rest args, exactly like ipcMain.handle's
 * own contract (the concrete types are pinned at each handler instead).
 */
export type IpcHandler = (event: any, ...args: any[]) => any;

/**
 * One registrar for all omsat:* handlers (issue #14): performs the
 * namespace check and the sender-identity check once, then delegates to
 * the handler. The rejection payloads match the inline preambles this
 * replaces byte-for-byte (`{ error: "Unauthorized IPC channel" }` /
 * `{ error: "Unauthorized access" }`); each handler keeps its own
 * internal error handling.
 */
export function createIpcHandlerRegistrar(deps: IpcHandlerRegistrarDeps) {
	const log = deps.log ?? console;
	return function registerIpcHandler(
		channel: string,
		handler: IpcHandler,
	): void {
		deps.ipcMain.handle(channel, async (event, ...args) => {
			if (!deps.isValidNamespace(channel)) {
				return { error: "Unauthorized IPC channel" };
			}
			if (!deps.validateSender(event)) {
				log.warn(`[Security] Unauthorized ${channel} attempt`);
				return { error: "Unauthorized access" };
			}
			return await handler(event, ...args);
		});
	};
}
