/**
 * Regression tests for the patches made to the vendored Lumen files (see
 * src/renderer/src/ui/PATCHES.md). One test per behavioural fix; each fails if its patch is
 * reverted. Review refs (C#) are the cubic claims on PR #80; the "#64" blocks pin the adoption
 * prerequisites and the Toast `persistent` option added by issue #64.
 */
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IconButton } from '../src/ui/Button';
import { Combobox } from '../src/ui/Combobox';
import { Banner, ProgressBar } from '../src/ui/Feedback';
import { Field, PasswordInput } from '../src/ui/Forms';
import { EmptyState, KeyValueList, PageHeader, Section } from '../src/ui/Layout';
import { Dialog, Tooltip } from '../src/ui/Overlays';
import { Tabs } from '../src/ui/Tabs';
import { MAX_TOASTS, TOAST_DURATION_MS, TOAST_EXIT_MS, ToastProvider, useToast } from '../src/ui/Toast';
import { computeTooltipSide } from '../src/ui/tooltip-position';

const RENDERER_SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
const uiCss = readFileSync(join(RENDERER_SRC, 'ui/ui.css'), 'utf8');

const noop = (): void => undefined;

describe('C2 Tabs: no matching enabled tab', () => {
  it('ArrowLeft from the roving tab stop (first tab) goes to the last tab', () => {
    const onChange = vi.fn();
    render(
      <Tabs
        label="t"
        value="missing"
        onChange={onChange}
        items={[
          { id: 'a', label: 'A', panel: null },
          { id: 'b', label: 'B', panel: null },
          { id: 'c', label: 'C', panel: null },
        ]}
      />
    );
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenCalledWith('c');
    onChange.mockClear();
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('b');
  });
});

describe('C3 KeyValueList: optional stable row key', () => {
  it('keeps a keyed row DOM node when rows are reordered', () => {
    const rows = [
      { key: 'a', label: 'A', value: '1' },
      { key: 'b', label: 'B', value: '2' },
    ];
    const { container, rerender } = render(<KeyValueList items={rows} />);
    const rowA = Array.from(container.querySelectorAll('.ui-kv__row')).find((r) => r.textContent === 'A1');
    rerender(<KeyValueList items={[rows[1], rows[0]]} />);
    const after = Array.from(container.querySelectorAll('.ui-kv__row')).find((r) => r.textContent === 'A1');
    expect(rowA).toBeDefined();
    expect(after).toBe(rowA);
  });
});

