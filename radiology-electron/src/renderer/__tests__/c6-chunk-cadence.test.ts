/**
 * Acceptance check C6 — trace 18-renderer-interaction-integrity (issue #18, F-058).
 *
 * Contract (AC6): the documented 8-second chunk cadence is the REAL cadence.
 *  (1) MAX_AUDIO_BUFFER must hold at least one full chunk: effective buffer
 *      seconds >= chunk seconds (maxSamples/16000 >= chunkMs/1000).
 *      RED at base: MAX_AUDIO_BUFFER = 64000 (4.0 s) < 16000 * 8000/1000
 *      (128000 samples = 8 s) — the capacity flush preempts the timer.
 *  (2) The capacity (buffer-full) flush branch must stamp lastChunkTimeRef —
 *      otherwise the timed branch fires immediately after every capacity
 *      flush. RED at base: only the timed branch stamps it.
 *  (3) Timed-path reachability guard: maxSamples >= chunk samples + one
 *      4096-sample callback margin (16000*chunkMs/1000 + 4096), so the
 *      8 s timer can fire first in continuous audio. RED at base (64000),
 *      GREEN for the canonical fix (Math.ceil(16000*CHUNK_DURATION_MS/1000)+4096).
 *
 * Parsing rules (documented honestly):
 *  - CHUNK_DURATION_MS must stay a numeric literal (it is the source constant
 *    the derivation hangs off per the issue contract).
 *  - MAX_AUDIO_BUFFER is accepted EITHER as a numeric literal OR as any
 *    arithmetic expression referencing CHUNK_DURATION_MS (the contract
 *    shape `Math.ceil(16000 * CHUNK_DURATION_MS / 1000) + 4096` evaluates
 *    by substituting the CHUNK_DURATION_MS literal; a bare SAMPLE_RATE
 *    symbol is treated as 16000, the fixed encoder rate). Anything else
 *    fails with a clear message.
 */
import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Source-scan target: the recorder hook, resolved from THIS file's location
// so the check is independent of the vitest working directory (review PRR-016).
const SRC = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../src/hooks/useAudioRecorder.ts'),
  'utf-8'
);

const SAMPLE_RATE = 16000; // fixed mono 16 kHz capture/encode rate (hook contract)
const CALLBACK_MARGIN = 4096; // one ScriptProcessor callback at 16 kHz

function parseChunkMs(): number | null {
  const m = SRC.match(/CHUNK_DURATION_MS\s*=\s*([0-9]+(?:\.[0-9]+)?)/);
  return m ? Number(m[1]) : null;
}

