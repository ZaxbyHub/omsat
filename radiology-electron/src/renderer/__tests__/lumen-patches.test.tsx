/**
 * Regression tests for the patches made to the vendored Lumen files (see
 * src/renderer/src/ui/PATCHES.md). One test per behavioural fix; each fails if its patch is
 * reverted. Review refs (C#) are the cubic claims on PR #80.
 */
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { IconButton } from '../src/ui/Button';
import { Combobox } from '../src/ui/Combobox';
import { Banner, ProgressBar } from '../src/ui/Feedback';
import { Field, PasswordInput } from '../src/ui/Forms';
import { EmptyState, KeyValueList, PageHeader, Section } from '../src/ui/Layout';
import { Dialog, Tooltip } from '../src/ui/Overlays';
import { Tabs } from '../src/ui/Tabs';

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
