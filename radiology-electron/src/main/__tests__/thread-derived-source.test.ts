import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Guardrail (issue #25 / F-090 class: configuration-freeze-by-literal-parent-env).
// The frozen check C1 pins the issue's own contract (zero "2"-literals + knob +
// derivation symbol); this companion widens it: NO numeric literal may be
// assigned to a *_NUM_THREADS key anywhere in the main-process source — the
// spawn env must derive from DERIVED_THREADS (hardcoded 8 was the live
// mutation probe that C1 could not see).
//
// Comment discipline: a line pairing a _NUM_THREADS token with a quoted digit
// string trips this guard even in prose, so reword such comments to keep the
// token and the number on separate lines (mirrors the C1 comment rule).

const indexTs = readFileSync(
  join(__dirname, "..", "index.ts"),
  "utf8",
);

describe("thread budget derivation source guard (issue #25)", () => {
  it("has no numeric literal pinned to a *_NUM_THREADS key beyond the one deliberate constant", () => {
    // The single allowed literal is INTER_OP_NUM_THREADS: "1" — a documented
    // latency constant (inter-op parallelism degrades single-stream streaming),
    // dispositioned in the trace's Phase 4.2 sweep. Any OTHER hardcoded number
    // (e.g. re-pinning OMP_NUM_THREADS: "8") fails here: the spawn env derives
    // from DERIVED_THREADS instead.
    const literals =
      indexTs.match(/[A-Z_]*_NUM_THREADS["']?\s*[:=]\s*["'][0-9]+["']/g) ?? [];
    expect(literals).toEqual(['INTER_OP_NUM_THREADS: "1"']);
  });

  it("exports the resolved OMSAT_NUM_THREADS budget to the worker", () => {
    expect(indexTs).toMatch(/OMSAT_NUM_THREADS:\s*String\(DERIVED_THREADS\)/);
  });

  it("carries the CPU derivation itself", () => {
    expect(indexTs).toMatch(/function deriveThreadCount\(/);
    expect(indexTs).toMatch(/Math\.max\(2,\s*Math\.min\(/);
  });

  it("does not hardcode the budget in identifier form either", () => {
    // `const DERIVED_THREADS = 2` would pass every quoted-literal probe; the
    // constant must be born from the derivation call.
    expect(indexTs).toMatch(/const DERIVED_THREADS\s*=\s*deriveThreadCount\(\)/);
    expect(indexTs).not.toMatch(/DERIVED_THREADS\s*=\s*[0-9]/);
    expect(indexTs).not.toMatch(/return\s+[0-9]+;\s*\/\/\s*derived/i);
  });
});
