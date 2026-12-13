import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
} from 'react';
import { registerTranscriptComposition } from '../lib/transcriptComposition';
import { joinTranscript } from '../lib/transcriptJoin';
import { subscribeTranscriptAppends, useAppStore } from '../stores/appStore';
import { Banner, Button } from '../ui';

interface Composition {
  epoch: number;
  base: string;
  revision: number;
  chunks: string[];
  phase: 'active' | 'settling' | 'conflict';
  raw: string;
  unsubscribe: () => void;
}

export function useTranscriptEditor() {
  const elementRef = useRef<HTMLTextAreaElement | null>(null);
  const settleRef = useRef<() => void>(() => undefined);
  const unregisterComposition = useRef<(() => void) | null>(null);
  const elementEpoch = useRef(useAppStore.getState().sessionEpoch);
  const composition = useRef<Composition | null>(null);
  const lateInput = useRef<{ raw: string; merged: string; expiresAt: number } | null>(null);
  const mounted = useRef(false);
  const [textareaKey, setTextareaKey] = useState(0);
  const [conflict, setConflict] = useState(false);

  const endComposition = useCallback(() => {
    const current = composition.current;
    if (!current) return;
    current.unsubscribe();
    composition.current = null;
    unregisterComposition.current?.();
    unregisterComposition.current = null;
  }, []);

  const setElement = useCallback((element: HTMLTextAreaElement | null) => {
    if (!element && elementRef.current && composition.current?.phase !== 'conflict') {
      settleRef.current();
    }
    elementRef.current = element;
    if (element) {
      const state = useAppStore.getState();
      elementEpoch.current = state.sessionEpoch;
      element.value = composition.current?.phase === 'conflict'
        ? composition.current.raw : state.transcript;
    }
  }, []);

  const syncElement = useCallback((value: string, epochChanged = false) => {
    const element = elementRef.current;
    if (!element) return;
    if (epochChanged) {
      element.value = value;
      element.setSelectionRange(0, 0);
      element.scrollTop = 0;
      return;
    }
    if (element.value === value) return;
    const oldValue = element.value;
    const start = element.selectionStart;
    const end = element.selectionEnd;
    const direction = element.selectionDirection;
    const scrollTop = element.scrollTop;
    const scrollLeft = element.scrollLeft;
    let prefix = 0;
    while (prefix < oldValue.length && prefix < value.length && oldValue[prefix] === value[prefix]) prefix++;
    const trimmed = oldValue.replace(/[ \t]+$/, '');
    const seamStart = /[.,;:?!]$/.test(trimmed) ? trimmed.length - 1 : trimmed.length;
    const appendLike = prefix >= seamStart && value.length >= seamStart;
    const follow = document.activeElement === element && start === end &&
      end === oldValue.length && appendLike;
    element.value = value;
    if (follow) {
      element.setSelectionRange(value.length, value.length);
      element.scrollTop = element.scrollHeight;
    } else {
      // An edit inside the note can invalidate an old range. Preserve a
      // range before the changed span, translate one after it, and collapse
      // a range that overlaps it. All offsets are DOM UTF-16 offsets.
      let suffix = 0;
      while (suffix < oldValue.length - prefix && suffix < value.length - prefix &&
          oldValue[oldValue.length - suffix - 1] === value[value.length - suffix - 1]) suffix++;
      const oldChangeEnd = oldValue.length - suffix;
      let nextStart = start;
      let nextEnd = end;
      if (start >= oldChangeEnd && suffix > 0) {
        nextStart += value.length - oldValue.length;
        nextEnd += value.length - oldValue.length;
      } else if (end > prefix && start < oldChangeEnd) {
        nextStart = prefix;
        nextEnd = prefix;
      }
      const clampOffset = (offset: number, endOffset: boolean) => {
        const bounded = Math.max(0, Math.min(offset, value.length));
        // Never leave a moved or clamped position between a surrogate pair.
        const before = value.charCodeAt(bounded - 1);
        const after = value.charCodeAt(bounded);
        if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
          return bounded + (endOffset ? 1 : -1);
        }
        return bounded;
      };
      const collapsed = nextStart === nextEnd;
      element.setSelectionRange(
        clampOffset(nextStart, false),
        clampOffset(nextEnd, !collapsed),
        direction,
      );
      element.scrollTop = scrollTop;
      element.scrollLeft = scrollLeft;
    }
  }, []);

  useLayoutEffect(() => {
    mounted.current = true;
    syncElement(useAppStore.getState().transcript);
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.sessionEpoch !== previous.sessionEpoch) {
        const interrupted = !!composition.current;
        if (interrupted) {
          endComposition();
          setConflict(false);
          // Give an interrupted IME a new DOM node. Late events target the
          // detached node and cannot resurrect text from the previous note.
          setTextareaKey((key) => key + 1);
        }
        lateInput.current = null;
        if (!interrupted) elementEpoch.current = state.sessionEpoch;
        syncElement(state.transcript, true);
      } else if (state.transcript !== previous.transcript && !composition.current) {
        syncElement(state.transcript);
      }
    });
    return () => {
      mounted.current = false;
      unsubscribe();
      endComposition();
    };
  }, [endComposition, syncElement]);

  const settle = useCallback(() => {
    const current = composition.current;
    const element = elementRef.current;
    if (!current || !element || current.phase === 'conflict') return;
    const state = useAppStore.getState();
    if (state.sessionEpoch !== current.epoch) {
      endComposition();
      syncElement(state.transcript, true);
      return;
    }
    current.raw = element.value;
    let expected = current.base;
    let expectedRevision = current.revision;
    for (const chunk of current.chunks) {
      const next = joinTranscript(expected, chunk);
      if (next !== expected) expectedRevision++;
      expected = next;
    }
    if (state.transcript !== expected || state.transcriptRevision !== expectedRevision) {
      current.phase = 'conflict';
      setConflict(true);
      return;
    }
    const merged = current.chunks.reduce(joinTranscript, current.raw);
    lateInput.current = { raw: current.raw, merged, expiresAt: performance.now() + 100 };
    endComposition();
    state.setTranscript(merged);
    syncElement(merged);
  }, [endComposition, syncElement]);

  settleRef.current = settle;

  const onCompositionStart = useCallback((event: CompositionEvent<HTMLTextAreaElement>) => {
    if (event.currentTarget !== elementRef.current ||
        elementEpoch.current !== useAppStore.getState().sessionEpoch || composition.current) return;
    const state = useAppStore.getState();
    const current: Composition = {
      epoch: state.sessionEpoch,
      base: state.transcript,
      revision: state.transcriptRevision,
      chunks: [],
      phase: 'active',
      raw: state.transcript,
      unsubscribe: () => undefined,
    };
    current.unsubscribe = subscribeTranscriptAppends((text, epoch) => {
      if (composition.current === current && epoch === current.epoch) current.chunks.push(text);
    });
    lateInput.current = null;
    composition.current = current;
    unregisterComposition.current = registerTranscriptComposition(() => settleRef.current());
  }, []);

  const onCompositionEnd = useCallback((_event: CompositionEvent<HTMLTextAreaElement>) => {
    const current = composition.current;
    if (!current || current.phase !== 'active') return;
    current.phase = 'settling';
    // Chromium can send the final input after compositionend in the same
    // turn. Read the DOM after both events, before publishing the merge.
    queueMicrotask(() => {
      if (mounted.current && composition.current === current) settle();
    });
  }, [settle]);

  const onChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    const element = event.currentTarget;
    if (element !== elementRef.current || elementEpoch.current !== useAppStore.getState().sessionEpoch ||
        composition.current) return;
    const late = lateInput.current;
    lateInput.current = null;
    const input = event.nativeEvent as InputEvent;
    const trailingComposition = input.isComposing ||
      input.inputType === 'insertCompositionText' || input.inputType === 'insertFromComposition';
    if (late && performance.now() <= late.expiresAt && trailingComposition &&
        element.value === late.raw && late.raw !== late.merged) {
      syncElement(useAppStore.getState().transcript);
      return;
    }
    useAppStore.getState().setTranscript(element.value);
  }, [syncElement]);

  const onBlur = useCallback(() => {
    if (composition.current?.phase === 'active' || composition.current?.phase === 'settling') settle();
  }, [settle]);

  const keepComposedText = useCallback(() => {
    const current = composition.current;
    if (!current || current.phase !== 'conflict') return;
    const state = useAppStore.getState();
    if (state.sessionEpoch !== current.epoch) {
      endComposition();
      setConflict(false);
      syncElement(state.transcript, true);
      return;
    }
    const merged = current.chunks.reduce(joinTranscript, current.raw);
    lateInput.current = { raw: current.raw, merged, expiresAt: performance.now() + 100 };
    endComposition();
    setConflict(false);
    state.setTranscript(merged);
    syncElement(merged);
    elementRef.current?.focus();
  }, [endComposition, syncElement]);

  const useCurrentTranscript = useCallback(() => {
    const current = composition.current;
    if (!current || current.phase !== 'conflict') return;
    const transcript = useAppStore.getState().transcript;
    lateInput.current = { raw: current.raw, merged: transcript, expiresAt: performance.now() + 100 };
    endComposition();
    setConflict(false);
    syncElement(transcript);
    elementRef.current?.focus();
  }, [endComposition, syncElement]);

  return {
    textareaKey,
    inputProps: {
      ref: setElement,
      onChange,
      onCompositionStart,
      onCompositionEnd,
      onBlur,
      readOnly: conflict,
    },
    conflict,
    keepComposedText,
    useCurrentTranscript,
  };
}

type TranscriptEditor = ReturnType<typeof useTranscriptEditor>;

/** Resolve competing changes without silently discarding the composed text. */
export function TranscriptCompositionConflict({ editor }: { editor: TranscriptEditor }) {
  if (!editor.conflict) return null;
  return (
    <Banner tone="warning" title="The note changed while you were composing text">
      <p>Choose which version to keep. Keeping your composed text replaces the other change and includes speech received during composition.</p>
      <div className="flex gap-2 mt-2">
        <Button size="sm" onClick={editor.keepComposedText}>Keep composed text</Button>
        <Button size="sm" onClick={editor.useCurrentTranscript}>Use current note</Button>
      </div>
    </Banner>
  );
}
