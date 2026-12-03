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
	linkSync,
	renameSync,
	statSync,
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
	/** Optional: size in bytes, so an oversized file can be refused unread. */
	fileSizeBytes?(path: string): number | null;
	fileExists(path: string): boolean;
	writeTextFile(path: string, data: string): void;
	renameFile(from: string, to: string): void;
	/**
	 * Optional: publishes `from` at `to` WITHOUT replacing an existing `to`
	 * (hard link; throws EEXIST when `to` exists). The legacy import uses it so
	 * a vocabulary file created concurrently is never overwritten.
	 */
	linkFile?(from: string, to: string): void;
	/** Optional: staged-tmp cleanup after a failed write/rename (best effort). */
	unlinkFile?(path: string): void;
}

export interface VocabularyStoreOptions {
	vocabPath: string;
	/** Called only after a mutation has landed on disk (rename succeeded). */
	notifyWorker: () => void;
	deps?: VocabularyDeps;
}

/**
 * One corrections limit shared with the Python worker (MAX_CORRECTIONS in
 * python/inference_worker.py; vocabulary-limit.test.ts pins the two equal):
 * an add past it is refused here, and the worker applies every entry up to it.
 */
export const MAX_VOCABULARY_ENTRIES = 128;

/**
 * A staged user_vocab.json.tmp younger than this may belong to a save in
 * progress (mutateVocabulary retries the rename after a delay), so the
 * startup/restart sweep leaves it. Mirrors _STALE_TMP_MIN_AGE_SECONDS in
 * python/inference_worker.py.
 */
export const STAGED_VOCAB_TMP_MIN_AGE_MS = 60_000;

/** Thrown by addCorrection when a NEW term would exceed the shared limit. */
export class VocabularyLimitError extends Error {
	constructor() {
		super(
			`Vocabulary is full (${MAX_VOCABULARY_ENTRIES} corrections). Delete one before adding another.`,
		);
		this.name = "VocabularyLimitError";
	}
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

/** The real-filesystem seam (production default for the store and the import). */
export function defaultVocabularyDeps(): VocabularyDeps {
	return {
		readTextFile(path) {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return null;
			}
		},
		fileSizeBytes(path) {
			try {
				return statSync(path).size;
			} catch {
				return null;
			}
		},
		fileExists: (path) => existsSync(path),
		writeTextFile: (path, data) => writeFileSync(path, data, "utf8"),
		renameFile: (from, to) => renameSync(from, to),
		linkFile: (from, to) => linkSync(from, to),
		unlinkFile(path) {
			try {
				unlinkSync(path);
			} catch {
				/* nothing to clean */
			}
		},
	};
}

export type LegacyImportResult =
	| "imported"
	| "target-exists"
	| "no-legacy-file"
	| "invalid-legacy-file"
	| "write-failed";

/**
 * One-time import of the pre-rename vocabulary file (#71). The worker used to
 * read %APPDATA%\radiology-electron\user_vocab.json when userData had none;
 * it now reads only userData/user_vocab.json, so main carries an older build's
 * corrections over: when `targetPath` is absent and `legacyPath` exists and
 * parses (strict top-level schema, at most MAX_LEGACY_VOCABULARY_BYTES), the
 * valid entries (string terms 1..80 chars each) are written to `targetPath`
 * (stage + rename). An invalid entry is skipped on its own, as the old worker
 * did; it does not fail the import. An existing target is NEVER overwritten.
 * Past the shared limit the first MAX_VOCABULARY_ENTRIES valid entries are
 * kept. Diagnostics carry counts only, never terms.
 */
/** A legacy vocabulary file larger than this is refused unread (real files are a few KB). */
export const MAX_LEGACY_VOCABULARY_BYTES = 1024 * 1024;

const LegacyVocabularySchema = z
	.object({
		version: z.string().optional(),
		corrections: z.record(z.string(), z.unknown()).optional(),
		error: z.string().optional(),
	})
	.strict();

