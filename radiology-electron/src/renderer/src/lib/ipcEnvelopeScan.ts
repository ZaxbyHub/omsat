import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Envelope-bearing IPC methods: every method whose d.ts declaration is
// `Promise<IpcResult<...>>` (or whose success shape itself carries an
// `error` field, e.g. VocabularyData). Keep in lockstep with
// src/preload/electronAPI.d.ts — a new IpcResult-typed method MUST be added
// here or its call sites escape this guardrail.
export const ENVELOPE_METHODS = [
  'addVocabularyTerm',
  'deleteVocabularyTerm',
  'getVocabularyTerms',
  'restartBackend',
  'setAlwaysOnTop',
] as const;

const HANDLING_WINDOW_LINES_AFTER = 12;
const HANDLING_WINDOW_LINES_BEFORE = 6;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__') continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Guardrail scanner (issue #18, Phase 4.2 — defect class: "an async boundary
 * resolves failure as success-shaped data and the renderer trusts it").
 * Flags every renderer call site of an envelope-bearing IPC method with no
 * isIpcFailure/.catch/.error/try handling in its immediate statement window.
 */
export function scanEnvelopeCallSites(rootDir: string): string[] {
  const failures: string[] = [];
  for (const file of walk(rootDir)) {
    const src = readFileSync(file, 'utf-8');
    const lines = src.split('\n');
    for (const method of ENVELOPE_METHODS) {
      const re = new RegExp(`window\\.electronAPI\\.${method}\\(`, 'g');
      let match: RegExpExecArray | null;
      while ((match = re.exec(src)) !== null) {
        const lineNo = src.slice(0, match.index).split('\n').length;
        const window = lines
          .slice(Math.max(0, lineNo - 1 - HANDLING_WINDOW_LINES_BEFORE), lineNo - 1 + HANDLING_WINDOW_LINES_AFTER)
          .join('\n');
        // An enclosing try (opened before or after the call), a .catch, an
        // isIpcFailure guard, or a direct .error inspection all count as
        // envelope handling — the defect class is the UNCHECKED result.
        const guarded =
          /isIpcFailure\s*\(/.test(window) ||
          /\.catch\s*\(/.test(window) ||
          /\.error\b/.test(window) ||
          (/\btry\s*\{/.test(window) && /\bcatch\b/.test(window));
        if (!guarded) {
          failures.push(
            `${file}: window.electronAPI.${method}(...) at line ${lineNo} has no isIpcFailure/.catch/.error/try envelope handling within ${HANDLING_WINDOW_LINES_BEFORE + HANDLING_WINDOW_LINES_AFTER} lines`
          );
        }
      }
    }
  }
  return failures;
}
