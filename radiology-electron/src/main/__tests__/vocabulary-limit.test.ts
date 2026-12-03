/**
 * #71: one corrections limit shared by main and the Python worker. Main
 * refuses a NEW term past the limit (the UI shows the error, the saved file
 * is unchanged); the worker applies every entry up to the same number.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	MAX_VOCABULARY_ENTRIES,
	VocabularyLimitError,
	createVocabularyStore,
} from '../vocabulary';

const APP_ROOT = fileURLToPath(new URL('../../..', import.meta.url)); // radiology-electron/
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function seededStore(count: number) {
	const dir = mkdtempSync(join(tmpdir(), 'omsat-vocab-limit-'));
	dirs.push(dir);
	const vocabPath = join(dir, 'user_vocab.json');
	const corrections = Object.fromEntries(
		Array.from({ length: count }, (_, i) => [`w${i}`, `R${i}`]),
	);
	writeFileSync(vocabPath, JSON.stringify({ version: '1.0', corrections }, null, 2), 'utf8');
	const notifyWorker = vi.fn();
	return { vocabPath, notifyWorker, store: createVocabularyStore({ vocabPath, notifyWorker }) };
}

describe('shared corrections limit (#71)', () => {
	it('main and the worker use the same limit', () => {
		const worker = readFileSync(join(APP_ROOT, 'python', 'inference_worker.py'), 'utf8');
		const match = worker.match(/^MAX_CORRECTIONS = (\d+)/m);
		expect(match, 'MAX_CORRECTIONS not found in inference_worker.py').not.toBeNull();
		expect(Number(match?.[1])).toBe(MAX_VOCABULARY_ENTRIES);
	});

	it('refuses a new term past the limit and leaves the file unchanged', async () => {
		const { vocabPath, notifyWorker, store } = seededStore(MAX_VOCABULARY_ENTRIES);
		const before = readFileSync(vocabPath, 'utf8');
		await expect(store.addCorrection('one-too-many', 'x')).rejects.toBeInstanceOf(
			VocabularyLimitError,
		);
		expect(readFileSync(vocabPath, 'utf8')).toBe(before);
		expect(Object.keys(store.getVocabulary().corrections)).toHaveLength(MAX_VOCABULARY_ENTRIES);
		expect(notifyWorker).not.toHaveBeenCalled();
	});

	it('the refusal message names the limit (it is what the UI shows)', async () => {
		const { store } = seededStore(MAX_VOCABULARY_ENTRIES);
		await expect(store.addCorrection('extra', 'x')).rejects.toThrow(
			String(MAX_VOCABULARY_ENTRIES),
		);
	});

	it('accepts the last slot and replacing an existing term at the limit', async () => {
		const { vocabPath, store } = seededStore(MAX_VOCABULARY_ENTRIES - 1);
		await store.addCorrection('last', 'slot');
		expect(Object.keys(JSON.parse(readFileSync(vocabPath, 'utf8')).corrections)).toHaveLength(
			MAX_VOCABULARY_ENTRIES,
		);
		await store.addCorrection('w0', 'replaced');
		expect(JSON.parse(readFileSync(vocabPath, 'utf8')).corrections.w0).toBe('replaced');
	});
});
