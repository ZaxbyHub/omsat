/**
 * IPC guard runtime contract (issue #14 AC4).
 *
 * These drive the REAL exported guard from `ipc-registry.ts` — the module
 * the issue's design extracts from index.ts — with no electron imports and
 * structural fake events (the worker-lifecycle.ts injected-deps pattern;
 * no mock-module theater). Every assertion checks return values of real
 * production logic and would fail if the defect were still present:
 *
 *  - validateIpcSender authenticated only liveness ("not destroyed"), not
 *    identity, so any live webContents passed;
 *  - setWindowOpenHandler forwarded every URL scheme to the OS shell.
 *
 * Frozen contract surfaces gated by repro/check (issue #14).
 */

import { describe, it, expect } from 'vitest';
import { createIpcGuard, isSafeExternalUrl } from '../ipc-registry';

type ValidateSender = (event: unknown) => boolean;

/**
 * Normalize the two honest shapes the module contract allows:
 * createIpcGuard(...) may return validateIpcSender directly, or an object
 * exposing it. Behavior (not shape) is what this contract pins.
 */
function makeGuard(getMainWindowId: () => number | null): ValidateSender {
	const created: unknown = createIpcGuard({ getMainWindowId });
	const validate: unknown =
		typeof created === 'function'
			? created
			: (created as { validateIpcSender?: unknown }).validateIpcSender;
	expect(typeof validate, 'createIpcGuard must provide validateIpcSender (directly or as a property)').toBe('function');
	return validate as ValidateSender;
}

describe('ipc guard runtime contract (issue #14)', () => {
	it('test_sender_validation_rejects_foreign_webcontents', () => {
		const validate = makeGuard(() => 7);

		// The main window's own live webContents passes.
		expect(
			validate({ sender: { id: 7, isDestroyed: () => false } }),
			'same-id live sender must pass',
		).toBe(true);

		// A foreign live webContents (compromised guest, secondary window) is rejected.
		expect(
			validate({ sender: { id: 8, isDestroyed: () => false } }),
			'foreign-id sender must be rejected (identity, not just liveness)',
		).toBe(false);

		// A destroyed main-window webContents is rejected.
		expect(
			validate({ sender: { id: 7, isDestroyed: () => true } }),
			'destroyed sender must be rejected',
		).toBe(false);

		// A missing sender is rejected.
		expect(validate({}), 'missing sender must be rejected').toBe(false);

		// Pinned explicitly: with no main window (null id), every sender is
		// rejected — absence of a window must not open the guard.
		const noWindow = makeGuard(() => null);
		expect(
			noWindow({ sender: { id: 7, isDestroyed: () => false } }),
			'null main window must reject even a live sender',
		).toBe(false);
	});

	it('test_openexternal_restricted_to_http_s', () => {
		expect(isSafeExternalUrl('https://example.com/clinical-docs')).toBe(true);
		expect(isSafeExternalUrl('http://example.com')).toBe(true);

		expect(isSafeExternalUrl('file:///C:/Windows/win.ini')).toBe(false);
		expect(isSafeExternalUrl('javascript:alert(document.domain)')).toBe(false);
		expect(isSafeExternalUrl('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==')).toBe(false);
		// Custom application schemes must not reach the OS shell either.
		expect(isSafeExternalUrl('omsat-clinical://open/patient')).toBe(false);
		expect(isSafeExternalUrl('ms-excel:ofe|u|https://evil.example/book.xls')).toBe(false);
	});
});
