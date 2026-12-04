// Fake microphone input for the visual smoke (issue #64). Chromium's
// --use-file-for-fake-audio-capture plays a WAV file (looped) as the microphone, so the
// recorder sees steady, speech-level audio and its silence gate lets drafts and commits
// through. The file is generated here (no binary fixture in the repository).
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Writes a 2 s, 16 kHz mono 16-bit tone (220 Hz + 440 Hz, about -12 dBFS) and returns its path. */
export function writeToneWav(): string {
  const rate = 16000;
  const n = rate * 2;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    const t = i / rate;
    const s = 0.18 * Math.sin(2 * Math.PI * 220 * t) + 0.12 * Math.sin(2 * Math.PI * 440 * t);
    data.writeInt16LE(Math.round(s * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  const dir = join(tmpdir(), 'omsat-visual-smoke');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'tone-16k.wav');
  writeFileSync(file, Buffer.concat([header, data]));
  return file;
}
