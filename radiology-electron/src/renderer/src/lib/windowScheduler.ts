// Overlapping-window schedule for live dictation.
//
// The recorder decodes 20 s windows every 18 s. Neighbouring windows share
// 2 s; each request names the span of its window whose words it owns, from
// the midpoint of the overlap with the previous window to the midpoint of the
// overlap with the next, so every word is emitted once and never from the
// edge of a window, where the model has the least context. On Corti medical
// dictation this decoded at 8.01% WER against 12.85% for the old 8 s chunks
// with no overlap.
//
// Committed windows only arrive every 18 s, so between them the recorder asks
// for a draft: the audio gathered so far for the next window, keeping the same
// owned span. A draft is display-only and is replaced when its window commits.
//
// Everything here is counted in samples, not wall time, so the schedule is
// exact whatever the callback timing. Pure and synchronous: no React, no IPC.

import type { KeepRange } from '../../../preload/electronAPI';

export const SAMPLE_RATE = 16000;
export const WINDOW_SECONDS = 20;
export const STRIDE_SECONDS = 18;
export const DRAFT_INTERVAL_SECONDS = 6;
/** Below this much new owned audio a draft is not worth a decode. */
export const MIN_DRAFT_SECONDS = 1.5;

const HALF_OVERLAP_SECONDS = (WINDOW_SECONDS - STRIDE_SECONDS) / 2;

export interface WindowRequest {
  kind: 'commit' | 'draft';
  /** The window's audio, a copy the caller owns. */
  samples: Float32Array;
  keep: KeepRange;
  /** Index of the commit that owns this audio (0-based). A draft carries the
   * index of the commit that will replace it. */
  index: number;
}

export class WindowScheduler {
  private readonly windowLen = WINDOW_SECONDS * SAMPLE_RATE;
  private readonly strideLen = STRIDE_SECONDS * SAMPLE_RATE;
  // Audio of the pending window, from its first sample. Never longer than
  // one window: a full window is emitted and shifted by one stride at once.
  private readonly buf = new Float32Array(WINDOW_SECONDS * SAMPLE_RATE);
  private len = 0;
  private commits = 0;
  private samplesSinceDraft = 0;
  private finished = false;
  // After a New Session clear mid-recording: the pending window owns no audio
  // before this sample (relative to its start), so nothing said before the
  // clear can reach the new session. Shifted with the window; 0 = no clear.
  private clearFrom = 0;

  /** Commits emitted so far; also the index of the next commit. */
  get commitCount(): number {
    return this.commits;
  }

  /** Seconds of audio buffered for the pending window. */
  get pendingSeconds(): number {
    return this.len / SAMPLE_RATE;
  }

  /** Append captured audio; returns every window it completed, in order. */
  push(data: Float32Array): WindowRequest[] {
    if (this.finished) return [];
    const out: WindowRequest[] = [];
    let offset = 0;
    while (offset < data.length) {
      const n = Math.min(this.windowLen - this.len, data.length - offset);
      this.buf.set(data.subarray(offset, offset + n), this.len);
      this.len += n;
      offset += n;
      this.samplesSinceDraft += n;
      if (this.len === this.windowLen) {
        const request = this.emitCommit(false);
        if (request) out.push(request);
      }
    }
    return out;
  }

  /** The session was cleared: audio already captured belongs to the old
   * session and must not be owned by any later request. */
  markClear(): void {
    if (this.finished) return;
    this.clearFrom = this.len;
  }

  /** True when a draft would be useful now: enough audio since the last one,
   * and enough owned audio in the pending window. */
  draftDue(): boolean {
    return (
      !this.finished &&
      this.samplesSinceDraft >= DRAFT_INTERVAL_SECONDS * SAMPLE_RATE &&
      this.len - this.ownFromSeconds() * SAMPLE_RATE >= MIN_DRAFT_SECONDS * SAMPLE_RATE
    );
  }

  /** The pending window as a draft request, or null when there is too little
   * owned audio. Restarts the draft interval when it returns a request. */
  draft(): WindowRequest | null {
    if (this.finished) return null;
    if (this.len - this.ownFromSeconds() * SAMPLE_RATE < MIN_DRAFT_SECONDS * SAMPLE_RATE) return null;
    this.samplesSinceDraft = 0;
    return {
      kind: 'draft',
      samples: this.buf.slice(0, this.len),
      // Words starting past the window's ownership boundary (19 s) belong
      // to the next window; the draft must not preview them twice.
      keep: {
        keepFromS: this.ownFromSeconds(),
        keepToS: this.len > (STRIDE_SECONDS + HALF_OVERLAP_SECONDS) * SAMPLE_RATE
          ? STRIDE_SECONDS + HALF_OVERLAP_SECONDS
          : null,
      },
      index: this.commits,
    };
  }

  /** The last, partial window at the end of a recording, owning everything
   * to the end of the audio; null when it would own nothing. The scheduler
   * accepts no more audio afterwards. */
  finish(): WindowRequest | null {
    if (this.finished) return null;
    this.finished = true;
    if (this.len === 0) return null;
    return this.emitCommit(true);
  }

  /** Where the pending window's owned span starts: the first window owns
   * from its start, later ones from the middle of the shared overlap. */
  private ownFromSeconds(): number {
    const base = this.commits === 0 ? 0 : HALF_OVERLAP_SECONDS;
    return Math.max(base, this.clearFrom / SAMPLE_RATE);
  }

  /** Emit the pending window and shift to the next one. Returns null when a
   * clear left the window owning nothing (it is still consumed, so the
   * schedule and indices stay aligned with the audio). */
  private emitCommit(final: boolean): WindowRequest | null {
    const keepFromS = this.ownFromSeconds();
    const keepToS = final ? null : STRIDE_SECONDS + HALF_OVERLAP_SECONDS;
    const owned = keepToS === null ? this.len > keepFromS * SAMPLE_RATE : keepFromS < keepToS;
    const request: WindowRequest | null = owned
      ? {
          kind: 'commit',
          samples: this.buf.slice(0, this.len),
          keep: { keepFromS, keepToS },
          index: this.commits,
        }
      : null;
    this.commits += 1;
    if (final) {
      this.len = 0;
      this.clearFrom = 0;
    } else {
      // The next window starts one stride in: keep the shared overlap.
      this.buf.copyWithin(0, this.strideLen, this.len);
      this.len -= this.strideLen;
      this.clearFrom = Math.max(0, this.clearFrom - this.strideLen);
    }
    // A fresh window has little owned audio; the next draft waits for it.
    this.samplesSinceDraft = DRAFT_INTERVAL_SECONDS * SAMPLE_RATE;
    return request;
  }
}

/** True when any 0.5 s frame of the owned span is louder than the silence
 * threshold. Frame-wise so a few spoken words in a long, mostly quiet window
 * are not averaged away. */
export function hasSpeech(samples: Float32Array, keep: KeepRange, threshold: number): boolean {
  const frame = SAMPLE_RATE / 2;
  const start = Math.max(0, Math.floor(keep.keepFromS * SAMPLE_RATE));
  const end = keep.keepToS === null ? samples.length : Math.min(samples.length, Math.ceil(keep.keepToS * SAMPLE_RATE));
  for (let a = start; a < end; a += frame) {
    const b = Math.min(end, a + frame);
    let sum = 0;
    for (let i = a; i < b; i++) sum += samples[i] * samples[i];
    if (b > a && Math.sqrt(sum / (b - a)) >= threshold) return true;
  }
  return false;
}
