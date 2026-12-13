/**
 * Inference-backend name resolution shared by the Electron main process
 * (issue #39, F-086): main used to compare raw process.env values while the
 * Python worker lowercases its capture — mixed-case values loaded sherpa but
 * reported OpenVINO.
 *
 * Semantics mirror the worker's canonicalization exactly
 * (inference_worker.py: "(os.getenv(...) or 'sherpa').strip().lower()" then
 * '"sherpa" if _raw in ("", "sherpa") else "openvino"') so both sides always
 * agree, and the result is always a real backend name (the worker dispatches
 * == "sherpa" else openvino — there is no third backend).
 */

export type InferenceBackend = "sherpa" | "openvino";

export function resolveBackend(raw: string | null | undefined): InferenceBackend {
	const normalized = (raw ?? "").trim().toLowerCase();
	return normalized === "" || normalized === "sherpa" ? "sherpa" : "openvino";
}

/** Status observed when the current worker initialized an optional stage. */
export type StageState = "active" | "disabled" | "missing" | "failed" | "unknown";
export interface BackendStages {
  vad: StageState;
  abbreviations: StageState;
  spelling: StageState;
}
