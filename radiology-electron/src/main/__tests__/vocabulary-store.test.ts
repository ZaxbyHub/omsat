/**
 * Vocabulary store runtime contract (issue #14 AC2/AC3).
 *
 * These drive the REAL exported store from `vocabulary.ts` — the module the
 * issue's design extracts from index.ts — with injected fs dependencies in
 * the worker-lifecycle.ts idiom (no mock-module theater). The injected
 * `deps` shape this contract pins (parallels the LifecycleDeps names):
 *
 *   readTextFile(path: string): string | null
 *   fileExists(path: string): boolean
 *   writeTextFile(path: string, data: string): void
 *   renameFile(from: string, to: string): void
 *
 * Every test backs the injected deps with REAL node:fs on a mkdtemp'd
 * directory, so the observable evidence is always real file bytes, the
 * recorded call order, or a return value — never "a mock was called".
 *
 * The defects these pin (index.ts pre-fix):
 *  - the startup-frozen vocabularyCache (mutations never visible to get),
 *  - the two non-atomic writeFileSync(vocabPath, ...) sites,
 *  - write -> cache-update -> worker-notify ordering.
 *
 * Frozen contract surfaces gated by repro/check (issue #14).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVocabularyStore, type VocabularyDeps } from '../vocabulary';

type VocabularyStore = ReturnType<typeof createVocabularyStore>;

/** The fs-seam the store must accept (worker-lifecycle.ts dependency names). */
interface FsLikeDeps {
	readTextFile(path: string): string | null;
	fileExists(path: string): boolean;
	writeTextFile(path: string, data: string): void;
	renameFile(from: string, to: string): void;
}

interface LogEntry {
	op: 'write' | 'rename';
	path?: string;
	from?: string;
	to?: string;
}

/** Real-fs-backed deps that also record every write/rename in order. */
function makeRecordingDeps(log: LogEntry[]): FsLikeDeps {
	return {
		readTextFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
		fileExists: (path) => existsSync(path),
		writeTextFile: (path, data) => {
			writeFileSync(path, data, 'utf8');
			log.push({ op: 'write', path });
		},
		renameFile: (from, to) => {
			renameSync(from, to);
			log.push({ op: 'rename', from, to });
		},
	};
}

function makeTmpDir(): string {
	return mkdtempSync(join(tmpdir(), 'omsat-vocab-contract-'));
}

let currentDir: string | null = null;

afterEach(() => {
	if (currentDir !== null) {
		rmSync(currentDir, { recursive: true, force: true });
		currentDir = null;
	}
});

