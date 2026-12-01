/**
 * Keep range for overlapping-window transcription.
 *
 * The recorder sends overlapping audio windows; each request names the span
 * of its window, in seconds from the window start, whose words it owns. The
 * worker decodes the whole window (the overlap is context) and returns only
 * the words that start inside the span. `keepToS: null` means "to the end".
 *
 * `prevTail` is the previous window's last kept unit (the worker's
 * normalized key and its start, converted to THIS window's seconds). A word
 * whose start moves by a frame between the two windows' contexts can land in
 * both owned spans; the worker drops this window's first unit when it
 * matches the tail at the seam.
 */
export interface KeepRange {
	keepFromS: number;
	keepToS: number | null;
	prevTail?: { text: string; startS: number };
}

const MAX_TAIL_TEXT = 200;

function isPrevTail(value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const keys = Object.keys(value);
	if (keys.length !== 2 || !keys.includes("text") || !keys.includes("startS")) return false;
	const { text, startS } = value as Record<string, unknown>;
	return (
		typeof text === "string" &&
		text.length <= MAX_TAIL_TEXT &&
		typeof startS === "number" &&
		Number.isFinite(startS)
	);
}

export function isKeepRange(value: unknown): value is KeepRange {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const keys = Object.keys(value);
	if (keys.some((k) => k !== "keepFromS" && k !== "keepToS" && k !== "prevTail")) return false;
	const { keepFromS, keepToS, prevTail } = value as Record<string, unknown>;
	if ("prevTail" in value && !isPrevTail(prevTail)) return false;
	if (typeof keepFromS !== "number" || !Number.isFinite(keepFromS) || keepFromS < 0) return false;
	if (keepToS === null) return true;
	return typeof keepToS === "number" && Number.isFinite(keepToS) && keepToS > keepFromS;
}

/** The audio-header payload the Python worker reads (parse_keep_range,
 * parse_prev_tail). */
export function keepRangePayload(range: KeepRange): Record<string, number | string | null> {
	const payload: Record<string, number | string | null> = {
		keep_from_s: range.keepFromS,
		keep_to_s: range.keepToS,
	};
	if (range.prevTail) {
		payload.prev_tail_text = range.prevTail.text;
		payload.prev_tail_start_s = range.prevTail.startS;
	}
	return payload;
}
