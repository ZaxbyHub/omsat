import { useState, useEffect, useRef } from 'react';

interface AudioVisualizerProps {
  level: number;
  isRecording: boolean;
  width?: number;
  height?: number;
  fullWidth?: boolean;
}

export function AudioVisualizer({ level, isRecording, width = 200, height = 60, fullWidth = false }: AudioVisualizerProps) {
  const [phase, setPhase] = useState(0);
  const animationRef = useRef<number | null>(null);

  useEffect(() => {
    if (isRecording) {
      const animate = () => {
        setPhase((prev) => (prev + 0.15) % (Math.PI * 2));
        animationRef.current = requestAnimationFrame(animate);
      };
      animationRef.current = requestAnimationFrame(animate);
    } else {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
        animationRef.current = null;
      }
      setPhase(0);
    }

    return () => {
      if (animationRef.current) {
        cancelAnimationFrame(animationRef.current);
      }
    };
  }, [isRecording]);

  // For fullWidth mode use a fixed logical coordinate space; the SVG scales via width="100%"
  const logicalWidth = fullWidth ? 800 : width;

  // Generate waveform points
  const generateWavePath = (phaseOffset: number) => {
    const points: string[] = [];
    const amplitude = isRecording ? (level / 100) * (height / 2 - 2) : 1;
    const frequency = 0.05;
    const baseY = height / 2;

    for (let x = 0; x <= logicalWidth; x += 2) {
      const y = isRecording
        ? baseY + Math.sin(x * frequency + phase + phaseOffset) * amplitude
        : baseY;
      points.push(`${x},${y}`);
    }

    return points.join(' ');
  };

  return (
    <svg
      width={fullWidth ? '100%' : width}
      height={height}
      className="overflow-visible"
      viewBox={`0 0 ${logicalWidth} ${height}`}
      preserveAspectRatio="none"
    >
      <polyline
        points={generateWavePath(0)}
        fill="none"
        className="stroke-primary transition-opacity duration-300"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity={isRecording ? 0.8 : 0.3}
      />
      {/* Add a second wave for visual depth when recording */}
      {isRecording && level > 20 && (
        <polyline
          points={generateWavePath(Math.PI / 4)}
          fill="none"
          className="stroke-accent-info transition-opacity duration-300"
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={0.4}
        />
      )}
    </svg>
  );
}
