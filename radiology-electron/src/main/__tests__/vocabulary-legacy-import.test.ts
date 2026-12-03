/**
 * #71: the worker reads only userData/user_vocab.json, so main imports an
 * older build's %APPDATA%\radiology-electron\user_vocab.json once, and never
 * overwrites a file that is already in userData.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_VOCABULARY_ENTRIES, importLegacyVocabulary } from '../vocabulary';

const dirs: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function layout() {
	const root = mkdtempSync(join(tmpdir(), 'omsat-vocab-import-'));
	dirs.push(root);
	const legacyDir = join(root, 'appdata', 'radiology-electron');
	const userData = join(root, 'userData');
	mkdirSync(legacyDir, { recursive: true });
	mkdirSync(userData, { recursive: true });
	return {
		legacyPath: join(legacyDir, 'user_vocab.json'),
		targetPath: join(userData, 'user_vocab.json'),
	};
}

describe('legacy vocabulary import (#71)', () => {
	it('imports a valid legacy file when userData has none', () => {
		const { legacyPath, targetPath } = layout();
		writeFileSync(
			legacyPath,
			JSON.stringify({ version: '1.0', corrections: { cadiac: 'cardiac' } }),
			'utf8',
		);
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('imported');
		expect(JSON.parse(readFileSync(targetPath, 'utf8')).corrections).toEqual({
			cadiac: 'cardiac',
		});
		expect(existsSync(`${targetPath}.tmp`)).toBe(false);
		expect(existsSync(legacyPath)).toBe(true); // the old file is left in place
	});

	it('never overwrites an existing userData file', () => {
		const { legacyPath, targetPath } = layout();
		writeFileSync(legacyPath, JSON.stringify({ corrections: { a: 'legacy' } }), 'utf8');
		const mine = JSON.stringify({ version: '1.0', corrections: { b: 'mine' } });
		writeFileSync(targetPath, mine, 'utf8');
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('target-exists');
		expect(readFileSync(targetPath, 'utf8')).toBe(mine);
	});

	it('does nothing when there is no legacy file', () => {
		const { legacyPath, targetPath } = layout();
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('no-legacy-file');
		expect(existsSync(targetPath)).toBe(false);
	});

	it.each([
		['not json', '{nope'],
		['unknown key', JSON.stringify({ corrections: {}, extra: 1 })],
		['non-string value', JSON.stringify({ corrections: { a: 5 } })],
		['over-long term', JSON.stringify({ corrections: { a: 'x'.repeat(81) } })],
		['empty term', JSON.stringify({ corrections: { '': 'x' } })],
	])('does not import an invalid legacy file (%s)', (_name, body) => {
		const { legacyPath, targetPath } = layout();
		writeFileSync(legacyPath, body, 'utf8');
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('invalid-legacy-file');
		expect(existsSync(targetPath)).toBe(false);
	});

	it('keeps the first entries, the ones the old worker applied, past the limit', () => {
		const { legacyPath, targetPath } = layout();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const corrections = Object.fromEntries(
			Array.from({ length: MAX_VOCABULARY_ENTRIES + 5 }, (_, i) => [`w${i}`, `R${i}`]),
		);
		writeFileSync(legacyPath, JSON.stringify({ version: '1.0', corrections }), 'utf8');
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('imported');
		const kept = JSON.parse(readFileSync(targetPath, 'utf8')).corrections;
		expect(Object.keys(kept)).toHaveLength(MAX_VOCABULARY_ENTRIES);
		expect(kept.w0).toBe('R0');
		expect(kept[`w${MAX_VOCABULARY_ENTRIES}`]).toBeUndefined();
	});
});
