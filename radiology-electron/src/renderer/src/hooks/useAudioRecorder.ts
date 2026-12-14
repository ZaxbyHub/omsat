import { useState, useRef, useCallback, useEffect } from 'react';
import { useAppStore } from '../stores/appStore';
import { quantizeLevel } from '../lib/audioLevel';
import { WindowScheduler, hasSpeech, STRIDE_SECONDS, type WindowRequest } from '../lib/windowScheduler';

export type CaptureAttemptStatus = {
  phase: 'starting' | 'recording' | 'stopped' | 'failed';
  device?: string;
  message?: string;
  retryable?: boolean;
};

interface UseAudioRecorderProps {
  onTranscription?: (text: string) => void;
  onCaptureLoss?: (message: string, replacementKey?: string) => void;
}

interface CaptureAttempt {
  id: number;
  reviewId: number;
  device?: string;
  sampleCount: number;
  hasSpeech: boolean;
  disconnected: boolean;
  acceptingAudio: boolean;
  losses: { first: number; last: number; from: number; to: number }[];
}

// Live decoding uses overlapping windows (lib/windowScheduler.ts): 20 s of
// audio every 18 s, each request owning the words between the midpoints of
// its overlaps, plus a display-only draft of the pending window every ~6 s.
// The schedule is counted in samples, so it cannot drift from the audio, and
// the scheduler's buffer is one window by construction (the old chunk-era
// capacity flush has nothing left to guard).

// BUSY backpressure (issue #18, F-058b / A-transcribe-012): a window the
// backend declines with BUSY_TRY_LATER is retried with a bounded backoff
// instead of being silently discarded. Drafts are never retried.
const MAX_BUSY_RETRIES = 3;
const BUSY_RETRY_DELAY_MS = 1000;

// Silence threshold for the renderer-side VAD prefilter (A-transcribe-013),
// applied per 0.5 s frame of the owned span (see hasSpeech).
const SILENCE_RMS_THRESHOLD = 0.01;

// Review identities must survive recorder remounts while the note stays open.
let nextReviewAttemptId = 0;