function deriveMaxSamples(chunkMs: number): number | null {
  // Numeric literal wins.
  const lit = SRC.match(/MAX_AUDIO_BUFFER\s*=\s*([0-9]+(?:\.[0-9]+)?)(?=[\s;,)]|$)/);
  if (lit) return Number(lit[1]);

  // Otherwise: an arithmetic derivation referencing CHUNK_DURATION_MS.
  const expr = SRC.match(/MAX_AUDIO_BUFFER\s*=\s*([^;\n]+)/);
  if (!expr) return null;
  if (!/CHUNK_DURATION_MS/.test(expr[1])) return null;
  const substituted = expr[1]
    .replace(/\bCHUNK_DURATION_MS\b/g, String(chunkMs))
    .replace(/\bSAMPLE_RATE\b/g, String(SAMPLE_RATE))
    .replace(/\s+as\s+number\s*$/i, '')
    .trim();
  try {
    // eslint-disable-next-line no-new-func
    const value = Function(`"use strict"; return (${substituted});`)();
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

const chunkMs = parseChunkMs();

test('chunk cadence constants: buffer seconds >= chunk seconds (8s chunks must fit)', () => {
  expect(
    chunkMs,
    'C6: CHUNK_DURATION_MS must remain a numeric literal constant in useAudioRecorder.ts (the cadence source constant)'
  ).not.toBeNull();

  const maxSamples = deriveMaxSamples(chunkMs!);
  expect(
    maxSamples,
    'C6: MAX_AUDIO_BUFFER must be a numeric literal or an arithmetic derivation from CHUNK_DURATION_MS (contract shape: Math.ceil(16000 * CHUNK_DURATION_MS / 1000) + 4096)'
  ).not.toBeNull();

  // LOAD-BEARING (RED at base: 64000/16000 = 4 < 8): the buffer must be able
  // to hold a full chunk, otherwise the capacity flush preempts the 8 s timer.
  expect(
    maxSamples! / SAMPLE_RATE,
    'C6: effective buffer seconds must be >= chunk seconds — at base MAX_AUDIO_BUFFER=64000 (4.0 s) is smaller than the 8 s chunk, so the bounds flush always fires first and the documented 8 s cadence is unreachable (F-058)'
  ).toBeGreaterThanOrEqual(chunkMs! / 1000);
});

test('the capacity (buffer-full) flush branch stamps lastChunkTimeRef', () => {
  const chunkMsValue = parseChunkMs();
  expect(chunkMsValue, 'C6: CHUNK_DURATION_MS literal missing').not.toBeNull();
  expect(
    deriveMaxSamples(chunkMsValue!),
    'C6: MAX_AUDIO_BUFFER literal/derivation missing'
  ).not.toBeNull();

  // Locate the bounds-check branch and extract its { ... } block.
  const branchIdx = SRC.search(/if\s*\([^;\n]*MAX_AUDIO_BUFFER[^;\n]*\)\s*\{/);
  expect(branchIdx, 'C6: the MAX_AUDIO_BUFFER bounds-check branch must exist').toBeGreaterThanOrEqual(0);
  const open = SRC.indexOf('{', branchIdx);
  let depth = 0;
  let end = -1;
  for (let i = open; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  expect(end, 'C6: could not extract the bounds-check branch block').toBeGreaterThan(open);
  const block = SRC.slice(open, end + 1);
  // A small window AFTER the block also counts (a stamp hoisted to just
  // after the branch on the same execution path); 6 lines keeps the base's
  // timed-branch stamp (11 lines below) out of the window.
  const afterWindow = SRC.slice(end + 1, end + 1 + 400).split('\n').slice(0, 7).join('\n');

  const stampsInBlock = /lastChunkTimeRef\.current\s*=/.test(block);
  const stampsAfter = /lastChunkTimeRef\.current\s*=/.test(afterWindow);
  const bareFlushInBlock = /\bflushChunk\s*\(/.test(block);

  expect(
    !bareFlushInBlock || stampsInBlock || stampsAfter,
    'C6: the capacity (buffer-full) flush must stamp lastChunkTimeRef (in the branch or immediately after it) — at base only the timed branch stamps it, so the timer fires again instantly after every capacity flush (F-058)'
  ).toBe(true);
});

test('timed-path reachability: chunk samples + one-callback margin fit the buffer', () => {
  const chunkMsValue = parseChunkMs();
  expect(chunkMsValue, 'C6: CHUNK_DURATION_MS literal missing').not.toBeNull();
  const maxSamples = deriveMaxSamples(chunkMsValue!);
  expect(maxSamples, 'C6: MAX_AUDIO_BUFFER literal/derivation missing').not.toBeNull();

  // At the 8 s tick the pre-push buffer holds chunkSamples - 4096; capacity
  // fires only when prepush + 4096 > maxSamples. Requiring
  // maxSamples >= chunkSamples + 4096 guarantees the timed branch can fire
  // first even at the boundary callback. RED at base (64000 < 132096).
  expect(
    maxSamples!,
    'C6: MAX_AUDIO_BUFFER must be at least chunk samples plus one 4096-sample callback margin (16000*8000/1000 + 4096 = 132096) so the 8 s timer, not the capacity check, drives the cadence — at base 64000 leaves the timed path unreachable (F-058)'
  ).toBeGreaterThanOrEqual((SAMPLE_RATE * chunkMsValue!) / 1000 + CALLBACK_MARGIN);
});
