import { BackendStagesSchema } from "./protocol-reader";
import type { BackendStages, InferenceBackend } from "../shared/backend";

/** The snapshot belongs to the currently adopted worker, never to an old pipe. */
export function createWorkerStageSnapshot() {
  let owner: number | null = null;
  let stages: BackendStages | undefined;
  return {
    clear(): void {
      owner = null;
      stages = undefined;
    },
    update(activeId: number | undefined, sourceId: number | undefined, backend: InferenceBackend, payload: Record<string, unknown>): boolean {
      if (activeId === undefined || sourceId !== activeId || payload.backend !== backend) return false;
      const parsed = BackendStagesSchema.safeParse(payload.stages);
      if (!parsed.success) return false;
      owner = activeId;
      stages = parsed.data;
      return true;
    },
    get(activeId: number | undefined): BackendStages | undefined {
      return activeId !== undefined && activeId === owner ? stages : undefined;
    },
  };
}