describe('vocabulary store runtime contract (issue #14)', () => {
	it('test_vocab_rename_retries_through_a_worker_read_sharing_violation (issue #40 PRR-027)', async () => {
		// The worker opens user_vocab.json (authority path), so on Windows the
		// rename can momentarily hit a sharing violation while a read handle
		// is open. The bounded retry must absorb a transient failure and still
		// land exactly one notify, in the write -> rename -> cache -> notify order.
		currentDir = makeTmpDir();
		const vocabPath = join(currentDir, 'user_vocab.json');
		const log: LogEntry[] = [];
		const base = makeRecordingDeps(log);
		let renameCalls = 0;
		const deps: VocabularyDeps = {
			...base,
			unlinkFile: () => {},
			renameFile(from, to) {
				renameCalls += 1;
				if (renameCalls <= 2) {
					// Windows ERROR_SHARING_VIOLATION shape.
					const err = new Error(
						'EPERM: operation not permitted, rename',
					) as NodeJS.ErrnoException;
					err.code = 'EPERM';
					throw err;
				}
				base.renameFile(from, to);
			},
		};
		const notifyWorker = vi.fn();
		const store = createVocabularyStore({ vocabPath, notifyWorker, deps });

		await store.mutateVocabulary((v) => ({
			...v,
			corrections: { ...v.corrections, cadiac: 'cardiac' },
		}));

		expect(renameCalls).toBe(3);
		expect(notifyWorker).toHaveBeenCalledTimes(1);
		const onDisk = JSON.parse(readFileSync(vocabPath, 'utf8'));
		expect(onDisk.corrections['cadiac']).toBe('cardiac');
		expect(existsSync(`${vocabPath}.tmp`)).toBe(false);
	});

	it('test_vocab_rename_retry_exhaustion_preserves_original_and_throws (issue #40 PRR-027)', async () => {
		currentDir = makeTmpDir();
		const vocabPath = join(currentDir, 'user_vocab.json');
		writeFileSync(
			vocabPath,
			JSON.stringify({ version: '1.0', corrections: { keep: 'me' } }),
			'utf8',
		);
		const base = makeRecordingDeps([]);
		const deps: VocabularyDeps = {
			...base,
			unlinkFile: (path) => rmSync(path, { force: true }),
			renameFile() {
				const err = new Error(
					'EPERM: operation not permitted, rename',
				) as NodeJS.ErrnoException;
				err.code = 'EPERM';
				throw err;
			},
		};
		const notifyWorker = vi.fn();
		const store = createVocabularyStore({ vocabPath, notifyWorker, deps });

		await expect(
			store.mutateVocabulary((v) => ({
				...v,
				corrections: { ...v.corrections, never: 'lands' },
			})),
		).rejects.toThrow();
		expect(notifyWorker).not.toHaveBeenCalled();
		// Original bytes intact, staged tmp cleaned up.
		const onDisk = JSON.parse(readFileSync(vocabPath, 'utf8'));
		expect(onDisk.corrections['keep']).toBe('me');
		expect(existsSync(`${vocabPath}.tmp`)).toBe(false);
	});

	it('test_vocab_mutation_refreshes_cache', async () => {
		currentDir = makeTmpDir();
		const vocabPath = join(currentDir, 'user_vocab.json');
		const notifyWorker = vi.fn();
		const store: VocabularyStore = createVocabularyStore({
			vocabPath,
			notifyWorker,
			deps: makeRecordingDeps([]),
		});

		// add is visible to the NEXT get without any restart or re-create.
		await store.mutateVocabulary((v) => ({
			...v,
			corrections: { ...v.corrections, cadiac: 'cardiac' },
		}));
		const afterAdd = await store.getVocabulary();
		expect(afterAdd.corrections['cadiac']).toBe('cardiac');
		// ...and on disk (the worker reads this file).
		const onDiskAdd = JSON.parse(readFileSync(vocabPath, 'utf8'));
		expect(onDiskAdd.corrections['cadiac']).toBe('cardiac');

		// delete is likewise visible immediately.
		await store.mutateVocabulary((v) => {
			const corrections = { ...v.corrections };
			delete corrections['cadiac'];
			return { ...v, corrections };
		});
		const afterDelete = await store.getVocabulary();
		expect(afterDelete.corrections['cadiac']).toBeUndefined();
		const onDiskDelete = JSON.parse(readFileSync(vocabPath, 'utf8'));
		expect(onDiskDelete.corrections['cadiac']).toBeUndefined();
	});

	it('test_vocab_writes_are_atomic_and_ordered', async () => {
		currentDir = makeTmpDir();
		const vocabPath = join(currentDir, 'user_vocab.json');
		const log: LogEntry[] = [];

		let store: VocabularyStore;
		const cachesAtNotify: Array<{ corrections?: Record<string, string> }> = [];
		const notifyWorker = vi.fn(() => {
			cachesAtNotify.push(store.getVocabulary() as { corrections?: Record<string, string> });
		});
		store = createVocabularyStore({
			vocabPath,
			notifyWorker,
			deps: makeRecordingDeps(log),
		});

		await store.mutateVocabulary((v) => ({
			...v,
			corrections: { ...v.corrections, bradicardia: 'bradycardia' },
		}));

		// The write staged to a .tmp sibling...
		const tmpWriteIdx = log.findIndex((e) => e.op === 'write' && (e.path ?? '').endsWith('.tmp'));
		expect(tmpWriteIdx, `no write to a .tmp path; ops: ${JSON.stringify(log)}`).toBeGreaterThanOrEqual(0);
		const tmpPath = log[tmpWriteIdx].path as string;
		// ...never directly to the final path...
		expect(
			log.some((e) => e.op === 'write' && e.path === vocabPath),
			`direct write to the final vocab path; ops: ${JSON.stringify(log)}`,
		).toBe(false);
		// ...then the rename tmp -> final...
		const renameIdx = log.findIndex((e) => e.op === 'rename' && e.to === vocabPath);
		expect(renameIdx, `no rename onto the final vocab path; ops: ${JSON.stringify(log)}`).toBeGreaterThanOrEqual(0);
		expect(log[renameIdx].from).toBe(tmpPath);
		expect(renameIdx).toBeGreaterThan(tmpWriteIdx);
		// ...then the worker is notified (notify strictly after the rename).
		expect(notifyWorker).toHaveBeenCalled();
		// Cache updated BEFORE notifyWorker ran: the snapshot taken inside
		// notifyWorker already reflects the mutation.
		expect(cachesAtNotify.length).toBeGreaterThan(0);
		expect(cachesAtNotify[0].corrections?.['bradicardia']).toBe('bradycardia');

		// Final file is complete, valid JSON and the staged tmp is gone.
		const finalJson = JSON.parse(readFileSync(vocabPath, 'utf8'));
		expect(finalJson.corrections['bradicardia']).toBe('bradycardia');
		expect(existsSync(tmpPath)).toBe(false);
	});

	it('test_vocab_crash_between_write_and_rename_leaves_original', async () => {
		currentDir = makeTmpDir();
		const vocabPath = join(currentDir, 'user_vocab.json');
		const original = JSON.stringify(
			{ version: '1.0', corrections: { cadiac: 'cardiac' } },
			null,
			2,
		);
		writeFileSync(vocabPath, original, 'utf8');
		const originalParsed = JSON.parse(original);

		const log: LogEntry[] = [];
		const realDeps = makeRecordingDeps(log);
		const crashingDeps: FsLikeDeps = {
			...realDeps,
			renameFile: () => {
				log.push({ op: 'rename', to: vocabPath });
				throw new Error('simulated crash: EIO during rename of staged tmp');
			},
		};
		const notifyWorker = vi.fn();
		const store: VocabularyStore = createVocabularyStore({
			vocabPath,
			notifyWorker,
			deps: crashingDeps,
		});

		// The pre-mutation read served the real original.
		const before = await store.getVocabulary();
		expect(before).toEqual(originalParsed);

		// The mutation is rejected (propagates an error, sync or async).
		let rejection: unknown = null;
		try {
			await store.mutateVocabulary((v) => ({
				...v,
				corrections: { ...v.corrections, bradicardia: 'bradycardia' },
			}));
		} catch (err) {
			rejection = err;
		}
		expect(rejection, 'mutation must propagate an error when the rename fails').toBeTruthy();

		// Original bytes at the final path are untouched.
		expect(readFileSync(vocabPath, 'utf8')).toBe(original);
		// The cache never applied the failed mutation.
		const after = await store.getVocabulary();
		expect(after).toEqual(originalParsed);
		// The worker was not told about a write that never landed.
		expect(notifyWorker).not.toHaveBeenCalled();
	});

	it('test_vocab_corrupt_file_resets_to_default_and_logs', async () => {
		currentDir = makeTmpDir();
		const vocabPath = join(currentDir, 'user_vocab.json');
		// Truncated mid-key: a crash-truncated file must not be served as data.
		writeFileSync(vocabPath, '{"version": "1.0", "corrections": {"cadiac": "card', 'utf8');

		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const store: VocabularyStore = createVocabularyStore({
				vocabPath,
				notifyWorker: vi.fn(),
				deps: makeRecordingDeps([]),
			});
			const got = await store.getVocabulary();
			expect(got.version).toBe('1.0');
			expect(got.corrections).toEqual({});
			expect(
				warnSpy.mock.calls.length + errorSpy.mock.calls.length,
				'corrupt vocab reset must be logged (console.warn or console.error)',
			).toBeGreaterThan(0);
		} finally {
			warnSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
});