describe('C5 overlay stack: Escape during IME composition', () => {
  const escape = (isComposing: boolean): KeyboardEvent => {
    const e = new KeyboardEvent('keydown', { key: 'Escape', isComposing, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e;
  };
  it('a non-dismissible dialog keeps the default action of a composing Escape, and still swallows a plain one', () => {
    render(
      <Dialog open dismissible={false} title="Gate">
        <button type="button">ok</button>
      </Dialog>
    );
    expect(escape(true).defaultPrevented).toBe(false);
    expect(escape(false).defaultPrevented).toBe(true);
  });
});

describe('C6/C18/C21 numeric 0 content is rendered', () => {
  it('Banner renders a 0 title and 0 children', () => {
    const { container } = render(<Banner title={0}>{0}</Banner>);
    expect(container.querySelector('.ui-banner__title')?.textContent).toBe('0');
    expect(container.querySelector('.ui-banner__text')?.textContent).toBe('0');
  });
  it('Section, PageHeader and EmptyState render a 0 description', () => {
    const { container } = render(
      <>
        <Section title="s" description={0} />
        <PageHeader title="p" description={0} />
        <EmptyState title="e" description={0} />
      </>
    );
    for (const c of ['ui-section__desc', 'ui-page-header__desc', 'ui-empty__desc']) {
      expect(container.querySelector(`.${c}`)?.textContent, c).toBe('0');
    }
  });
  it('Field renders 0 help/error and wires aria-describedby / aria-invalid', () => {
    render(
      <Field label="f" help={0} error={0}>
        {(c) => <input {...c} data-testid="ctl" />}
      </Field>
    );
    const ctl = screen.getByTestId('ctl');
    const ids = (ctl.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(document.getElementById(id)?.textContent).toBe('0');
    expect(ctl).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('C7 ProgressBar: announced value is clamped like the fill', () => {
  it('clamps aria-valuenow into [0, max]', () => {
    const { rerender } = render(<ProgressBar label="p" value={150} max={100} />);
    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '100');
    expect((bar.firstElementChild as HTMLElement).style.width).toBe('100%');
    rerender(<ProgressBar label="p" value={-5} max={100} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    rerender(<ProgressBar label="p" value={30} max={60} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30');
  });
});

describe('C11 PasswordInput: disabled disables the reveal toggle', () => {
  it('passes disabled to the toggle', () => {
    const { rerender } = render(<PasswordInput aria-label="pw" disabled />);
    expect(screen.getByRole('button', { name: 'Show password' })).toBeDisabled();
    rerender(<PasswordInput aria-label="pw" />);
    expect(screen.getByRole('button', { name: 'Show password' })).toBeEnabled();
  });
});

describe('C12 Tooltip: Escape dismisses a hover-only tooltip', () => {
  it('hides when focus is outside the trigger', () => {
    render(
      <>
        <button type="button">other</button>
        <Tooltip content="tip">
          <button type="button">trigger</button>
        </Tooltip>
      </>
    );
    screen.getByRole('button', { name: 'other' }).focus();
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'trigger' }));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('stays shown when the Escape only ends an IME composition elsewhere', () => {
    render(
      <>
        <button type="button">other</button>
        <Tooltip content="tip">
          <button type="button">trigger</button>
        </Tooltip>
      </>
    );
    screen.getByRole('button', { name: 'other' }).focus();
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'trigger' }));
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape', isComposing: true });
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
  });
});

describe('C13/C14 Dialog', () => {
  it('C13: with no live opener, focus goes to the topmost remaining dialog (boot layer), not the last in DOM order', () => {
    function Page({ opener, c, ab }: { opener: boolean; c: boolean; ab: boolean }): JSX.Element {
      return (
        <>
          {opener ? <button type="button">opener</button> : null}
          <Dialog open={c} onClose={noop} title="C" testId="dlg-c">
            <button type="button">c-btn</button>
          </Dialog>
          <Dialog open={ab} onClose={noop} layer="boot" title="A" testId="dlg-a">
            <button type="button">a-btn</button>
          </Dialog>
          <Dialog open={ab} onClose={noop} title="B" testId="dlg-b">
            <button type="button">b-btn</button>
          </Dialog>
        </>
      );
    }
    const { rerender } = render(<Page opener c={false} ab={false} />);
    act(() => screen.getByRole('button', { name: 'opener' }).focus());
    rerender(<Page opener c ab={false} />); // C opens from the opener
    rerender(<Page opener c ab />); // DOM order is now C, A (boot), B
    rerender(<Page opener={false} c ab />); // C's opener is gone
    act(() => screen.getByRole('button', { name: 'c-btn' }).focus());
    rerender(<Page opener={false} c={false} ab />); // C closes with focus inside it
    // Last in DOM order would be B; the boot dialog A is the topmost.
    expect(document.activeElement).toBe(screen.getByTestId('dlg-a'));
  });

  it('C14: a hidden input is not a Tab stop (the trap wraps to the last visible control)', () => {
    render(
      <Dialog open onClose={noop} title="T">
        <button type="button">first</button>
        <button type="button">last</button>
        <input type="hidden" name="h" value="x" />
      </Dialog>
    );
    const first = screen.getByRole('button', { name: 'first' });
    const last = screen.getByRole('button', { name: 'last' });
    act(() => last.focus());
    const notPrevented = fireEvent.keyDown(last, { key: 'Tab' });
    expect(notPrevented).toBe(false);
    expect(document.activeElement).toBe(first);
  });

  it('C14: a hidden input with an explicit tabindex is not a Tab stop either', () => {
    render(
      <Dialog open onClose={noop} title="T">
        <button type="button">first</button>
        <button type="button">last</button>
        <input type="hidden" name="h" value="x" tabIndex={0} />
      </Dialog>
    );
    const first = screen.getByRole('button', { name: 'first' });
    const last = screen.getByRole('button', { name: 'last' });
    act(() => last.focus());
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
  });
});

describe('C16/C17 Combobox', () => {
  function Host({ options, initial = '' }: { options: string[]; initial?: string }): JSX.Element {
    const [v, setV] = useState(initial);
    return <Combobox aria-label="c" value={v} onValueChange={setV} options={options} />;
  }
  it('C16: clicking the input while the list is open keeps it open', () => {
    render(<Host options={['alpha', 'beta']} />);
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(input);
    expect(input).toHaveAttribute('aria-expanded', 'true');
  });
  it('C16: clicking the input while closed opens it', () => {
    render(<Host options={['alpha', 'beta']} />);
    const input = screen.getByRole('combobox');
    fireEvent.click(input);
    expect(input).toHaveAttribute('aria-expanded', 'true');
  });
  it('C17: duplicate option names mark only one option selected', () => {
    render(<Host options={['a', 'a', 'b']} initial="a" />);
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
    const selected = screen.getAllByRole('option').filter((o) => o.getAttribute('aria-selected') === 'true');
    expect(selected).toHaveLength(1);
  });
});

describe('C20 IconButton: title is consumed by the custom Tooltip', () => {
  it('does not forward title to the native button, and shows it in the tooltip', () => {
    render(<IconButton icon="eye" aria-label="Open" title="Open the file" />);
    const btn = screen.getByRole('button', { name: 'Open' });
    expect(btn).not.toHaveAttribute('title');
    fireEvent.mouseEnter(btn);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Open the file');
  });
});

/* ------------------------------------------------------------------ #64 adoption prerequisites */

describe('#64 P1 Tooltip end placement flips to the start side when it does not fit', () => {
  it('computeTooltipSide: keeps end when it fits, flips when start overflows less, ties stay at end', () => {
    // trigger 900-980, gap 8, tip 200 wide.
    const trigger = { left: 900, right: 980 };
    const atEnd = { left: 988, right: 1188 };
    expect(computeTooltipSide(atEnd, trigger, 'end', 1400)).toBe('end');
    expect(computeTooltipSide(atEnd, trigger, 'end', 1024)).toBe('start');
    // Measured from the start side it rendered on, the answer is stable (no flip-flop).
    const atStart = { left: 692, right: 892 };
    expect(computeTooltipSide(atStart, trigger, 'start', 1024)).toBe('start');
    expect(computeTooltipSide(atStart, trigger, 'start', 1400)).toBe('end');
    // Neither side fits: the start side only wins when it overflows strictly less.
    const narrowTrigger = { left: 100, right: 180 };
    const wide = { left: 188, right: 488 };
    // end overflows by 96, start by 216: stay at end.
    expect(computeTooltipSide(wide, narrowTrigger, 'end', 400)).toBe('end');
    // end overflows by 196, start by 16: flip.
    expect(computeTooltipSide({ left: 388, right: 688 }, { left: 300, right: 380 }, 'end', 500)).toBe('start');
    // A tie (216 each) stays at end.
    expect(computeTooltipSide(wide, narrowTrigger, 'end', 280)).toBe('end');
  });

  function mockRects(viewportWidth: number): () => void {
    const proto = HTMLElement.prototype;
    const original = proto.getBoundingClientRect;
    const width = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth');
    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: viewportWidth });
    proto.getBoundingClientRect = function (this: HTMLElement) {
      const rect = (left: number, right: number) =>
        ({ left, right, top: 0, bottom: 20, width: right - left, height: 20, x: left, y: 0, toJSON: () => ({}) }) as DOMRect;
      if (this.getAttribute('role') === 'tooltip') {
        // Where the CSS would place a 200px bubble 8px beside a 900-980 trigger.
        return this.classList.contains('ui-tooltip--start') ? rect(692, 892) : rect(988, 1188);
      }
      if (this.querySelector('[role="tooltip"]')) return rect(900, 980);
      return rect(0, 0);
    };
    return () => {
      proto.getBoundingClientRect = original;
      if (width) Object.defineProperty(document.documentElement, 'clientWidth', width);
      else delete (document.documentElement as unknown as Record<string, unknown>).clientWidth;
    };
  }

  it('renders on the start side near the right edge, and on the end side when it fits', () => {
    for (const [viewport, flipped] of [
      [1024, true],
      [1400, false],
    ] as const) {
      const restore = mockRects(viewport);
      try {
        const { unmount } = render(
          <Tooltip content="tip" placement="end">
            <button type="button">trigger</button>
          </Tooltip>
        );
        fireEvent.mouseEnter(screen.getByRole('button', { name: 'trigger' }));
        const tip = screen.getByRole('tooltip');
        expect(tip).toHaveClass('ui-tooltip--end');
        expect(tip.classList.contains('ui-tooltip--start'), `viewport ${viewport}`).toBe(flipped);
        unmount();
      } finally {
        restore();
      }
    }
  });

  it('re-flips when the window is resized while the tooltip is shown, and stops listening once hidden', () => {
    const restore = mockRects(1400);
    const setViewport = (value: number) =>
      Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value });
    try {
      const addSpy = vi.spyOn(window, 'addEventListener');
      const removeSpy = vi.spyOn(window, 'removeEventListener');
      const { unmount } = render(
        <Tooltip content="tip" placement="end">
          <button type="button">trigger</button>
        </Tooltip>
      );
      const trigger = screen.getByRole('button', { name: 'trigger' });
      fireEvent.mouseEnter(trigger);
      expect(screen.getByRole('tooltip')).not.toHaveClass('ui-tooltip--start');
      const resizeAdds = () => addSpy.mock.calls.filter(([type]) => type === 'resize').length;
      const resizeRemoves = () => removeSpy.mock.calls.filter(([type]) => type === 'resize').length;
      expect(resizeAdds()).toBe(1);

      setViewport(1024);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(screen.getByRole('tooltip')).toHaveClass('ui-tooltip--start');

      setViewport(1400);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(screen.getByRole('tooltip')).not.toHaveClass('ui-tooltip--start');

      fireEvent.mouseLeave(trigger);
      expect(resizeRemoves()).toBe(1);
      unmount();
      addSpy.mockRestore();
      removeSpy.mockRestore();
    } finally {
      restore();
    }
  });

  it('ui.css positions the flipped bubble on the start side', () => {
    expect(uiCss).toMatch(/\.ui-tooltip--end\.ui-tooltip--start\s*\{[^}]*right:\s*calc\(100% \+ var\(--space-2\)\)/);
  });
});

