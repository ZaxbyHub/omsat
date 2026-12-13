import { describe, expect, it } from "vitest";
import {
  WINDOW_ID, type FakeWorker, h, flush, advanceUntil, RESTART_BOUND_MS,
  worker, boot, track,
} from "./engine-supervision-fixture";

describe("worker stage ownership", { timeout: 120_000 }, () => {
  it("isolates snapshots across replacement, rejects malformed events, and clears on failure", async () => {
    await boot();
    const old = worker(0);
    old.ready();
    await flush();
    const readInfo = async () => {
      const handler = h.ipcHandlers.get("omsat:getBackendInfo")!;
      return await handler({ sender: { id: WINDOW_ID, isDestroyed: () => false } }) as {
        ready: boolean; stages?: { vad: string; abbreviations: string; spelling: string };
      };
    };
    const sendStages = (source: FakeWorker, backend: string, stages: object) =>
      source.emitLine({ id: "worker-event", type: "event", payload: { kind: "stages", backend, stages }, v: 1 });
    const oldStages = { vad: "missing", abbreviations: "disabled", spelling: "disabled" };
    const nextStages = { vad: "active", abbreviations: "active", spelling: "failed" };
    sendStages(old, "sherpa", oldStages);
    await flush();
    expect((await readInfo()).stages).toEqual(oldStages);

    old.kill = (signal?: string | number): boolean => { old.signals.push(signal); return true; };
    const restart = h.ipcHandlers.get("omsat:restartBackend")!;
    const done = track(restart({ sender: { id: WINDOW_ID, isDestroyed: () => false } }) as Promise<unknown>);
    await advanceUntil(() => h.workers.length >= 2, RESTART_BOUND_MS);
    await advanceUntil(() => done.settled, RESTART_BOUND_MS);
    const replacement = worker(1);
    replacement.emitLine({ id: "worker-event", type: "event", payload: { kind: "ready", backend: "openvino" }, v: 1 });
    await flush();
    expect((await readInfo()).stages).toBeUndefined();
    const statusesBefore = h.statuses.length;
    sendStages(old, "sherpa", oldStages);
    sendStages(replacement, "openvino", { ...nextStages, vad: "invalid" });
    await flush();
    expect((await readInfo()).stages).toBeUndefined();
    sendStages(replacement, "openvino", nextStages);
    await flush();
    expect((await readInfo()).stages).toEqual(nextStages);
    expect(h.statuses.slice(statusesBefore).filter((status) => status.status === "ready")).toHaveLength(1);
    expect(h.statuses[h.statuses.length - 1]).toMatchObject({ stagesChanged: true });
    replacement.emitLine({ id: "worker-event", type: "event", payload: { kind: "backend-status", status: "error", message: "synthetic" }, v: 1 });
    await flush();
    expect((await readInfo()).stages).toBeUndefined();
    expect((await readInfo()).ready).toBe(false);
  });
});
