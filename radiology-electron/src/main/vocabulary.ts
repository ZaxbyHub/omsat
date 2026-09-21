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

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
		deps.writeTextFile(tmpPath, JSON.stringify(next, null, 2));
		deps.renameFile(tmpPath, vocabPath);
		cache = next;
		notifyWorker();
		return next;
	}

	return { load, getVocabulary, mutateVocabulary };
}