describe('#64 P3 Tooltip inside an open dialog: Escape dismisses the tooltip before the dialog', () => {
  function Harness({ dismissible, onClose }: { dismissible: boolean; onClose: () => void }): JSX.Element {
    const body = (
      <>
        <button type="button">other</button>
        <Tooltip content="tip">
          <button type="button">trigger</button>
        </Tooltip>
      </>
    );
    return dismissible ? (
      <Dialog open title="Dlg" onClose={onClose}>
        {body}
      </Dialog>
    ) : (
      <Dialog open dismissible={false} title="Dlg">
        {body}
      </Dialog>
    );
  }
  const escapeAt = (target: Element): KeyboardEvent => {
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(e);
    });
    return e;
  };

  for (const dismissible of [true, false]) {
    for (const focusAt of ['body', 'panel'] as const) {
      it(`${dismissible ? 'dismissible' : 'non-dismissible'} dialog, focus on ${focusAt}: first Escape hides the hover-only tooltip only`, () => {
        const onClose = vi.fn();
        render(<Harness dismissible={dismissible} onClose={onClose} />);
        const pageEscape = vi.fn();
        window.addEventListener('keydown', pageEscape);
        try {
          if (focusAt === 'body') (document.activeElement as HTMLElement | null)?.blur();
          else screen.getByRole('button', { name: 'other' }).focus();
          fireEvent.mouseEnter(screen.getByRole('button', { name: 'trigger' }));
          expect(screen.getByRole('tooltip')).toBeInTheDocument();

          const first = escapeAt(document.activeElement ?? document.body);
          expect(screen.queryByRole('tooltip'), 'the tooltip is dismissed first').toBeNull();
          expect(screen.getByRole('dialog')).toBeInTheDocument();
          expect(onClose).not.toHaveBeenCalled();
          expect(first.defaultPrevented).toBe(true);

          escapeAt(document.activeElement ?? document.body);
          expect(onClose).toHaveBeenCalledTimes(dismissible ? 1 : 0);
          // Neither Escape reaches the page behind the dialog.
          expect(pageEscape).not.toHaveBeenCalled();
        } finally {
          window.removeEventListener('keydown', pageEscape);
        }
      });
    }
  }

  it('a tooltip inside a covered lower dialog does not swallow Escape: the top dialog closes in one press', () => {
    function Nested({ onCloseTop }: { onCloseTop: () => void }): JSX.Element {
      const [top, setTop] = useState(false);
      return (
        <>
          <Dialog open title="Lower" onClose={noop}>
            <Tooltip content="tip">
              <button type="button" onClick={() => setTop(true)}>
                opener
              </button>
            </Tooltip>
          </Dialog>
          <Dialog
            open={top}
            title="Upper"
            onClose={() => {
              setTop(false);
              onCloseTop();
            }}
          >
            <button type="button">inner</button>
          </Dialog>
        </>
      );
    }
    const onCloseTop = vi.fn();
    render(<Nested onCloseTop={onCloseTop} />);
    const opener = screen.getByRole('button', { name: 'opener' });
    fireEvent.mouseEnter(opener);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.click(opener);
    const inner = screen.getByRole('button', { name: 'inner' });
    // Opening the upper dialog moved focus and hid the tooltip; the pointer is still over the
    // trigger, so it shows again while covered.
    fireEvent.mouseEnter(opener);
    expect(screen.getByRole('tooltip'), 'the lower dialog tooltip is still shown').toBeInTheDocument();
    inner.focus();
    escapeAt(inner);
    expect(onCloseTop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'inner' })).toBeNull();
  });

  it('a non-modal, non-dismissible overlay on top does not hide the dialog below from tooltip-first', () => {
    const onClose = vi.fn();
    render(
      <>
        <Dialog open title="Lower" onClose={onClose}>
          <Tooltip content="tip">
            <button type="button">trigger</button>
          </Tooltip>
        </Dialog>
        <Dialog open modal={false} dismissible={false} title="Passive">
          <span>info</span>
        </Dialog>
      </>
    );
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'trigger' }));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    escapeAt(document.body);
    expect(screen.queryByRole('tooltip'), 'the tooltip goes first').toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    escapeAt(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('with no dialog open, the tooltip keeps its own Escape and the key still reaches the page', () => {
    render(
      <>
        <button type="button">other</button>
        <Tooltip content="tip">
          <button type="button">trigger</button>
        </Tooltip>
      </>
    );
    const pageEscape = vi.fn();
    window.addEventListener('keydown', pageEscape);
    try {
      screen.getByRole('button', { name: 'other' }).focus();
      fireEvent.mouseEnter(screen.getByRole('button', { name: 'trigger' }));
      escapeAt(document.activeElement as Element);
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(pageEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', pageEscape);
    }
  });
});

