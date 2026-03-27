import { useState, useRef, useEffect, useCallback } from 'react';
import { useAppStore } from '../stores/appStore';

interface UseAudioRecorderProps {
  onTranscription?: (text: string) => void;
}

// Feature flag for AudioWorklet - default to false for safety
const USE_AUDIO_WORKLET = false;

// Maximum audio buffer size to prevent memory issues (4 seconds at 16kHz)
const MAX_AUDIO_BUFFER = 64000;

// Chunk duration in milliseconds (8 seconds)
const CHUNK_DURATION_MS = 8000;

export function useAudioRecorder({ onTranscription }: UseAudioRecorderProps = {}) {
  const [isRecording, setIsRecording] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const setProcessingChunk = useAppStore((s) => s.setProcessingChunk);
  
  const streamRef = useRef<MediaStream | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const filterRef = useRef<BiquadFilterNode | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const transcriptionPromiseRef = useRef<Promise<void> | null>(null);
  
  // Buffer for accumulation
  const audioBufferRef = useRef<Float32Array[]>([]);
  const bufferLengthRef = useRef(0);
const lastChunkTimeRef = useRef(0);
  const audioLevelUpdateTimeRef = useRef<number>(0);
  const dropCountRef = useRef(0);

  // flushChunk must be defined before startRecording since it's called inside startRecording
  const flushChunk = useCallback((): Promise<void> => {
    if (bufferLengthRef.current === 0) {
      const p = Promise.resolve();
      transcriptionPromiseRef.current = p;
      return p;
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
    
    // Silence threshold (tune this)
    if (rms < 0.01) {
      const p = Promise.resolve();
      transcriptionPromiseRef.current = p;
      return p;
    }

    // Convert to WAV (16-bit PCM)
    const wavBuffer = encodeWAV(fullBuffer, 16000);

    setProcessingChunk(true);
    const p = window.electronAPI.transcribeAudio(wavBuffer)
      .then((result) => {
        if (result.text && onTranscription) {
          onTranscription(result.text);
        } else if (result.error) {
          console.error('[flushChunk] Backend error:', result.error);
        }
      })
      .catch((err) => {
        console.error('[flushChunk] Transcription error:', err);
      })
      .finally(() => {
        setProcessingChunk(false);
      });
    transcriptionPromiseRef.current = p;
    return p;
  }, [onTranscription, setProcessingChunk]);

  const startRecording = useCallback(async (deviceId?: string) => {
    try {
      setError(null);
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }
      });

      streamRef.current = stream;
      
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
      
      if (context.state === 'suspended') {
        await context.resume();
      }
      contextRef.current = context;

      const source = context.createMediaStreamSource(stream);
      sourceRef.current = source;

      // High-pass filter to remove rumble (< 100Hz)
      const filter = context.createBiquadFilter();
      filter.type = 'highpass';
      filter.frequency.value = 100;
      filterRef.current = filter;
      source.connect(filter);

      // Audio Level Meter
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      filter.connect(analyser);
      analyserRef.current = analyser;

      // Processor for raw PCM access - use AudioWorklet if enabled, fallback to ScriptProcessor
      // Buffer size 4096 = ~0.25s at 16kHz
      let processor: ScriptProcessorNode | null = null;
      if (USE_AUDIO_WORKLET && context.audioWorklet) {
        // Load the worklet module
        try {
          await context.audioWorklet.addModule('/AudioWorkletProcessor.js');
          
          // Create AudioWorkletNode
          const workletNode = new AudioWorkletNode(context, 'recording-processor');
          workletNodeRef.current = workletNode;
          filter.connect(workletNode);
          workletNode.connect(context.destination);
          
          // Set up message handling for worklet
          workletNode.port.onmessage = (event) => {
            const { type, data } = event.data;
            if (type === 'buffer') {
              const inputData = new Float32Array(data);
              
          // Clone data to avoid reference issues
          const dataCopy = new Float32Array(inputData);
          
          // Check buffer bounds before adding to prevent memory exhaustion
          if (bufferLengthRef.current + dataCopy.length > MAX_AUDIO_BUFFER) {
            console.warn('[useAudioRecorder] Buffer full, flushing early to prevent memory exhaustion');
            flushChunk().catch(console.error);
          }
          
          audioBufferRef.current.push(dataCopy);
          bufferLengthRef.current += dataCopy.length;

              // Check if buffer is getting full (threshold: 4096 samples)
              // This is a simple heuristic to detect if processing is falling behind
              if (audioBufferRef.current.length >= 4 && bufferLengthRef.current >= 4096) {
                dropCountRef.current++;
              }

              // Check if we should flush chunk (every 8 seconds)
              const now = Date.now();
              // 8s chunks give inference headroom on 10th-gen i5 target hardware.
              // Clinical dictation sentences are typically 6-15s — 8s captures full context.
if (now - lastChunkTimeRef.current >= CHUNK_DURATION_MS) {
                flushChunk().catch(console.error);
                lastChunkTimeRef.current = now;
              }

              // Update audio level for UI (throttled to 100ms to prevent excessive re-renders)
              if (!audioLevelUpdateTimeRef.current || now - audioLevelUpdateTimeRef.current > 100) {
                const dataArray = new Uint8Array(analyser.frequencyBinCount);
                analyser.getByteFrequencyData(dataArray);
                const average = dataArray.reduce((a, b) => a + b) / dataArray.length;
                setAudioLevel(average); // 0-255 roughly
                audioLevelUpdateTimeRef.current = now;
              }
            }
          };
        } catch (workletError) {
          console.warn('AudioWorklet not available, falling back to ScriptProcessor:', workletError);
          // Fallback to ScriptProcessor if worklet fails
          processor = context.createScriptProcessor(4096, 1, 1);
          processorRef.current = processor;
          filter.connect(processor);
          processor.connect(context.destination); // Required for script processor to fire
        }
      } else {
        // Fallback to ScriptProcessorNode
        processor = context.createScriptProcessor(4096, 1, 1);
        processorRef.current = processor;
        filter.connect(processor);
        processor.connect(context.destination); // Required for script processor to fire
      }

      if (processor) {
          processor.onaudioprocess = (e) => {
            const startTime = performance.now();
            const inputData = e.inputBuffer.getChannelData(0);

            // Clone data to avoid reference issues
            const dataCopy = new Float32Array(inputData);

            // Check buffer bounds before adding to prevent memory exhaustion
            if (bufferLengthRef.current + dataCopy.length > MAX_AUDIO_BUFFER) {
              console.warn('[useAudioRecorder] Buffer full, flushing early to prevent memory exhaustion');
              flushChunk().catch(console.error);
            }

            audioBufferRef.current.push(dataCopy);
            bufferLengthRef.current += dataCopy.length;

          // Check if buffer is getting full (threshold: 4096 samples)
          // This is a simple heuristic to detect if processing is falling behind
          if (audioBufferRef.current.length >= 4 && bufferLengthRef.current >= 4096) {
            dropCountRef.current++;
          }

          // Check if we should flush chunk (every 8 seconds)
          const now = Date.now();
          // 8s chunks give inference headroom on 10th-gen i5 target hardware.
          // Clinical dictation sentences are typically 6-15s — 8s captures full context.
if (now - lastChunkTimeRef.current >= CHUNK_DURATION_MS) {
            flushChunk().catch(console.error);
            lastChunkTimeRef.current = now;
          }

          // Update audio level for UI (throttled to 50ms to prevent excessive re-renders)
          if (!audioLevelUpdateTimeRef.current || now - audioLevelUpdateTimeRef.current > 50) {
            const dataArray = new Uint8Array(analyser.frequencyBinCount);
            analyser.getByteFrequencyData(dataArray);
            const average = dataArray.reduce((a, b) => a + b) / dataArray.length;
            setAudioLevel(average); // 0-255 roughly
            audioLevelUpdateTimeRef.current = now;
          }
          
          // Log timing information only when processing time exceeds threshold
          const endTime = performance.now();
          const processingTime = endTime - startTime;
        };
      }

      setIsRecording(true);
      lastChunkTimeRef.current = Date.now();
      audioBufferRef.current = [];
      bufferLengthRef.current = 0;
      dropCountRef.current = 0;

      // Notify backend to start worker if needed
      await window.electronAPI.startRecording();
      
      // Store cleanup function in a ref so it's accessible in stopRecording
      cleanupRef.current = () => {
        // Clean up the drop counter interval if it exists
        if (cleanupRef.current) {
          // No interval to clear in this case, but keeping structure for future use
        }
      };

    } catch (err) {
      console.error('Failed to start recording:', err);
      setError('Failed to access microphone');
      setIsRecording(false);
    }
  }, [flushChunk]);

  const stopRecording = useCallback(async () => {
    if (!isRecording) return;

// Flush remaining audio
    await flushChunk();

    // Also wait for any pending transcription from background flushes
    if (transcriptionPromiseRef.current) {
      await transcriptionPromiseRef.current;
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

    if (workletNodeRef.current) {
      workletNodeRef.current.disconnect();
      workletNodeRef.current = null;
    }

    if (contextRef.current) {
      await contextRef.current.close();
      contextRef.current = null;
    }

    setIsRecording(false);
    setAudioLevel(0);
    
    // Cleanup drop counter interval
    if (cleanupRef.current) {
      cleanupRef.current();
    }
    
    await window.electronAPI.stopRecording();
  }, [isRecording, flushChunk]);

  // Helper: Encode Float32Array to 16-bit PCM WAV ArrayBuffer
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

    // Write PCM samples
    floatTo16BitPCM(view, 44, samples);

    return new Uint8Array(buffer); // Convert to Uint8Array for IPC
  };

  const floatTo16BitPCM = (output: DataView, offset: number, input: Float32Array) => {
    for (let i = 0; i < input.length; i++, offset += 2) {
      const s = Math.max(-1, Math.min(1, input[i]));
      output.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
  };

  const writeString = (view: DataView, offset: number, string: string) => {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  };

  return {
    startRecording,
    stopRecording,
    isRecording,
    audioLevel,
    error
  };
}