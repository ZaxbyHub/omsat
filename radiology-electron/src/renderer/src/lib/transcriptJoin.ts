// Joining a new chunk's text onto the transcript. The worker renders MedASR's
// spoken formatting commands, so a chunk can begin with punctuation ("{period}"
// said right after a chunk boundary) or a line break ("{new paragraph}"). Those
// attach directly to the previous text; ordinary words get one separating space.

const ATTACHES_TO_PREVIOUS = /^[.,;:?!)/\n]/;
const OPENS_TO_NEXT = /[(/]$/;
const LEADING_MARKS = /^([.,;:?!]+)[ \t]*/;
// Which of two marks at a seam is kept: the stronger one, else the first.
const STRENGTH = (mark: string): number => ('?!'.includes(mark) ? 2 : mark === '.' ? 1 : 0);

export function chunkSeparator(previous: string, next: string): string {
  if (!previous || !next) return '';
  if (/\s$/.test(previous)) return '';
  if (OPENS_TO_NEXT.test(previous)) return '';
  if (ATTACHES_TO_PREVIOUS.test(next)) return '';
  return ' ';
}

/** The transcript after appending `next`. When both sides of the seam carry a
 * mark (the model wrote it at the end of one chunk and the spoken command
 * again at the start of the next), one mark is kept: a sentence end beats a
 * comma, colon or semicolon, and a question or exclamation mark beats a
 * period. */
export function joinTranscript(previous: string, next: string): string {
  let body = next.replace(/^[ \t]+/, '');
  const trimmed = previous.replace(/[ \t]+$/, '');
  const tail = trimmed.slice(-1);
  const lead = LEADING_MARKS.exec(body);
  if (lead && tail && '.,;:?!'.includes(tail)) {
    const incoming = lead[1][0];
    body = body.slice(lead[0].length);
    if (STRENGTH(incoming) > STRENGTH(tail)) {
      previous = trimmed.slice(0, -1) + incoming;
    }
  }
  if (!body) return previous;
  // A mark or line break attaches to the last word even when the editable
  // transcript ends with spaces ("word " + ". Next" is "word. Next").
  if (ATTACHES_TO_PREVIOUS.test(body)) previous = previous.replace(/[ \t]+$/, '');
  return previous + chunkSeparator(previous, body) + body;
}