export function useAudioRecorder({ onTranscription, onCaptureLoss }: UseAudioRecorderProps = {}) {
  const [audioLevel, setAudioLevel] = useState(0);
  const [captureStatus, setCaptureStatus] = useState<CaptureAttemptStatus | null>(null);
  const attemptNumberRef = useRef(0);
  const attemptRef = useRef<CaptureAttempt | null>(null);
  const onCaptureLossRef = useRef(onCaptureLoss);
  onCaptureLossRef.current = onCaptureLoss;
  const [error, setError] = useState<string | null>(null);
  const setProcessingChunk = useAppStore((s) => s.setProcessingChunk);
  const setRecording = useAppStore((s) => s.setRecording);
  const setRecordingStatus = useAppStore((s) => s.setRecordingStatus);
  const setRecorderNotice = useAppStore((s) => s.setRecorderNotice);
  const setDraftText = useAppStore((s) => s.setDraftText);

  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const filterRef = useRef<BiquadFilterNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  // EVERY in-flight window transcription, not just the latest: stop awaits
  // all of them so a window submitted early cannot append after the stop
  // (issue #18, F-061/PRR-003).
  const transcriptionPromisesRef = useRef<Set<Promise<void>>>(new Set());
  // Count of in-flight window submissions backing the Processing indicator
  // (review PRR-009): overlapping submits keep it truthy until the last one
  // settles. Drafts do not count.
  const processingCountRef = useRef(0);

  // Window schedule for the current recording (fresh per start).
  // Built once: useRef's argument is evaluated on every render, and a
  // scheduler holds a 20 s sample buffer.
  const [initialScheduler] = useState(() => new WindowScheduler());
  const schedulerRef = useRef(initialScheduler);
  // Committed windows are submitted one after another so their text always
  // lands in order, whatever the retry or inference timing.
  const commitChainRef = useRef<Promise<void>>(Promise.resolve());
  // Highest committed window index whose result has settled.
  const landedRef = useRef(-1);
  // Index of the commit that the visible draft previews, or null.
  const draftIndexRef = useRef<number | null>(null);
  // Start generation of the recording whose draft is in flight, or null.
  // Scoped to the recording: a draft still pending from a previous recording
  // must not block (or, when it settles, unblock) this recording's drafts.
  const draftInFlightRef = useRef<number | null>(null);
  // The last committed window's last kept word (the worker's key, with its
  // start converted to the NEXT window's seconds): sent with the next window
  // so a word both windows own at the seam is emitted once.
  const tailRef = useRef<{ index: number; text: string; startS: number } | null>(null);
  const audioLevelUpdateTimeRef = useRef<number>(0);

  // Stop-side re-entry latch: gates on the hook's OWN live resources, never
  // on the App-level store status (issue #18 plan, critic R1-2 — the stop
  // path must work when the hook is driven directly).
  const stopInFlightRef = useRef(false);
  // Set once the stop's own final window has been submitted: any later
  // submission (a window boundary crossing inside the await-all window) is
  // REFUSED, so nothing can be submitted after stop began (review PRR-005 —
  // probe-verified post-stop append).
  const stopRequestedRef = useRef(false);
  // Start generation: captured by each startRecording and bumped by every
  // stopRecording, so an out-of-band stop or disconnect invalidates an
  // in-flight start instead of racing it (issue #18 review finding 4).
  const startGenerationRef = useRef(0);
  // Late-bound reference to stopRecording so the disconnect handler defined
  // in startRecording can reach it without an ordering cycle.
  const stopRecordingRef = useRef<(() => Promise<void>) | null>(null);
  const releasedStreamsRef = useRef(new WeakSet<MediaStream>());

  const releaseStream = useCallback((stream: MediaStream) => {
    // A pending start may still have a reference to the stream detached
    // by an approved close. Both owners use the same release marker.
    if (releasedStreamsRef.current.has(stream)) return;
    releasedStreamsRef.current.add(stream);
    stream.getTracks().forEach(track => track.stop());
  }, []);

  const releaseCapture = useCallback((): AudioContext | null => {
    const stream = streamRef.current;
    const source = sourceRef.current;
    const filter = filterRef.current;
    const processor = processorRef.current;
    const analyser = analyserRef.current;
    const context = contextRef.current;

    streamRef.current = null;
    sourceRef.current = null;
    filterRef.current = null;
    processorRef.current = null;
    analyserRef.current = null;
    contextRef.current = null;

    if (processor) processor.onaudioprocess = null;
    if (stream) releaseStream(stream);
    source?.disconnect();
    filter?.disconnect();
    processor?.disconnect();
    analyser?.disconnect();
    return context;
  }, [releaseStream]);

  const discardRecording = useCallback(() => {
    // Native exit must never wait for inference or feed further audio to the
    // worker. Keep committed text intact until the window actually closes.
    startGenerationRef.current += 1;
    if (attemptRef.current) attemptRef.current.acceptingAudio = false;
    attemptRef.current = null;
    stopRequestedRef.current = true;
    stopInFlightRef.current = false;
    useAppStore.setState((state) => ({
      sessionEpoch: state.sessionEpoch + 1,
      handoffReview: { sessionEpoch: state.sessionEpoch + 1, outcome: 'unreviewed', losses: {} },
      draftText: '',
    }));
    const context = releaseCapture();
    if (context) void context.close().catch(() => undefined);
    setAudioLevel(0);
    setRecording(false);
  }, [releaseCapture, setRecording]);

  // A New Session clear mid-recording: audio already captured belongs to
  // the old session. The pending window stops owning it, the seam tail is
  // forgotten, and in-flight results are dropped by the epoch check.
  useEffect(
    () =>
      useAppStore.subscribe((state, prev) => {
        if (state.sessionEpoch === prev.sessionEpoch) return;
        schedulerRef.current.markClear();
        if (attemptRef.current) {
          attemptRef.current.sampleCount = 0;
          attemptRef.current.hasSpeech = false;
          attemptRef.current.losses = [];
        }
        tailRef.current = null;
        draftIndexRef.current = null;
      }),
    []
  );

  // The keep range to send for a window: the previous window's tail joins it
  // when that window committed and returned one.
  const keepWithTail = (request: WindowRequest) => {
    const tail = tailRef.current;
    return tail && tail.index === request.index - 1
      ? { ...request.keep, prevTail: { text: tail.text, startS: tail.startS } }
      : request.keep;
  };

  const track = useCallback((p: Promise<void>): Promise<void> => {
    transcriptionPromisesRef.current.add(p);
    void p.finally(() => transcriptionPromisesRef.current.delete(p));
    return p;
  }, []);

  // A committed window has settled (text appended, skipped, or failed): the
  // draft that previewed it is now stale.
  const settleCommit = useCallback((index: number) => {
    landedRef.current = Math.max(landedRef.current, index);
    if (draftIndexRef.current !== null && draftIndexRef.current <= index) {
      draftIndexRef.current = null;
      setDraftText('');
    }
  }, [setDraftText]);

  // Submit one committed window, queued behind the previous one.
  const submitCommit = useCallback((request: WindowRequest): Promise<void> => {
    // Refuse submissions once a stop has passed its own final window: the
    // await-all snapshot must stay complete (review PRR-005).
    if (stopRequestedRef.current) {
      return Promise.resolve();
    }
    const epochAtSubmit = useAppStore.getState().sessionEpoch;
    const captureAttempt = attemptRef.current;
    const ownsRequest = () => attemptRef.current === captureAttempt &&
      useAppStore.getState().sessionEpoch === epochAtSubmit;
    const settleCurrent = () => {
      if (ownsRequest()) settleCommit(request.index);
    };
    const reportLoss = () => {
      if (!captureAttempt || !ownsRequest()) return;
      const ranges = captureAttempt.losses;
      const last = ranges.at(-1);
      if (last && request.index <= last.last) return;
      const from = request.index * STRIDE_SECONDS + request.keep.keepFromS;
      const to = request.index * STRIDE_SECONDS + (request.keep.keepToS ?? request.samples.length / 16000);
      if (last && request.index === last.last + 1 && Math.abs(from - last.to) < 0.001) {
        last.last = request.index;
        last.to = to;
      } else {
        ranges.push({ first: request.index, last: request.index, from, to });
      }
      const interval = (range: CaptureAttempt['losses'][number]) =>
        `seconds ${range.from.toFixed(1)}–${range.to.toFixed(1)}`;
      const first = ranges[0];
      const message = ranges.length === 1 && first.first === first.last
        ? `Audio from take ${captureAttempt.id}, window ${first.first + 1} was lost (${interval(first)})`
        : `Audio from take ${captureAttempt.id} was lost in ${ranges.map((range) => {
          const windows = range.first === range.last
            ? `window ${range.first + 1}`
            : `windows ${range.first + 1}–${range.last + 1}`;
          return `${windows} (${interval(range)})`;
        }).join(', ')}`;
      useAppStore.setState((state) => {
        if (state.sessionEpoch !== epochAtSubmit || state.handoffReview.sessionEpoch !== epochAtSubmit) return state;
        return {
          handoffReview: {
            ...state.handoffReview,
            outcome: 'incomplete',
            losses: { ...state.handoffReview.losses, [`capture-loss:${captureAttempt.reviewId}`]: message },
          },
        };
      });
      if (onCaptureLossRef.current) onCaptureLossRef.current(message, `capture-loss:${captureAttempt.reviewId}`);
      else setRecorderNotice({ kind: 'dropped', text: message });
    };
    if (!hasSpeech(request.samples, request.keep, SILENCE_RMS_THRESHOLD)) {
      // Visible feedback instead of a silent vanish (issue #18, F-059).
      setRecorderNotice({ kind: 'silence', text: 'Quiet audio skipped — no speech detected' });
      const skipped = commitChainRef.current.then(settleCurrent);
      commitChainRef.current = skipped;
      return track(skipped);
    }

    if (captureAttempt) captureAttempt.hasSpeech = true;

    // Convert to WAV (16-bit PCM)
    const wavBuffer = encodeWAV(request.samples, 16000);

    const submit = async (attempt: number): Promise<void> => {
      if (!ownsRequest()) return;
      // In-flight counter, not a bare boolean: overlapping submits (a BUSY
      // retry chain crossing the next window boundary, or inference
      // latency > cadence) must keep the Processing indicator truthful
      // (review PRR-009 — probe-verified early flip with a bare boolean).
      processingCountRef.current += 1;
      setProcessingChunk(true);
      try {
        // Read at send time: the chain guarantees the previous window has
        // settled, so its tail (if any) is known.
        const result = await window.electronAPI.transcribeAudio(wavBuffer, keepWithTail(request));
        if (!ownsRequest()) return;
        if (result.tail && request.keep.keepToS !== null) {
          tailRef.current = {
            index: request.index,
            text: result.tail.text,
            startS: result.tail.start_s - STRIDE_SECONDS,
          };
        }
        if (result.text && onTranscription) {
          onTranscription(result.text);
        } else if (result.error === 'BUSY_TRY_LATER') {
          if (attempt < MAX_BUSY_RETRIES && streamRef.current) {
            // Constant text so repeats merge onto one toast; the attempt count is logged.
            console.warn(`[submitCommit] AI engine busy, retrying chunk (${attempt}/${MAX_BUSY_RETRIES})`);
            setRecorderNotice({ kind: 'busy', text: 'AI engine busy — retrying chunk' });
            await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_DELAY_MS));
            return submit(attempt + 1);
          }
          reportLoss();
        } else if (result.error) {
          console.error('[submitCommit] Backend error:', result.error);
          reportLoss();
          if (!onCaptureLossRef.current) {
            setError(result.code
              ? `Transcription failed: ${result.code} - ${result.error}`
              : `Transcription failed: ${result.error}`);
          }
        }
      } catch (err) {
        if (!ownsRequest()) return;
        console.error('[submitCommit] Transcription error:', err);
        reportLoss();
        if (!onCaptureLossRef.current) {
          const detail = err instanceof Error ? err.message : String(err);
          setError(`Transcription failed: ${detail}`);
        }
      } finally {
        processingCountRef.current -= 1;
        if (processingCountRef.current <= 0) {
          processingCountRef.current = 0;
          setProcessingChunk(false);
        }
      }
    };

    const queued = commitChainRef.current
      .then(() => submit(1))
      .finally(settleCurrent);
    commitChainRef.current = queued.catch(() => undefined);
    return track(queued);
  }, [onTranscription, setProcessingChunk, setRecorderNotice, settleCommit, track]);

  // Ask for a draft of the pending window when one is due and the engine is
  // idle. Best effort: never retried, errors ignored, and a result that
  // arrives after its window committed (or after a clear or stop) is dropped.
  const maybeDraft = useCallback(() => {
    if (
      stopRequestedRef.current ||
      draftInFlightRef.current === startGenerationRef.current ||
      processingCountRef.current > 0
    ) return;
    const scheduler = schedulerRef.current;
    if (!scheduler.draftDue()) return;
    const request = scheduler.draft();
    if (!request || !hasSpeech(request.samples, request.keep, SILENCE_RMS_THRESHOLD)) return;
    const epochAtSubmit = useAppStore.getState().sessionEpoch;
    // A draft belongs to this recording: a stop or a new start bumps the
    // generation, so a late answer can never surface in the next recording.
    const generationAtSubmit = startGenerationRef.current;
    draftInFlightRef.current = generationAtSubmit;
    void window.electronAPI
      .transcribeAudio(encodeWAV(request.samples, 16000), keepWithTail(request))
      .then((result) => {
        if (
          stopRequestedRef.current ||
          startGenerationRef.current !== generationAtSubmit ||
          useAppStore.getState().sessionEpoch !== epochAtSubmit ||
          request.index <= landedRef.current ||
          typeof result?.text !== 'string'
        ) {
          return;
        }
        draftIndexRef.current = request.index;
        setDraftText(result.text.trim());
      })
      .catch(() => undefined)
      .finally(() => {
        if (draftInFlightRef.current === generationAtSubmit) draftInFlightRef.current = null;
      });
  }, [setDraftText]);

  // The recording's last, partial window (stop path).
  const flushFinal = useCallback((): Promise<void> => {
    const request = schedulerRef.current.finish();
    return request ? submitCommit(request) : track(commitChainRef.current);
  }, [submitCommit, track]);

  const stopRecording = useCallback(async (): Promise<void> => {
    if (stopInFlightRef.current) return;
    if (!streamRef.current && !contextRef.current) {
      // Idempotent no-op — but if a start was in flight it has been
      // superseded (the generation bump below runs at every real stop), so
      // land the store idle and release the toggle latch instead of leaving
      // the record button dead-locked in 'stopping' (review finding 4).
      // While a start is still attaching resources ('starting') a stop must
      // NOT release anything — the start's own terminal writer owns that.
      if (useAppStore.getState().recordingStatus !== 'starting') {
        setRecording(false);
      }
      return;
    }
    stopInFlightRef.current = true;
    const stoppedAttempt = attemptRef.current;
    const stoppedEpoch = useAppStore.getState().sessionEpoch;
    let cleanupFailed = false;
    if (stoppedAttempt) stoppedAttempt.acceptingAudio = false;
    const stopGeneration = ++startGenerationRef.current;
    try {
      setRecordingStatus('stopping');

      // Submit the last, partial window, then wait for EVERY in-flight
      // window transcription — not just the latest one (issue #18, PRR-003).
      await flushFinal();
      if (startGenerationRef.current !== stopGeneration) return;
      if (stoppedAttempt?.sampleCount === 0) {
        setRecorderNotice({ kind: 'info', text: `No audio captured for take ${stoppedAttempt.id}` });
      } else if (stoppedAttempt && !stoppedAttempt.hasSpeech) {
        setRecorderNotice({ kind: 'silence', text: `No speech detected for take ${stoppedAttempt.id} — quiet audio skipped` });
      }
      // From here on, refuse NEW submissions: a window boundary crossing
      // inside the await-all window must not add a window that stop will
      // never await (review PRR-005).
      stopRequestedRef.current = true;
      if (transcriptionPromisesRef.current.size > 0) {
        await Promise.allSettled([...transcriptionPromisesRef.current]);
      }
      if (startGenerationRef.current !== stopGeneration) return;

      const context = releaseCapture();
      if (context) {
        try {
          await context.close();
        } catch {
          cleanupFailed = true;
        }
      }
      if (startGenerationRef.current !== stopGeneration) return;

      await window.electronAPI.stopRecording();
    } catch (err) {
      if (startGenerationRef.current !== stopGeneration) return;
      // Stop failures are surfaced, never thrown: the recorder must always
      // land idle (issue #18 plan, FSM transition stopping→idle incl. failure).
      cleanupFailed = true;
      console.error('[useAudioRecorder] stopRecording failed:', err);
      setRecorderNotice({ kind: 'info', text: 'Recording stopped with cleanup errors' });
    } finally {
      if (startGenerationRef.current === stopGeneration) {
        setAudioLevel(0);
        // The final window has committed (or failed): no draft outlives stop.
        draftIndexRef.current = null;
        setDraftText('');
        if (stoppedAttempt && attemptRef.current === stoppedAttempt) {
          useAppStore.setState((state) => {
            if (state.sessionEpoch !== stoppedEpoch || state.handoffReview.sessionEpoch !== stoppedEpoch) return state;
            const losses = { ...state.handoffReview.losses };
            if (cleanupFailed) {
              losses[`capture-cleanup:${stoppedAttempt.reviewId}`] =
                `Recording cleanup failed for take ${stoppedAttempt.id}`;
            }
            const outcome = Object.keys(losses).length > 0 ? 'incomplete'
              : stoppedAttempt.sampleCount === 0 ? 'empty'
                : stoppedAttempt.hasSpeech ? 'ready' : 'quiet';
            return { handoffReview: { sessionEpoch: stoppedEpoch, outcome, losses } };
          });
        }
        setRecording(false);
        if (stoppedAttempt && attemptRef.current === stoppedAttempt) {
          setCaptureStatus({
            phase: 'stopped',
            device: stoppedAttempt.device,
            message: stoppedAttempt.disconnected ? 'Microphone disconnected' : undefined,
            retryable: stoppedAttempt.disconnected,
          });
          attemptRef.current = null;
        }
        stopInFlightRef.current = false;
      }
    }
  }, [flushFinal, releaseCapture, setDraftText, setRecording, setRecordingStatus, setRecorderNotice]);

  stopRecordingRef.current = stopRecording;

  const startRecording = useCallback(async (deviceId?: string) => {
    // Every acquired resource is hoisted so the failure cleanup can tell
    // "still mine" from "replaced by a newer generation" (review round-2 Q1).
    let stream: MediaStream | null = null;
    // Generation-scoped handles for the failure cleanup: identity is compared
    // through `mine` so a superseded start can never tear down a newer
    // generation's graph (review round-2 Q1).
    const mine: {
      context?: AudioContext;
      source?: MediaStreamAudioSourceNode;
      filter?: BiquadFilterNode;
      processor?: ScriptProcessorNode;
    } = {};
    const myGeneration = ++startGenerationRef.current;
    const captureAttempt: CaptureAttempt = {
      id: ++attemptNumberRef.current,
      reviewId: ++nextReviewAttemptId,
      sampleCount: 0,
      hasSpeech: false,
      disconnected: false,
      acceptingAudio: true,
      losses: [],
    };
    attemptRef.current = captureAttempt;
    useAppStore.setState((state) => ({
      handoffReview: {
        ...state.handoffReview,
        outcome: Object.keys(state.handoffReview.losses).length ? 'incomplete' : 'unreviewed',
      },
    }));
    setCaptureStatus({ phase: 'starting' });
    try {
      setError(null);
      setRecorderNotice(null);
      setRecordingStatus('starting');
      stopRequestedRef.current = false;
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }
      });
      if (startGenerationRef.current !== myGeneration) {
        throw new Error('Recording start superseded before capture opened');
      }
      streamRef.current = stream;
      const audioTrack = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks()[0] : undefined;
      captureAttempt.device = typeof audioTrack?.label === 'string' && audioTrack.label.trim()
        ? audioTrack.label : 'Microphone';

      // Disconnect detection (issue #18, F-072): an unplugged or OS-muted
      // microphone transitions the recorder to idle with a visible notice
      // instead of silently capturing silence. Tolerates any event shape,
      // and events from a SUPERSEDED start are ignored (review finding 4).
      const handleDisconnected = () => {
        if (startGenerationRef.current !== myGeneration || attemptRef.current !== captureAttempt || captureAttempt.disconnected) return;
        captureAttempt.disconnected = true;
        setCaptureStatus({ phase: 'stopped', device: captureAttempt.device, message: 'Microphone disconnected', retryable: true });
        const message = 'Microphone disconnected — recording stopped';
        useAppStore.setState((state) => ({
          handoffReview: {
            ...state.handoffReview,
            outcome: 'incomplete',
            losses: {
              ...state.handoffReview.losses,
              [`capture-disconnect:${captureAttempt.reviewId}`]: `${message} (take ${captureAttempt.id})`,
            },
          },
        }));
        // Publish before flushing the final window, which may itself report silence.
        if (onCaptureLossRef.current) onCaptureLossRef.current(`${message} (take ${captureAttempt.id})`);
        else setRecorderNotice({ kind: 'disconnected', text: message });
        void stopRecordingRef.current?.();
      };
      stream.getTracks().forEach((track) => {
        track.addEventListener('ended', handleDisconnected);
        track.addEventListener('mute', handleDisconnected);
      });

      // Initialize Audio Context with type guard for cross-browser compatibility
      const AudioContextClass = ('AudioContext' in window)
        ? window.AudioContext
        : ('webkitAudioContext' in window)
          ? (window as any).webkitAudioContext
          : null;
      if (!AudioContextClass) {
        throw new Error('AudioContext not supported in this browser');
      }
      const context = new AudioContextClass({ sampleRate: 16000 }); // MedASR expects 16kHz
      mine.context = context;
      // Register in the ref BEFORE the first await: a resume() rejection must
      // find the context owned by this start so the catch teardown closes it
      // (review PRR-001 — probe-verified leak when assigned after the await).
      contextRef.current = context;

      if (context.state === 'suspended') {
        await context.resume();
      }
      if (startGenerationRef.current !== myGeneration || contextRef.current !== context) {
        throw new Error('Recording start superseded before capture resumed');
      }

      // Sample-rate truth (issue #18, A-recorder-026): the encode path
      // stamps the WAV header with this constant, so anything other than
      // the negotiated rate means a mis-headered file. Fail closed here —
      // the cleanup below releases the mic and the rethrow surfaces the
      // reason in the recorder banner.
      if (context.sampleRate !== 16000) {
        throw new Error(`Audio device opened at ${context.sampleRate}Hz but this build requires a 16000Hz capture context`);
      }

      const source = context.createMediaStreamSource(stream);
      mine.source = source;
      sourceRef.current = source;

      // High-pass filter to remove rumble; cutoff is a persisted setting
      // (issue #18, LOW-17 — was a hardcoded literal).
      const highpassHz = useAppStore.getState().highpassHz;
      const filter = context.createBiquadFilter();
      mine.filter = filter;
      filter.type = 'highpass';
      filter.frequency.value = highpassHz;
      filterRef.current = filter;
      source.connect(filter);

      // Audio Level Meter
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      filter.connect(analyser);
      analyserRef.current = analyser;

      // Processor for raw PCM access.
      // Buffer size 4096 = ~0.25s at 16kHz
      // Shared accumulation: window scheduling, drafts, and the throttled
      // (quantized) level meter live in ONE place (issue #17).
      const accumulateSamples = (data: Float32Array) => {
        if (attemptRef.current !== captureAttempt || !captureAttempt.acceptingAudio ||
            processorRef.current !== mine.processor || startGenerationRef.current !== myGeneration) return;
        captureAttempt.sampleCount += data.length;
        const now = Date.now();
        // The scheduler copies the samples into its own buffer (AudioBuffer
        // channel data is a live view into a reused buffer), and its buffer
        // is one window by construction, so it cannot grow without bound.
        for (const request of schedulerRef.current.push(data)) {
          submitCommit(request).catch(console.error);
        }
        maybeDraft();

        // Update audio level for UI (throttled to 100ms; quantized to 8 bands
        // so steady-state levels commit identical state and React skips the
        // re-render).
        if (!audioLevelUpdateTimeRef.current || now - audioLevelUpdateTimeRef.current > 100) {
          const dataArray = new Uint8Array(analyser.frequencyBinCount);
          analyser.getByteFrequencyData(dataArray);
          const average = dataArray.reduce((a, b) => a + b) / dataArray.length;
          setAudioLevel(quantizeLevel(average));
          audioLevelUpdateTimeRef.current = now;
        }
      };

      const processor = context.createScriptProcessor(4096, 1, 1);
      mine.processor = processor;
      processorRef.current = processor;
      filter.connect(processor);
      // The ScriptProcessor spec requires a destination connection to pump,
      // but the mic graph must never reach the speakers: onaudioprocess never
      // writes the node's output buffer, so only digital silence flows to
      // outputDest (issue #18, C13).
      const outputDest = context.destination;
      processor.connect(outputDest);
      // Fresh window schedule BEFORE the handler can ever fire: audio left
      // in a previous recording's scheduler must never open this one
      // (review finding 5).
      schedulerRef.current = new WindowScheduler();
      commitChainRef.current = Promise.resolve();
      landedRef.current = -1;
      draftIndexRef.current = null;
      tailRef.current = null;
      setDraftText('');
      processor.onaudioprocess = (e) => {
        accumulateSamples(e.inputBuffer.getChannelData(0));
      };

      // Notify backend to start worker if needed
      await window.electronAPI.startRecording();

      // A stop or disconnect that raced this start invalidated the
      // generation: do NOT come up recording over a torn-down graph
      // (review finding 4). The catch below cleans up and lands idle.
      if (startGenerationRef.current !== myGeneration || contextRef.current !== mine.context) {
        throw new Error('Recording start superseded by a stop or disconnect');
      }

      setRecording(true);
      setCaptureStatus({ phase: 'recording', device: captureAttempt.device });

    } catch (err) {
      console.error('Failed to start recording:', err);
      // Release EVERY resource THIS start acquired — no mic leak on any
      // post-acquisition failure (issue #18, F-055/PRR-022) — then rethrow so
      // the caller's catch runs and the failure is visible (F-055a).
      // Ownership guard (review round-2 Q1): each teardown step touches only
      // a ref that still points at THIS start's object; a newer generation's
      // graph is never torn down by a superseded start.
      if (stream) {
        if (streamRef.current === stream) streamRef.current = null;
        releaseStream(stream);
      }
      if (sourceRef.current === mine.source && mine.source) {
        mine.source.disconnect();
        sourceRef.current = null;
      }
      if (filterRef.current === mine.filter && mine.filter) {
        mine.filter.disconnect();
        filterRef.current = null;
      }
      if (processorRef.current === mine.processor && mine.processor) {
        mine.processor.disconnect();
        processorRef.current = null;
      }
      if (contextRef.current === mine.context && mine.context) {
        contextRef.current = null;
        await mine.context.close().catch(() => undefined);
      }
      // Store writes only when this start still owns the generation — a
      // superseded start's failure must not release the latch or idle the
      // store out from under the newer start (review round-2 Q1).
      if (startGenerationRef.current === myGeneration) {
        const detail = err instanceof Error ? err.message : 'Microphone access failed';
        // App reports the specific rejection through a persistent assertive toast.
        // The status bar keeps the single retry action without repeating the reason.
        const message = onCaptureLossRef.current ? undefined : detail;
        setCaptureStatus({ phase: 'failed', device: captureAttempt.device, message, retryable: true });
        setRecording(false);
        if (!onCaptureLossRef.current) setError('Failed to access microphone');
        throw err;
      } else if (!onCaptureLossRef.current) {
        // Preserve the direct-hook rejection contract for a superseded start.
        throw err;
      }
    }
  }, [submitCommit, maybeDraft, releaseStream, setDraftText, setRecording, setRecordingStatus, setRecorderNotice]);

  // Helper: Encode Float32Array to 16-bit PCM WAV ArrayBuffer.
  // Bulk conversion (issue #18, M9): one typed-array view over the data
  // region replaces the per-sample DataView writes.
  const encodeWAV = (samples: Float32Array, sampleRate: number) => {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);

    // RIFF identifier
    writeString(view, 0, 'RIFF');
    // RIFF chunk length
    view.setUint32(4, 36 + samples.length * 2, true);
    // WAVE identifier
    writeString(view, 8, 'WAVE');
    // fmt chunk identifier
    writeString(view, 12, 'fmt ');
    // fmt chunk length
    view.setUint32(16, 16, true);
    // Sample format (1 is PCM)
    view.setUint16(20, 1, true);
    // Channel count
    view.setUint16(22, 1, true);
    // Sample rate
    view.setUint32(24, sampleRate, true);
    // Byte rate (sampleRate * blockAlign)
    view.setUint32(28, sampleRate * 2, true);
    // Block align (channelCount * bytesPerSample)
    view.setUint16(32, 2, true);
    // Bits per sample
    view.setUint16(34, 16, true);
    // data chunk identifier
    writeString(view, 36, 'data');
    // data chunk length
    view.setUint32(40, samples.length * 2, true);

    // Write PCM samples in bulk
    const pcm = new Int16Array(buffer, 44, samples.length);
    for (let i = 0; i < samples.length; i++) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }

    return new Uint8Array(buffer); // Convert to Uint8Array for IPC
  };

  const writeString = (view: DataView, offset: number, string: string) => {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  };

  return {
    startRecording,
    stopRecording,
    discardRecording,
    audioLevel,
    captureStatus,
    error,
    clearError: () => setError(null),
  };
}
