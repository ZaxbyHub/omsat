import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useAppStore } from '../stores/appStore';
import { TranscriptCompositionConflict, useTranscriptEditor } from '../hooks/useTranscriptEditor';
import { isIpcFailure } from '../lib/ipcResult';
import { isTranscriptComposing } from '../lib/transcriptComposition';
import { spokenKey, splitEdgePunctuation } from '../lib/vocabKey';
import { Banner, Button, TextInput } from '../ui';

interface VocabularyCorrection {
  spoken: string;
  correct: string;
}

interface NoteWord {
  text: string;
  start: number;
  end: number;
  index: number;
}

interface Selection extends NoteWord {
  revision: number;
}

// A write admitted by a previous Training pane may still be finishing. Wait
// for its outcome before the next pane asks main for the authoritative list.
let vocabularyWrite: Promise<void> | undefined;

function trackVocabularyWrite<T>(request: Promise<T>) {
  const settled = request.then(() => undefined, () => undefined);
  vocabularyWrite = settled;
  void settled.then(() => {
    if (vocabularyWrite === settled) vocabularyWrite = undefined;
  });
  return request;
}

export function TrainingMode() {
  const enabled = useAppStore(state => state.trainingModeEnabled);
  const sessionEpoch = useAppStore(state => state.sessionEpoch);
  return enabled ? <TrainingPane key={sessionEpoch} sessionEpoch={sessionEpoch} /> : null;
}

