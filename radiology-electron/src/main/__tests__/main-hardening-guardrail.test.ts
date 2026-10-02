import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Permanent guardrail for the Workstream J-2 main-process hardening
 * (issue #37, Phase 4.2 defect class). Pins, at the source level:
 *
 *  1. No synchronous child-process execution (execSync/spawnSync) in
 *     production main-process files — identity capture and kill fallbacks
 *     must stay async (F-013 class: main-thread freeze).
 *  2. The ProtocolReader line buffer stays capped — MAX_LINE_BYTES must be
 *     referenced inside feed() (F-016 class: unbounded in-memory growth).
 *  3. Quit-scoped timers stay owned: the respawn and metrics handles are
 *     named variables that the quit path clears (F-007/F-012 class:
 *     fire-and-forget timers).
 *
 * A regression reintroducing any of these shapes fails this suite.
 */

const MAIN = join(__dirname, "..");
const PRODUCTION_FILES = ["index.ts", "worker-lifecycle.ts", "worker-state.ts", "protocol-reader.ts"];

describe("main-process hardening guardrail (issue #37)", () => {
  it("production main-process files contain no execSync or spawnSync", () => {
    for (const file of PRODUCTION_FILES) {
      const src = readFileSync(join(MAIN, file), "utf8");
      const hits = src
        .split("\n")
        .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*"))
        .filter((l) => /\b(execSync|spawnSync)\b/.test(l));
      expect(hits, `${file} reintroduced synchronous child-process execution: ${hits[0] ?? ""}`).toEqual([]);
    }
  });

  it("ProtocolReader.feed enforces the MAX_LINE_BYTES bound", () => {
    const src = readFileSync(join(MAIN, "protocol-reader.ts"), "utf8");
    expect(src).toMatch(/MAX_LINE_BYTES/);
    const feed = src.slice(src.indexOf("feed("), src.indexOf("feed(") + 3000);
    expect(feed, "feed() must reference MAX_LINE_BYTES (buffer cap)").toMatch(/MAX_LINE_BYTES/);
  });

  it("respawn and metrics timer handles are named and cleared", () => {
    const src = readFileSync(join(MAIN, "index.ts"), "utf8");
    expect(src).toMatch(/respawnTimer\s*=\s*setTimeout\(/);
    expect(src).toMatch(/clearTimeout\(respawnTimer\)/);
    expect(src).toMatch(/metricsTimer\s*=\s*setInterval\(/);
    expect(src).toMatch(/clearInterval\(metricsTimer\)/);
  });
});