describe('#64 P4 ui.css carries no dead app-shell rules', () => {
  it('has no .ui-shell selector left', () => {
    expect(uiCss).not.toMatch(/\.ui-shell/);
  });
});

describe('#64 AC4 Toast persistent option', () => {
  function Shooter({ calls }: { calls: Array<[string, 'error' | 'info', boolean?]> }): JSX.Element {
    const { showToast } = useToast();
    return (
      <button
        type="button"
        onClick={() => calls.forEach(([m, t, p]) => showToast(m, t, p === undefined ? undefined : { persistent: p }))}
      >
        fire
      </button>
    );
  }
  const fire = (calls: Array<[string, 'error' | 'info', boolean?]>) => {
    render(
      <ToastProvider>
        <Shooter calls={calls} />
      </ToastProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'fire' }));
  };
  const viewportText = () => document.querySelector('.ui-toast-viewport')?.textContent ?? '';
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a persistent toast outlives the duration; a plain one is removed', () => {
    vi.useFakeTimers();
    fire([
      ['kept', 'error', true],
      ['gone', 'info'],
    ]);
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS * 5 + TOAST_EXIT_MS);
    });
    expect(viewportText()).toContain('kept');
    expect(viewportText()).not.toContain('gone');
  });

  it('the MAX_TOASTS cap drops the oldest plain toast, never a persistent one', () => {
    const plain = Array.from({ length: MAX_TOASTS + 2 }, (_, i) => [`plain ${i}`, 'info'] as [string, 'info']);
    fire([['kept', 'error', true], ...plain]);
    expect(viewportText()).toContain('kept');
    expect(document.querySelectorAll('[data-toast-id]')).toHaveLength(MAX_TOASTS);
    expect(viewportText()).not.toContain('plain 0');
    expect(viewportText()).toContain(`plain ${MAX_TOASTS + 1}`);
  });

  it('with only persistent toasts the list exceeds the cap rather than drop one', () => {
    fire(Array.from({ length: MAX_TOASTS + 2 }, (_, i) => [`err ${i}`, 'error', true] as [string, 'error', boolean]));
    expect(document.querySelectorAll('[data-toast-id]')).toHaveLength(MAX_TOASTS + 2);
  });

  it('a new info toast is still shown when MAX_TOASTS persistent errors fill the list', () => {
    const errors = Array.from({ length: MAX_TOASTS }, (_, i) => [`err ${i}`, 'error', true] as [string, 'error', boolean]);
    fire([...errors, ['fresh info', 'info']]);
    expect(viewportText()).toContain('fresh info');
    expect(document.querySelectorAll('[data-toast-id]')).toHaveLength(MAX_TOASTS + 1);
  });

  // Issues toasts one act() at a time, so a running timer exists before the next call.
  function renderShow(): (message: string, type: 'error' | 'info', persistent?: boolean) => void {
    let show: ReturnType<typeof useToast>['showToast'] = () => undefined;
    function Capture(): null {
      show = useToast().showToast;
      return null;
    }
    render(
      <ToastProvider>
        <Capture />
      </ToastProvider>
    );
    return (message, type, persistent) =>
      act(() => {
        show(message, type, persistent === undefined ? undefined : { persistent });
      });
  }

  it('a persistent repeat of a showing plain toast makes it persistent (its running timer is cancelled)', () => {
    vi.useFakeTimers();
    const show = renderShow();
    show('same', 'error');
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS / 2);
    });
    expect(viewportText()).toContain('same');
    show('same', 'error', true);
    expect(document.querySelectorAll('[data-toast-id]')).toHaveLength(1);
    // Past the ORIGINAL timer's expiry and several whole durations.
    act(() => {
      vi.advanceTimersByTime(TOAST_DURATION_MS * 5 + TOAST_EXIT_MS);
    });
    expect(viewportText()).toContain('same');
  });

  describe('hover and focus never arm a timer on a persistent toast', () => {
    const cycle = (): void => {
      const item = document.querySelector('[data-toast-id]') as HTMLElement;
      const dismiss = screen.getByRole('button', { name: /dismiss notification/i });
      fireEvent.mouseEnter(item);
      act(() => {
        vi.advanceTimersByTime(TOAST_DURATION_MS / 2);
      });
      fireEvent.mouseLeave(item);
      fireEvent.focus(dismiss);
      act(() => {
        vi.advanceTimersByTime(TOAST_DURATION_MS / 2);
      });
      fireEvent.blur(dismiss);
    };

    it('a persistent error toast survives hover and focus cycles', () => {
      vi.useFakeTimers();
      renderShow()('stays', 'error', true);
      cycle();
      act(() => {
        vi.advanceTimersByTime(TOAST_DURATION_MS * 5 + TOAST_EXIT_MS);
      });
      expect(viewportText()).toContain('stays');
    });

    it('control: the same cycle on a plain toast still dismisses it', () => {
      vi.useFakeTimers();
      renderShow()('goes', 'info');
      cycle();
      act(() => {
        vi.advanceTimersByTime(TOAST_DURATION_MS * 5 + TOAST_EXIT_MS);
      });
      expect(viewportText()).not.toContain('goes');
    });
  });
});

describe('#64 app CSS honours reduced motion', () => {
  it('the record pulse and the loading spinner stop under prefers-reduced-motion', () => {
    const css = readFileSync(join(RENDERER_SRC, 'components/RecordButton.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/\.omsat-record-pulse\s*\{[^}]*animation:[^;}]*infinite/);
    // box-shadow only: a transform in the keyframes would override the button's hover / active scale.
    const keyframes = css.match(/@keyframes omsat-record-pulse\s*\{[\s\S]*?\}\s*\}/)?.[0] ?? '';
    expect(keyframes).toContain('box-shadow');
    expect(keyframes).not.toMatch(/transform/);
    expect(css).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.omsat-record-pulse\s*\{\s*animation:\s*none;?\s*\}/
    );
    expect(readFileSync(join(RENDERER_SRC, 'components/LoadingScreen.tsx'), 'utf8')).toMatch(
      /animate-spin motion-reduce:animate-none/
    );
  });
});
