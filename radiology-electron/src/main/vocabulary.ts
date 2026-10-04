/**
 * Vocabulary store (issue #14) — the single mutation primitive for
 * user_vocab.json.
 *
 * This module has NO Electron imports: every filesystem boundary is
 * injected via `deps` (the worker-lifecycle.ts pattern), so the write path
 * — stage to a `.tmp` sibling, rename onto the final path, update the
 * in-memory cache, then notify the Python worker — is honestly testable
 * from any host with real files.
 *
 * Defects this primitive closes (all three were separate code paths in
 * index.ts before):
 *  - the startup-frozen `vocabularyCache` that add/delete never refreshed,
 *  - the non-atomic direct write to the final path that a crash could
 *    truncate (the Python worker caches the file by mtime and would read
 *    the partial bytes),
 *  - the ordering: the worker is notified only AFTER the rename landed and
 *    the cache already reflects the mutation.
 */

import {
	existsSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { z } from "zod";

export interface VocabularyData {
	version?: string;
	corrections?: Record<string, string>;
	error?: string;
}

/**
 * What a READ always yields: the store normalizes every load/mutation so
 * `corrections` is a map (empty when the file is missing or corrupt).
 */
export interface VocabularySnapshot {
	version?: string;
	corrections: Record<string, string>;
	error?: string;
}

/** Filesystem seam (same injected names as LifecycleDeps in worker-lifecycle.ts). */
export interface VocabularyDeps {
	readTextFile(path: string): string | null;
	fileExists(path: string): boolean;
	writeTextFile(path: string, data: string): void;
	renameFile(from: string, to: string): void;
	/** Optional: staged-tmp cleanup after a failed write/rename (best effort). */
	unlinkFile?(path: string): void;
}

export interface VocabularyStoreOptions {
	vocabPath: string;
	/** Called only after a mutation has landed on disk (rename succeeded). */
	notifyWorker: () => void;
	deps?: VocabularyDeps;
}

export const DEFAULT_VOCABULARY: VocabularyData = {
	version: "1.0",
	corrections: {},
};

export const VocabularyResponseSchema = z
	.object({
		version: z.string().optional(),
		corrections: z.record(z.string(), z.string()).optional(),
		error: z.string().optional(),
	})
	.strict();

// Input validation schemas (S2-03) — moved here from index.ts with the
// issue #14 feedback fixes (PRR F9): the add/delete payloads are OBJECTS,
// matching these z.object schemas. The pre-fix middleware parsed the raw
// rest-args ARRAY against z.object, which zod always rejects — every
// addVocabularyTerm/deleteVocabularyTerm IPC call returned
// { error: "Invalid vocabulary input" } and vocabulary persistence via the
// UI never worked. validateVocabularyAction now builds the object shape.
export const VocabularyActionSchema = z.enum(["get", "add", "delete"]);
export const VocabularyAddInputSchema = z.object({
	// Issue #40 (F-082): aligned with the worker's MAX_TERM_LENGTH = 80.
	spoken: z.string().min(1).max(80),
	correct: z.string().min(1).max(80),
});
export const VocabularyDeleteInputSchema = z.object({
	spoken: z.string().min(1),
});

/**
 * CRITICAL: Input validation middleware for vocabulary handlers (S2-03).
 * `args` are the positional renderer arguments (excluding the event):
 * (spoken, correct) for "add", (spoken) for "delete".
 */
export function validateVocabularyAction(
	action: unknown,
	...args: unknown[]
): { valid: boolean; sanitized?: unknown[] } {
	// Validate action
	const actionResult = VocabularyActionSchema.safeParse(action);
	if (!actionResult.success) {
		console.warn("[Security] Invalid vocabulary action:", actionResult.error);
		return { valid: false };
	}

	// Validate arguments based on action type
	if (actionResult.data === "get") {
		return { valid: true, sanitized: [] };
	}

	if (actionResult.data === "add") {
		const addResult = VocabularyAddInputSchema.safeParse({
			spoken: args[0],
			correct: args[1],
		});
		if (!addResult.success) {
			console.warn("[Security] Invalid vocabulary add input:", addResult.error);
			return { valid: false };
		}
		return {
			valid: true,
			sanitized: [addResult.data.spoken, addResult.data.correct],
		};
	}

	if (actionResult.data === "delete") {
		const deleteResult = VocabularyDeleteInputSchema.safeParse({
			spoken: args[0],
		});
		if (!deleteResult.success) {
			console.warn(
				"[Security] Invalid vocabulary delete input:",
				deleteResult.error,
			);
			return { valid: false };
		}
		return { valid: true, sanitized: [deleteResult.data.spoken] };
	}

	return { valid: false };
}

export function createVocabularyStore(options: VocabularyStoreOptions) {
	const { vocabPath, notifyWorker } = options;
	const deps: VocabularyDeps = options.deps ?? {
		readTextFile(path) {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return null;
			}
		},
		fileExists: (path) => existsSync(path),
		writeTextFile: (path, data) => writeFileSync(path, data, "utf8"),
		renameFile: (from, to) => renameSync(from, to),
		unlinkFile(path) {
			try {
				unlinkSync(path);
			} catch {
				/* nothing to clean */
			}
		},
	};

	// In-memory cache; null means "not yet read from disk".
	let cache: VocabularySnapshot | null = null;

	function normalize(vocab: VocabularyData): VocabularySnapshot {
		return { ...vocab, corrections: vocab.corrections ?? {} };
	}

	function loadFromDisk(): VocabularySnapshot {
		if (!deps.fileExists(vocabPath)) {
			return { ...DEFAULT_VOCABULARY, corrections: {} };
		}
		const raw = deps.readTextFile(vocabPath);
		if (raw === null) {
			console.warn(`[Vocabulary] Could not read ${vocabPath}, using empty dict`);
			return { ...DEFAULT_VOCABULARY, corrections: {} };
		}
		try {
			return normalize(VocabularyResponseSchema.parse(JSON.parse(raw)));
		} catch (err) {
			// Keep today's reset-to-default behavior, but say so (issue #14).
			console.warn("[Vocabulary] Failed to load vocabulary, using empty dict:", err);
			return { ...DEFAULT_VOCABULARY, corrections: {} };
		}
	}

	/** Eager startup load (replaces index.ts's loadVocabularyCache). */
	function load(): VocabularyData {
		cache = loadFromDisk();
		console.log(
			`[Vocabulary] Loaded ${Object.keys(cache.corrections || {}).length} corrections from cache`,
		);
		return cache;
	}

	/** Serves the live cache; reads through to disk only before the first load. */
	function getVocabulary(): VocabularySnapshot {
		if (cache === null) {
			cache = loadFromDisk();
		}
		return cache;
	}

	/**
	 * Applies `fn` to the current vocabulary and lands it atomically, in this
	 * order: read → apply → write `<vocabPath>.tmp` → rename onto the final
	 * path → update the in-memory cache → notify the Python worker. A write
	 * or rename failure propagates, leaves the original file bytes and the
	 * cache untouched, and never reaches notifyWorker.
	 */
	async function mutateVocabulary(
		fn: (vocab: VocabularySnapshot) => VocabularyData,
	): Promise<VocabularySnapshot> {
		const next = normalize(fn(getVocabulary()));
		const tmpPath = `${vocabPath}.tmp`;
		// Issue #40 review (PRR-027): the worker reads user_vocab.json from the
		// authority path, so on Windows the rename can momentarily hit a
		// sharing violation while a read handle is open. Bounded retry with a
		// short backoff — same pattern as the pid-write retry (issue #38).
		const RENAME_ATTEMPTS = 3;
		const RENAME_RETRY_DELAY_MS = 25;
		try {
			deps.writeTextFile(tmpPath, JSON.stringify(next, null, 2));
			let renamed = false;
			let lastRenameError: unknown = undefined;
			for (let attempt = 1; attempt <= RENAME_ATTEMPTS && !renamed; attempt++) {
				try {
					deps.renameFile(tmpPath, vocabPath);
					renamed = true;
				} catch (err) {
					lastRenameError = err;
					if (attempt < RENAME_ATTEMPTS) {
						await new Promise((r) =>
							setTimeout(r, RENAME_RETRY_DELAY_MS * attempt),
						);
					}
				}
			}
			if (!renamed) {
				throw lastRenameError;
			}
		} catch (err) {
			// Staged-tmp hygiene (mirrors writePidRecord): a failed write or
			// rename must not leave debris beside the real file. The original
			// bytes and the cache are untouched; the error still propagates.
			try {
				deps.unlinkFile?.(tmpPath);
			} catch {
				/* nothing to clean */
			}
			throw err;
		}
		cache = next;
		notifyWorker();
		return next;
	}

	return { load, getVocabulary, mutateVocabulary };
}
