import { useState, useRef, useCallback } from 'react';
import { useAppStore } from '../stores/appStore';
import { quantizeLevel } from '../lib/audioLevel';

interface UseAudioRecorderProps {
  onTranscription?: (text: string) => void;
}

// Chunk cadence constants (issue #18, F-058): the buffer capacity is DERIVED
// from the documented chunk duration so the two can never drift again. The
// docs (README.md, API.md) promise 8-second chunks; the +4096 margin holds
// one ScriptProcessor callback so the bounds branch never fires before the
// timer on continuous audio.
const CHUNK_DURATION_MS = 8000;
const MAX_AUDIO_BUFFER = Math.ceil(16000 * CHUNK_DURATION_MS / 1000) + 4096;

// BUSY backpressure (issue #18, F-058b / A-transcribe-012): a chunk the
// backend declines with BUSY_TRY_LATER is retried with a bounded backoff
// instead of being silently discarded.
const MAX_BUSY_RETRIES = 3;
const BUSY_RETRY_DELAY_MS = 1000;

// Silence threshold for the renderer-side VAD prefilter (A-transcribe-013).
const SILENCE_RMS_THRESHOLD = 0.01;

export function useAudioRecorder({ onTranscription }: UseAudioRecorderProps = {}) {
  const [audioLevel, setAudioLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const setProcessingChunk = useAppStore((s) => s.setProcessingChunk);
  const setRecording = useAppStore((s) => s.setRecording);
  const setRecordingStatus = useAppStore((s) => s.setRecordingStatus);
  const setRecorderNotice = useAppStore((s) => s.setRecorderNotice);

  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const filterRef = useRef<BiquadFilterNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  // EVERY in-flight chunk transcription, not just the latest: stop awaits
  // all of them so a chunk flushed early cannot append after the stop
  // (issue #18, F-061/PRR-003).
  const transcriptionPromisesRef = useRef<Set<Promise<void>>>(new Set());
  // Count of in-flight chunk submissions backing the Processing indicator
  // (review PRR-009): overlapping submits keep it truthy until the last one
  // settles.
  const processingCountRef = useRef(0);

  // Buffer for accumulation
  const audioBufferRef = useRef<Float32Array[]>([]);
  const bufferLengthRef = useRef(0);
  const lastChunkTimeRef = useRef(0);
  const audioLevelUpdateTimeRef = useRef<number>(0);

  // Stop-side re-entry latch: gates on the hook's OWN live resources, never
  // on the App-level store status (issue #18 plan, critic R1-2 — the stop
  // path must work when the hook is driven directly).
  const stopInFlightRef = useRef(false);
  // Set once the stop's own final flush has run: any flushChunk call after
  // this point (an 8s cadence or capacity boundary crossing inside the
  // await-all window) is REFUSED, so no chunk can be submitted after stop
  // began (review PRR-005 — probe-verified post-stop append).
  const stopRequestedRef = useRef(false);
  // Start generation: captured by each startRecording and bumped by every
  // stopRecording, so an out-of-band stop or disconnect invalidates an
  // in-flight start instead of racing it (issue #18 review finding 4).
  const startGenerationRef = useRef(0);
  // Late-bound reference to stopRecording so the disconnect handler defined
  // in startRecording can reach it without an ordering cycle.
  const stopRecordingRef = useRef<(() => Promise<void>) | null>(null);

  // flushChunk must be defined before startRecording since it's called inside startRecording
  const flushChunk = useCallback((): Promise<void> => {
    // Refuse submissions once a stop has passed its own final flush: the
    // await-all snapshot must stay complete (review PRR-005).
    if (stopRequestedRef.current) {
      return Promise.resolve();
    }
    const track = (p: Promise<void>): Promise<void> => {
      transcriptionPromisesRef.current.add(p);
      void p.finally(() => transcriptionPromisesRef.current.delete(p));
      return p;
    };

    if (bufferLengthRef.current === 0) {
      return track(Promise.resolve());
    }

    // Flatten buffer
    const fullBuffer = new Float32Array(bufferLengthRef.current);
    let offset = 0;
    for (const chunk of audioBufferRef.current) {
      fullBuffer.set(chunk, offset);
      offset += chunk.length;
    }

    // Reset buffer immediately to continue recording without gap
    audioBufferRef.current = [];
    bufferLengthRef.current = 0;

    // Simple VAD: Check RMS
    let sum = 0;
    for (let i = 0; i < fullBuffer.length; i++) {
      sum += fullBuffer[i] * fullBuffer[i];
    }
    const rms = Math.sqrt(sum / fullBuffer.length);

    if (rms < SILENCE_RMS_THRESHOLD) {
      // Visible feedback instead of a silent vanish (issue #18, F-059).
      setRecorderNotice({ kind: 'silence', text: 'Quiet audio skipped — no speech detected' });
      return track(Promise.resolve());
    }

    // Convert to WAV (16-bit PCM)
    const wavBuffer = encodeWAV(fullBuffer, 16000);

    // Session epoch at SUBMIT time: a result whose IPC resolves after a
    // clear belongs to a prior session and must be dropped (issue #18, F-061).
    const epochAtSubmit = useAppStore.getState().sessionEpoch;

    const submit = async (attempt: number): Promise<void> => {
      // In-flight counter, not a bare boolean: overlapping submits (a BUSY
      // retry chain crossing the next 8s cadence boundary, or inference
      // latency > cadence) must keep the Processing indicator truthful
      // (review PRR-009 — probe-verified early flip with a bare boolean).
      processingCountRef.current += 1;
      setProcessingChunk(true);
      try {
        const result = await window.electronAPI.transcribeAudio(wavBuffer);
        if (useAppStore.getState().sessionEpoch !== epochAtSubmit) {
          return;
        }
        if (result.text && onTranscription) {
          onTranscription(result.text);
        } else if (result.error === 'BUSY_TRY_LATER') {
          if (attempt < MAX_BUSY_RETRIES && streamRef.current) {
            setRecorderNotice({
              kind: 'busy',
              text: `AI engine busy — retrying chunk (${attempt}/${MAX_BUSY_RETRIES})`,
            });
            await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_DELAY_MS));
            return submit(attempt + 1);
          }
          setRecorderNotice({ kind: 'busy', text: 'Chunk dropped — backend stayed busy' });
        } else if (result.error) {
          console.error('[flushChunk] Backend error:', result.error);
          setError(
            result.code
              ? `Transcription failed: ${result.code} - ${result.error}`
              : `Transcription failed: ${result.error}`
          );
        }
      } catch (err) {
        console.error('[flushChunk] Transcription error:', err);
        const detail = err instanceof Error ? err.message : String(err);
        setError(`Transcription failed: ${detail}`);
      } finally {
        processingCountRef.current -= 1;
        if (processingCountRef.current <= 0) {
          processingCountRef.current = 0;
          setProcessingChunk(false);
        }
      }
    };

    return track(submit(1));
  }, [onTranscription, setProcessingChunk, setRecorderNotice]);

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
    startGenerationRef.current += 1; // invalidate any in-flight start
    try {
      setRecordingStatus('stopping');

      // Flush remaining audio, then wait for EVERY in-flight chunk
      // transcription — not just the latest one (issue #18, PRR-003).
      await flushChunk();
      // From here on, refuse NEW flush submissions: a cadence or capacity
      // boundary crossing inside the await-all window must not add a chunk
      // that stop will never await (review PRR-005).
      stopRequestedRef.current = true;
      if (transcriptionPromisesRef.current.size > 0) {
        await Promise.allSettled([...transcriptionPromisesRef.current]);
      }

      // Cleanup
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(track => track.stop());
        streamRef.current = null;
      }

      if (sourceRef.current) {
        sourceRef.current.disconnect();
        sourceRef.current = null;
      }

      if (filterRef.current) {
        filterRef.current.disconnect();
        filterRef.current = null;
      }

      if (processorRef.current) {
        processorRef.current.disconnect();
        processorRef.current = null;
      }

      if (contextRef.current) {
        const context = contextRef.current;
        // Null the ref BEFORE awaiting close: a second racer re-reading the
        // ref must see null and skip, never double-close (issue #18, F-056).
        contextRef.current = null;
        await context.close().catch(() => undefined);
      }

      await window.electronAPI.stopRecording();
    } catch (err) {
      // Stop failures are surfaced, never thrown: the recorder must always
      // land idle (issue #18 plan, FSM transition stopping→idle incl. failure).
      console.error('[useAudioRecorder] stopRecording failed:', err);
      setRecorderNotice({ kind: 'info', text: 'Recording stopped with cleanup errors' });
    } finally {
      setAudioLevel(0);
      setRecording(false);
      stopInFlightRef.current = false;
    }
  }, [flushChunk, setRecording, setRecordingStatus, setRecorderNotice]);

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
      streamRef.current = stream;

      // Disconnect detection (issue #18, F-072): an unplugged or OS-muted
      // microphone transitions the recorder to idle with a visible notice
      // instead of silently capturing silence. Tolerates any event shape,
      // and events from a SUPERSEDED start are ignored (review finding 4).
      const handleDisconnected = () => {
        if (startGenerationRef.current !== myGeneration) return;
        setRecorderNotice({ kind: 'disconnected', text: 'Microphone disconnected — recording stopped' });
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
      // Shared accumulation: bounds check, early flush, chunk timing, and
      // the throttled (quantized) level meter live in ONE place (issue #17).
      const accumulateSamples = (data: Float32Array) => {
        const now = Date.now();
        // Clone: AudioBuffer channel data is a live view into a reused buffer;
        // pushing it un-cloned aliases every chunk.
        const copy = new Float32Array(data);

        // Check buffer bounds before adding to prevent memory exhaustion.
        // The capacity flush and the timer stamp share this block so the
        // cadence can never desync (issue #18, F-058).
        if (bufferLengthRef.current + copy.length > MAX_AUDIO_BUFFER) {
          console.warn('[useAudioRecorder] Buffer full, flushing early to prevent memory exhaustion');
          flushChunk().catch(console.error);
          lastChunkTimeRef.current = now;
        }

        audioBufferRef.current.push(copy);
        bufferLengthRef.current += copy.length;

        // Check if we should flush chunk (every 8 seconds)
        // 8s chunks give inference headroom on 10th-gen i5 target hardware.
        // Clinical dictation sentences are typically 6-15s — 8s captures full context.
        if (now - lastChunkTimeRef.current >= CHUNK_DURATION_MS) {
          flushChunk().catch(console.error);
          lastChunkTimeRef.current = now;
        }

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
      // Stamp the cadence clock and reset the buffer BEFORE the handler can
      // ever fire: a stale clock (0 on the first session, or the previous
      // session's stamp) would flush a spurious ~0.26 s chunk on the first
      // callback (review finding 5).
      lastChunkTimeRef.current = Date.now();
      audioBufferRef.current = [];
      bufferLengthRef.current = 0;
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

    } catch (err) {
      console.error('Failed to start recording:', err);
      // Release EVERY resource THIS start acquired — no mic leak on any
      // post-acquisition failure (issue #18, F-055/PRR-022) — then rethrow so
      // the caller's catch runs and the failure is visible (F-055a).
      // Ownership guard (review round-2 Q1): each teardown step touches only
      // a ref that still points at THIS start's object; a newer generation's
      // graph is never torn down by a superseded start.
      if (streamRef.current === stream && stream) {
        stream.getTracks().forEach(track => track.stop());
        streamRef.current = null;
      } else if (stream) {
        stream.getTracks().forEach(track => track.stop());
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
        setError('Failed to access microphone');
        setRecording(false);
      }
      throw err;
    }
  }, [flushChunk, setRecording, setRecordingStatus, setRecorderNotice]);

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
    audioLevel,
    error,
    clearError: () => setError(null),
  };
}
