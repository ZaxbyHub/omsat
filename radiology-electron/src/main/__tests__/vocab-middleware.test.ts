/**
 * Vocabulary middleware runtime contract (issue #14 review follow-up,
 * findings F9/F4).
 *
 * F9 regression: the pre-fix middleware parsed the raw rest-args ARRAY
 * against z.object schemas, which zod always rejects — every
 * addVocabularyTerm/deleteVocabularyTerm IPC call returned
 * { error: "Invalid vocabulary input" } and vocabulary persistence via the
 * UI never worked (TrainingMode's optimistic local state masked it). These
 * tests drive the REAL exported validateVocabularyAction and fail if the
 * object-shape fix is reverted.
 */

import { describe, it, expect } from 'vitest';
import { validateVocabularyAction } from '../vocabulary';

describe('validateVocabularyAction middleware (issue #14 F9/F4)', () => {
	it('accepts a valid add payload and returns the sanitized pair', () => {
		const result = validateVocabularyAction('add', 'cadiac', 'cardiac');
		expect(result.valid).toBe(true);
		expect(result.sanitized).toEqual(['cadiac', 'cardiac']);
	});

	it('rejects an over-length add term (the 80-char cap must survive the object-shape fix)', () => {
		// Issue #40 (F-082): caps aligned at 80 across main (zod + handler)
		// and the worker (MAX_TERM_LENGTH); 81 chars is the first rejection.
		const long = 'x'.repeat(81);
		const result = validateVocabularyAction('add', long, 'cardiac');
		expect(result.valid).toBe(false);
		expect(result.sanitized).toBeUndefined();
	});

	it('accepts a term of exactly 80 characters (the aligned cap boundary)', () => {
		const atCap = 'x'.repeat(80);
		const result = validateVocabularyAction('add', atCap, 'cardiac');
		expect(result.valid).toBe(true);
		expect(result.sanitized).toEqual([atCap, 'cardiac']);
	});

	it('rejects an empty add term', () => {
		const result = validateVocabularyAction('add', '', 'cardiac');
		expect(result.valid).toBe(false);
	});

	it('accepts a valid delete payload and returns the sanitized term', () => {
		const result = validateVocabularyAction('delete', 'cadiac');
		expect(result.valid).toBe(true);
		expect(result.sanitized).toEqual(['cadiac']);
	});

	it('rejects an empty delete term', () => {
		const result = validateVocabularyAction('delete', '');
		expect(result.valid).toBe(false);
	});

	it('accepts "get" with no arguments', () => {
		const result = validateVocabularyAction('get');
		expect(result.valid).toBe(true);
		expect(result.sanitized).toEqual([]);
	});

	it('rejects an unknown action', () => {
		const result = validateVocabularyAction('drop-table');
		expect(result.valid).toBe(false);
	});
});
