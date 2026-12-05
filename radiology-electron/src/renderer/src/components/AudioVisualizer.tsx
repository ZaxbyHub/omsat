import { useState, useEffect, useRef, useMemo } from 'react';
import { levelAmplitude, quantizeLevel } from '../lib/audioLevel';
import { FROZEN_VISUALIZER, isVisualFreeze } from '../lib/visualFreeze';

interface AudioVisualizerProps {
  level: number;
  isRecording: boolean;
  width?: number;
  height?: number;
  fullWidth?: boolean;
}

// The wave travels at 0.15 rad/frame; committing state only when the phase
// crosses a 1.2-rad band drops the polyline rebuilds from ~60Hz to ~8.6/s
// (six band crossings per wrapped cycle) while the motion stays visible.
const PHASE_BAND_WIDTH = 1.2;

export function AudioVisualizer({ level, isRecording, width = 200, height = 60, fullWidth = false }: AudioVisualizerProps) {
  const [phase, setPhase] = useState(0);
  const [containerWidth, setContainerWidth] = useState(800);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const animationRef = useRef<number | null>(null);
  const phaseRef = useRef(0);
  const phaseBandRef = useRef(0);
  // Visual-sweep seam (lib/visualFreeze.ts): one canonical frame, no animation loop.
  const frozen = isVisualFreeze();

  useEffect(() => {
    if (isRecording && !frozen) {
      const animate = () => {
        // The phase ALWAYS advances in the ref; state is committed only when
        // the band changes, so the wave travels at full speed while React
        // re-renders ~8.6x/sec instead of ~60x/sec.
        phaseRef.current = (phaseRef.current + 0.15) % (Math.PI * 2);
        const band = Math.floor(phaseRef.current / PHASE_BAND_WIDTH);
        if (band !== phaseBandRef.current) {
          phaseBandRef.current = band;
          setPhase(phaseRef.current);
        }
        animationRef.current = requestAnimationFrame(animate);
      };
      animationRef.current = requestAnimationFrame(animate);
    } else {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
        animationRef.current = null;
      }
      phaseRef.current = 0;
      phaseBandRef.current = 0;
      setPhase(0);
    }

    return () => {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
      }
    };
  }, [isRecording, frozen]);

  // Track the real container width so the viewBox matches the rendered
  // coordinate space instead of stretching a fixed 800-unit one.
  useEffect(() => {
    if (!fullWidth) return;
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next && Math.abs(next - containerWidth) > 1) setContainerWidth(Math.round(next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fullWidth, containerWidth]);

  const logicalWidth = fullWidth ? containerWidth : width;
  const shownLevel = frozen ? FROZEN_VISUALIZER.level : level;
  const levelBand = quantizeLevel(shownLevel);
  const phaseBand = Math.floor((frozen ? FROZEN_VISUALIZER.phase : phase) / PHASE_BAND_WIDTH);

  // Memoize BOTH polyline point strings on quantized inputs: in-band level
  // noise and sub-band phase drift must not rebuild the path (E-UI-001).
  const paths = useMemo(() => {
    const amplitude = isRecording ? levelAmplitude(levelBand) * (height / 2 - 2) : 1;
    const frequency = 0.05;
    const baseY = height / 2;

    const build = (phaseOffset: number) => {
      const points: string[] = [];
      for (let x = 0; x <= logicalWidth; x += 2) {
        const y = isRecording
          ? baseY + Math.sin(x * frequency + phaseBand * PHASE_BAND_WIDTH + phaseOffset) * amplitude
          : baseY;
        points.push(`${x},${y}`);
      }
      return points.join(' ');
    };

    return { primary: build(0), secondary: build(Math.PI / 4) };
  }, [levelBand, logicalWidth, height, isRecording, phaseBand]);

  return (
    <div ref={containerRef} style={fullWidth ? { width: '100%' } : undefined}>
      <svg
        width={fullWidth ? '100%' : width}
        height={height}
        className="overflow-visible"
        viewBox={`0 0 ${logicalWidth} ${height}`}
      >
        <polyline
          points={paths.primary}
          fill="none"
          className="stroke-primary transition-opacity duration-300"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={isRecording ? 0.8 : 0.3}
        />
        {/* Add a second wave for visual depth when recording */}
        {isRecording && shownLevel > 20 && (
          <polyline
            points={paths.secondary}
            fill="none"
            className="stroke-accent-info transition-opacity duration-300"
            strokeWidth={1.5}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={0.4}
          />
        )}
      </svg>
    </div>
  );
}