function TrainingPane({ sessionEpoch }: { sessionEpoch: number }) {
  const transcript = useAppStore(state => state.transcript);
  const revision = useAppStore(state => state.transcriptRevision);
  const exit = useAppStore(state => state.setTrainingModeEnabled);
  const editor = useTranscriptEditor();
  const [corrections, setCorrections] = useState<VocabularyCorrection[]>([]);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [rovingIndex, setRovingIndex] = useState(0);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [writing, setWriting] = useState<'remember' | 'delete' | null>(null);
  const mounted = useRef(false);
  const tokenNodes = useRef(new Map<number, HTMLSpanElement>());
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function paneIsCurrent() {
    const state = useAppStore.getState();
    return mounted.current && state.trainingModeEnabled && state.sessionEpoch === sessionEpoch;
  }

  useEffect(() => {
    let cancelled = false;
    async function loadVocabulary() {
      try {
        if (vocabularyWrite) await vocabularyWrite;
        if (cancelled || !paneIsCurrent()) return;
        const result = await window.electronAPI.getVocabularyTerms();
        if (cancelled || !paneIsCurrent()) return;
        if (isIpcFailure(result) || result.error) {
          setLoadError(`Failed to load vocabulary: ${result.error}`);
          return;
        }
        setCorrections(Object.entries(result.corrections ?? {}).map(([spoken, correct]) => ({ spoken, correct })));
      } catch {
        if (!cancelled && paneIsCurrent()) setLoadError('Failed to load vocabulary.');
      } finally {
        if (!cancelled && paneIsCurrent()) setLoading(false);
      }
    }
    void loadVocabulary();
    return () => { cancelled = true; };
  }, [loadAttempt, sessionEpoch]);

  const { segments, wordCount } = useMemo(() => {
    let offset = 0;
    let count = 0;
    const parts = transcript.split(/(\s+)/).map(text => {
      const start = offset;
      offset += text.length;
      return { text, start, end: offset, index: text.trim() ? count++ : -1 };
    });
    return { segments: parts, wordCount: count };
  }, [transcript]);
  const currentIndex = Math.min(rovingIndex, wordCount - 1);
  const replacement = input.trim();
  const rulesByKey = useMemo(() => {
    const rules = new Map<string, VocabularyCorrection>();
    for (const rule of corrections) {
      const normalized = spokenKey(rule.spoken);
      const key = normalized.toLowerCase();
      const existing = rules.get(key);
      if (!existing || (normalized === rule.spoken && spokenKey(existing.spoken) !== existing.spoken)) {
        rules.set(key, rule);
      }
    }
    return rules;
  }, [corrections]);
  const key = selected ? spokenKey(selected.text) : '';
  const storedKey = rulesByKey.get(key.toLowerCase())?.spoken ?? key;
  const canRemember = !!replacement && !loading && !loadError && !writing;

  function focusWord(index = currentIndex) {
    const next = Math.min(index, tokenNodes.current.size - 1);
    const target = tokenNodes.current.get(next);
    if (target) target.focus();
    else heading.current?.focus();
  }

  function selectWord(word: NoteWord) {
    if (vocabularyWrite || writing || !paneIsCurrent()) return;
    const state = useAppStore.getState();
    if (state.transcriptRevision !== revision || state.transcript !== transcript) {
      setNotice('The note changed. Select a term again.');
      return;
    }
    setRovingIndex(word.index);
    setSelected({ ...word, revision });
    setInput(rulesByKey.get(spokenKey(word.text).toLowerCase())?.correct ?? '');
    setNotice(null);
    form.current?.querySelector('input')?.focus();
  }

  function navigateWord(event: KeyboardEvent<HTMLSpanElement>, word: NoteWord) {
    switch (event.key) {
      case 'ArrowLeft': focusWord(Math.max(0, word.index - 1)); break;
      case 'ArrowRight': focusWord(word.index + 1); break;
      case 'Home': focusWord(0); break;
      case 'End': focusWord(wordCount - 1); break;
      case 'Enter':
      case ' ': selectWord(word); break;
      default: return;
    }
    event.preventDefault();
  }

  function clearSelection(restoreFocus: boolean) {
    setSelected(null);
    setInput('');
    if (restoreFocus) focusWord();
  }

  function currentNote(target: Selection) {
    const state = useAppStore.getState();
    if (!paneIsCurrent() || isTranscriptComposing() || target.revision !== state.transcriptRevision ||
        state.transcript !== transcript || state.transcript.slice(target.start, target.end) !== target.text) return null;
    return state;
  }

  function splice(state: NonNullable<ReturnType<typeof currentNote>>, target: Selection) {
    const { lead, trail } = splitEdgePunctuation(target.text);
    state.setTranscript(state.transcript.slice(0, target.start) + lead + replacement + trail +
      state.transcript.slice(target.end));
  }

  function conflict(saved: boolean) {
    clearSelection(form.current?.contains(document.activeElement) ?? false);
    setNotice(saved
      ? 'Saved for future notes. This note changed before the edit could be applied. Select a term again.'
      : 'The note changed. Select a term again.');
  }

  function applyOnce() {
    if (!selected || !replacement || vocabularyWrite || writing) return;
    const state = currentNote(selected);
    if (!state) { conflict(false); return; }
    splice(state, selected);
    setNotice(null);
    clearSelection(true);
  }

  async function remember() {
    if (!selected || !canRemember || vocabularyWrite) return;
    if (!currentNote(selected)) { conflict(false); return; }
    setWriting('remember');
    setNotice(null);
    try {
      const result = await trackVocabularyWrite(window.electronAPI.addVocabularyTerm(storedKey, replacement));
      if (!paneIsCurrent()) return;
      if (isIpcFailure(result)) throw new Error(result.error);
      setCorrections(previous => [
        ...previous.filter(rule => rule.spoken !== storedKey),
        { spoken: storedKey, correct: replacement },
      ]);
      const state = currentNote(selected);
      if (!state) { conflict(true); return; }
      splice(state, selected);
      clearSelection(form.current?.contains(document.activeElement) ?? false);
    } catch (error) {
      if (!paneIsCurrent()) return;
      setNotice(error instanceof Error ? `Failed to save correction: ${error.message}` : 'Failed to save correction.');
      if (form.current?.contains(document.activeElement) || document.activeElement === document.body) {
        form.current?.querySelector('input')?.focus();
      }
    } finally {
      if (paneIsCurrent()) setWriting(null);
    }
  }

  async function deleteCorrection(spoken: string, button: HTMLButtonElement) {
    if (vocabularyWrite || writing || !paneIsCurrent()) return;
    setWriting('delete');
    setNotice(null);
    try {
      const result = await trackVocabularyWrite(window.electronAPI.deleteVocabularyTerm(spoken));
      if (!paneIsCurrent()) return;
      if (isIpcFailure(result)) throw new Error(result.error);
      if (result === false) throw new Error('Rule was not found.');
      setCorrections(previous => previous.filter(rule => rule.spoken !== spoken));
      if (document.activeElement === button) heading.current?.focus();
    } catch (error) {
      if (!paneIsCurrent()) return;
      setNotice(error instanceof Error ? `Failed to delete correction: ${error.message}` : 'Failed to delete correction.');
    } finally {
      if (paneIsCurrent()) setWriting(null);
    }
  }

  return (
    <div className="omsat-training absolute inset-0 bg-background z-content flex h-full">
      {/* Keep the correction form clear of the floating record button. */}
      <div className="omsat-training-main flex-1 flex flex-col min-h-0 bg-background pb-24">
        <div className="omsat-training-header flex items-center justify-between p-4 bg-surface border-b border-border-color">
          <h2 className="text-lg font-semibold text-text-primary">Training Mode</h2>
          <Button variant="ghost" size="sm" onClick={() => exit(false)}>
            Exit Training Mode
          </Button>
        </div>

        <div className="omsat-training-transcript flex-1 overflow-auto p-6">
          {wordCount > 0 && (
            <p id="training-word-instructions" className="mb-2 text-xs text-text-secondary">
              Select a term to correct. Use the arrow keys to move and Enter to select.
            </p>
          )}
          <div className="omsat-training-words w-full min-h-[400px] bg-transparent text-text-primary text-base leading-relaxed whitespace-pre-wrap">
            {segments.map(word => {
              if (!word.text) return null;
              if (word.index === -1) return <span key={word.start}>{word.text}</span>;
              const active = selected?.revision === revision && selected.start === word.start;
              const hasRule = rulesByKey.has(spokenKey(word.text).toLowerCase());
              return (
                <span
                  key={word.start}
                  ref={element => {
                    if (element) tokenNodes.current.set(word.index, element);
                    else tokenNodes.current.delete(word.index);
                  }}
                  role="button"
                  tabIndex={word.index === currentIndex ? 0 : -1}
                  aria-pressed={active}
                  aria-describedby="training-word-instructions"
                  onFocus={() => setRovingIndex(word.index)}
                  onClick={() => selectWord(word)}
                  onKeyDown={event => navigateWord(event, word)}
                  className={`cursor-pointer rounded px-0.5 transition-colors duration-150 hover:bg-danger-subtle ui-focusable
                    ${active ? 'bg-danger-subtle ring-2 ring-accent-record' : ''}
                    ${hasRule ? 'border-b-2 border-accent-record' : ''}`}
                  title={hasRule ? 'Has correction' : 'Click to correct'}
                >
                  {word.text}
                </span>
              );
            })}
            {!transcript && <span className="text-text-secondary italic">No transcript to correct yet.</span>}
          </div>
        </div>

        {selected && (
          <div className="p-4 bg-surface border-t border-border-color">
            <form ref={form} onSubmit={event => { event.preventDefault(); applyOnce(); }}>
              <label htmlFor="training-correction-input" className="text-xs text-text-secondary block mb-1">
                Correct "{selected.text}" to:
              </label>
              <TextInput
                id="training-correction-input"
                value={input}
                onChange={event => setInput(event.target.value)}
                placeholder="Enter correct spelling..."
                readOnly={!!writing}
                autoFocus
              />
              {selected.revision === revision && (
                <p className="mt-1 text-xs text-text-secondary whitespace-pre-wrap">
                  {transcript.slice(Math.max(0, selected.start - 26), selected.start)}
                  <strong>{selected.text}</strong>{transcript.slice(selected.end, selected.end + 26)}
                </p>
              )}
              {replacement && (
                <div role="region" aria-label="Future rule preview" id="training-rule-preview" className="mt-1 text-xs text-text-secondary">
                  <span>{key} → {replacement} in future notes. Also applies to the selected term when it is still current.</span>
                </div>
              )}
              <div className="mt-2 flex flex-wrap justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={() => { clearSelection(true); setNotice(null); }} disabled={!!writing}>
                  Cancel
                </Button>
                <Button type="submit" variant="primary" size="sm" disabled={!replacement || !!writing}>
                  Apply once
                </Button>
                <Button
                  type="button" variant="secondary" size="sm" onClick={() => { void remember(); }}
                  aria-disabled={!canRemember}
                  aria-describedby={replacement ? 'training-rule-preview' : undefined}
                >
                  {writing === 'remember' ? 'Saving…' : 'Remember'}
                </Button>
              </div>
            </form>
          </div>
        )}
      </div>

      <div className="omsat-training-corrections w-80 bg-surface border-l border-border-color overflow-y-auto flex flex-col">
        <div className="p-4 border-b border-border-color">
          <h3 ref={heading} tabIndex={-1} className="text-base font-semibold text-text-primary mb-2">Vocabulary Corrections</h3>
          {notice && <Banner tone="warning">{notice}</Banner>}
          {loadError && (
            <Banner tone="danger" action={
              <Button type="button" size="sm" onClick={() => {
                setLoadError(null);
                setLoading(true);
                setLoadAttempt(attempt => attempt + 1);
              }}>Retry</Button>
            }>{loadError}</Banner>
          )}
          {loading && <p role="status" className="text-sm text-text-secondary">Loading corrections…</p>}
          {!loading && !loadError && (
            <p className="text-sm text-text-secondary">{corrections.length} correction(s)</p>
          )}
        </div>

        <div className="omsat-training-rule-list p-2 flex-1 overflow-y-auto">
          {!loading && !loadError && corrections.length === 0 && (
            <div className="pt-2 text-text-secondary text-sm">No corrections yet. Select a term to add one.</div>
          )}
          {corrections.map(correction => (
            <div key={correction.spoken} className="p-3 mb-2 bg-sunken rounded-card border border-border-color">
              <div className="flex justify-between items-start mb-1">
                <span className="text-sm font-medium text-text-primary">{correction.spoken}</span>
                <Button
                  type="button" variant="ghost" size="sm"
                  aria-disabled={!!writing} title="Delete correction"
                  aria-label={`Delete correction for ${correction.spoken}`}
                  onClick={event => { void deleteCorrection(correction.spoken, event.currentTarget); }}
                >
                  ×
                </Button>
              </div>
              <span className="text-xs text-accent-record">→ {correction.correct}</span>
            </div>
          ))}
        </div>

        <div className="p-4 border-t border-border-color">
          <label htmlFor="training-manual-edit" className="text-xs text-text-secondary block mb-2">
            Manual Edit (Full Transcript)
          </label>
          <textarea
            key={editor.textareaKey}
            {...editor.inputProps}
            id="training-manual-edit"
            className="ui-input ui-focusable h-24 py-2 text-sm resize-none"
            placeholder="Edit full transcript..."
          />
          <TranscriptCompositionConflict editor={editor} />
        </div>
      </div>
    </div>
  );
}
