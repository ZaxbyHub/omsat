/**
 * #71: the worker reads only userData/user_vocab.json, so main imports an
 * older build's %APPDATA%\radiology-electron\user_vocab.json once, and never
 * overwrites a file that is already in userData.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	defaultVocabularyDeps,
	MAX_LEGACY_VOCABULARY_BYTES,
	MAX_VOCABULARY_ENTRIES,
	importLegacyVocabulary,
} from '../vocabulary';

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
		['no valid entry at all', JSON.stringify({ corrections: { a: 5, '': 'x' } })],
	])('does not import an invalid legacy file (%s)', (_name, body) => {
		const { legacyPath, targetPath } = layout();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		writeFileSync(legacyPath, body, 'utf8');
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('invalid-legacy-file');
		expect(existsSync(targetPath)).toBe(false);
	});

	it('skips an invalid entry on its own and imports the rest, logging counts only', () => {
		const { legacyPath, targetPath } = layout();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		writeFileSync(
			legacyPath,
			JSON.stringify({
				corrections: {
					good: 'fine',
					'': 'empty-spoken',
					longval: 'x'.repeat(81),
					[`${'y'.repeat(81)}`]: 'long-spoken',
					num: 5,
					other: 'ok',
				},
			}),
			'utf8',
		);
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('imported');
		expect(JSON.parse(readFileSync(targetPath, 'utf8')).corrections).toEqual({
			good: 'fine',
			other: 'ok',
		});
		const logged = warn.mock.calls.map((c) => c.join(' ')).join(' ');
		expect(logged).toContain('skipped 4 of 6');
		expect(logged).not.toContain('good');
		expect(logged).not.toContain('empty-spoken');
	});

	it('never overwrites a target created between the check and the publish (EEXIST)', () => {
		const { legacyPath, targetPath } = layout();
		writeFileSync(legacyPath, JSON.stringify({ corrections: { a: 'legacy' } }), 'utf8');
		const mine = JSON.stringify({ version: '1.0', corrections: { b: 'mine' } });
		const real = defaultVocabularyDeps();
		const deps = {
			...real,
			// The concurrent writer lands after the existence check, before the publish.
			linkFile: (from: string, to: string) => {
				writeFileSync(to, mine, 'utf8');
				real.linkFile?.(from, to);
			},
		};
		expect(importLegacyVocabulary({ legacyPath, targetPath, deps })).toBe('target-exists');
		expect(readFileSync(targetPath, 'utf8')).toBe(mine);
		expect(existsSync(`${targetPath}.tmp`)).toBe(false);
	});

	it('falls back to rename when hard links are unsupported', () => {
		const { legacyPath, targetPath } = layout();
		writeFileSync(legacyPath, JSON.stringify({ corrections: { a: 'legacy' } }), 'utf8');
		const deps = {
			...defaultVocabularyDeps(),
			linkFile: () => {
				throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
			},
		};
		expect(importLegacyVocabulary({ legacyPath, targetPath, deps })).toBe('imported');
		expect(JSON.parse(readFileSync(targetPath, 'utf8')).corrections).toEqual({ a: 'legacy' });
		expect(existsSync(`${targetPath}.tmp`)).toBe(false);
	});

	it('link-unsupported fallback never replaces a target that appeared meanwhile', () => {
		const { legacyPath, targetPath } = layout();
		writeFileSync(legacyPath, JSON.stringify({ corrections: { a: 'legacy' } }), 'utf8');
		const deps = {
			...defaultVocabularyDeps(),
			linkFile: (_from: string, to: string) => {
				writeFileSync(to, 'mine', 'utf8');
				throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
			},
		};
		expect(importLegacyVocabulary({ legacyPath, targetPath, deps })).toBe('target-exists');
		expect(readFileSync(targetPath, 'utf8')).toBe('mine');
		expect(existsSync(`${targetPath}.tmp`)).toBe(false);
	});

	it('refuses by size before reading the file', () => {
		const { legacyPath, targetPath } = layout();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		writeFileSync(legacyPath, '{}', 'utf8');
		const readTextFile = vi.fn(() => '{}');
		const deps = {
			...defaultVocabularyDeps(),
			fileSizeBytes: () => MAX_LEGACY_VOCABULARY_BYTES + 1,
			readTextFile,
		};
		expect(importLegacyVocabulary({ legacyPath, targetPath, deps })).toBe('invalid-legacy-file');
		expect(readTextFile).not.toHaveBeenCalled();
		expect(existsSync(targetPath)).toBe(false);
	});

	it('refuses a legacy file larger than the size cap', () => {
		const { legacyPath, targetPath } = layout();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		writeFileSync(
			legacyPath,
			JSON.stringify({ corrections: { a: 'b' }, version: 'v'.repeat(MAX_LEGACY_VOCABULARY_BYTES) }),
			'utf8',
		);
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('invalid-legacy-file');
		expect(existsSync(targetPath)).toBe(false);
	});

	it('keeps the first entries, the ones the old worker applied, past the limit', () => {
		const { legacyPath, targetPath } = layout();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const corrections = Object.fromEntries(
			Array.from({ length: MAX_VOCABULARY_ENTRIES + 5 }, (_, i) => [`w${i}`, `R${i}`]),
		);
		// An invalid entry FIRST in file order must not count toward the kept ones
		// (the JSON text is built by hand so the order is not up to the object).
		const body = JSON.stringify(corrections).slice(1);
		writeFileSync(legacyPath, `{"version":"1.0","corrections":{"":"skipped",${body}}`, 'utf8');
		expect(importLegacyVocabulary({ legacyPath, targetPath })).toBe('imported');
		const kept = JSON.parse(readFileSync(targetPath, 'utf8')).corrections;
		expect(Object.keys(kept)).toHaveLength(MAX_VOCABULARY_ENTRIES);
		expect(kept.w0).toBe('R0');
		expect(kept[`w${MAX_VOCABULARY_ENTRIES - 1}`]).toBe(`R${MAX_VOCABULARY_ENTRIES - 1}`);
		expect(kept[`w${MAX_VOCABULARY_ENTRIES}`]).toBeUndefined();
	});
});