export function importLegacyVocabulary(options: {
	legacyPath: string;
	targetPath: string;
	deps?: VocabularyDeps;
}): LegacyImportResult {
	const { legacyPath, targetPath } = options;
	const deps = options.deps ?? defaultVocabularyDeps();
	if (deps.fileExists(targetPath)) return "target-exists";
	if (!deps.fileExists(legacyPath)) return "no-legacy-file";
	const size = deps.fileSizeBytes?.(legacyPath);
	if (typeof size === "number" && size > MAX_LEGACY_VOCABULARY_BYTES) {
		console.warn(`[Vocabulary] Legacy file is ${size} bytes (limit ${MAX_LEGACY_VOCABULARY_BYTES}); not imported`);
		return "invalid-legacy-file";
	}
	const raw = deps.readTextFile(legacyPath);
	if (raw === null) return "invalid-legacy-file";
	if (raw.length > MAX_LEGACY_VOCABULARY_BYTES) {
		console.warn(`[Vocabulary] Legacy file is ${raw.length} characters (limit ${MAX_LEGACY_VOCABULARY_BYTES}); not imported`);
		return "invalid-legacy-file";
	}
	let snapshot: VocabularySnapshot;
	try {
		const parsed = LegacyVocabularySchema.parse(JSON.parse(raw));
		const termSchema = z.string().min(1).max(80);
		const entries = Object.entries(parsed.corrections ?? {});
		const valid: Array<[string, string]> = [];
		for (const [spoken, correct] of entries) {
			if (termSchema.safeParse(spoken).success && termSchema.safeParse(correct).success) {
				valid.push([spoken, correct as string]);
			}
		}
		if (valid.length < entries.length) {
			console.warn(
				`[Vocabulary] Legacy file: skipped ${entries.length - valid.length} of ${entries.length} invalid corrections`,
			);
		}
		if (entries.length > 0 && valid.length === 0) return "invalid-legacy-file";
		if (valid.length > MAX_VOCABULARY_ENTRIES) {
			console.warn(
				`[Vocabulary] Legacy file has ${valid.length} valid corrections; importing the first ${MAX_VOCABULARY_ENTRIES}`,
			);
		}
		snapshot = {
			version: parsed.version ?? DEFAULT_VOCABULARY.version,
			corrections: Object.fromEntries(valid.slice(0, MAX_VOCABULARY_ENTRIES)),
		};
	} catch {
		console.warn("[Vocabulary] Legacy file is not a valid vocabulary document; not imported");
		return "invalid-legacy-file";
	}
	const tmpPath = `${targetPath}.tmp`;
	const cleanTmp = (): void => {
		try {
			deps.unlinkFile?.(tmpPath);
		} catch {
			/* nothing to clean */
		}
	};
	try {
		deps.writeTextFile(tmpPath, JSON.stringify(snapshot, null, 2));
		if (deps.linkFile) {
			try {
				// Exclusive publish: fails with EEXIST instead of replacing a
				// target created since the check above.
				deps.linkFile(tmpPath, targetPath);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code === "EEXIST") throw err;
				// A filesystem without hard links: re-check, then rename.
				if (deps.fileExists(targetPath)) {
					cleanTmp();
					return "target-exists";
				}
				deps.renameFile(tmpPath, targetPath);
			}
			cleanTmp();
		} else {
			deps.renameFile(tmpPath, targetPath);
		}
	} catch (err) {
		cleanTmp();
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return "target-exists";
		console.warn("[Vocabulary] Legacy vocabulary import failed:", err);
		return "write-failed";
	}
	return "imported";
}

export function createVocabularyStore(options: VocabularyStoreOptions) {
	const { vocabPath, notifyWorker } = options;
	const deps: VocabularyDeps = options.deps ?? defaultVocabularyDeps();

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

	/**
	 * Adds (or replaces) one correction. A NEW term past MAX_VOCABULARY_ENTRIES
	 * throws VocabularyLimitError before anything is written, so the saved file
	 * and the cache stay exactly as they were.
	 */
	async function addCorrection(
		spoken: string,
		correct: string,
	): Promise<VocabularySnapshot> {
		return mutateVocabulary((vocab) => {
			const corrections = vocab.corrections ?? {};
			const keys = Object.keys(corrections);
			// A file already past the limit (older builds only) has its tail
			// ignored by the worker, so an edit of a tail key would be accepted
			// here and never applied: refuse it like a new term.
			const applied = Object.hasOwn(corrections, spoken)
				? keys.indexOf(spoken) < MAX_VOCABULARY_ENTRIES
				: keys.length < MAX_VOCABULARY_ENTRIES;
			if (!applied) {
				throw new VocabularyLimitError();
			}
			return { ...vocab, corrections: { ...corrections, [spoken]: correct } };
		});
	}

	return { load, getVocabulary, mutateVocabulary, addCorrection };
}
