# Patches to vendored Lumen files

Files vendored from trainingapp@ce6b7c6 carry `/* VENDORED-FROM trainingapp@ce6b7c6 */` on line 1.
A file changed after vendoring says `/* VENDORED-FROM trainingapp@ce6b7c6 (patched: see PATCHES.md) */`
instead and has exactly one entry below (`lumen-vendor-inventory.test.ts` pins both directions). Each
behavioural patch has a regression test in `__tests__/lumen-patches.test.tsx`.
Paths are relative to `src/renderer/`. "Review" refs are the review comments on ZaxbyHub/omsat#80
(issue #63): C# are the cubic findings, TF# the test-review findings.

Upstream may want these fixes too; when re-vendoring, re-apply or drop an entry deliberately.

### `src/ui/cx.ts`
- What: added `present(node)`, true for anything that renders (keeps the number 0; drops null, undefined, booleans, "").
- Why: truthiness checks dropped a numeric 0 title, description, help or error. Shared by Layout, Feedback and Forms.
- Review: C6, C18, C21.

### `src/ui/Tabs.tsx`
- What: keyboard navigation starts from index 0 (the roving tab stop) when `value` matches no enabled tab.
- Why: the index was -1, so ArrowLeft jumped to the second-to-last tab instead of the last.
- Review: C2.

### `src/ui/Layout.tsx`
- What: Section, PageHeader and EmptyState render a 0 description (`present`); `KeyValueItem` gains an optional `key`, used as the row key (index when omitted).
- Why: a numeric 0 description was dropped; index keys made reordered rows reuse the wrong DOM nodes.
- Review: C3, C18.

### `src/ui/Feedback.tsx`
- What: Banner renders a 0 title and 0 children (`present`); ProgressBar clamps `aria-valuenow` to [0, max] with the same value that sizes the fill.
- Why: a numeric 0 was dropped; the announced value could exceed the bounds while the painted fill was clamped.
- Review: C6, C7.

### `src/ui/Button.tsx`
- What: IconButton consumes `title` (it feeds the custom Tooltip) instead of also forwarding it to the native button.
- Why: a native title tooltip and the custom tooltip showed at the same time.
- Review: C20.

### `src/ui/overlayStack.ts`
- What: a non-dismissible overlay no longer calls `preventDefault()` on an Escape that has `isComposing` set.
- Why: the Escape that cancels an IME composition must keep its default action; propagation is still stopped.
- Review: C5.

### `src/ui/Forms.tsx`
- What: Field treats a 0 help/error as present (text, `aria-describedby`, `aria-invalid`); PasswordInput passes `disabled` to its reveal toggle.
- Why: a numeric 0 was dropped; a disabled password field kept a working reveal button.
- Review: C11, C21.

### `src/ui/Combobox.tsx`
- What: a click on the input only opens the list (it no longer toggles it closed); with duplicate option names only the first match is `aria-selected`.
- Why: clicking the focused input to place the caret closed the popup; several options reported as selected in a single-select listbox.
- Review: C16, C17.

### `src/ui/Overlays.tsx`
- What: `FOCUSABLE` excludes `input[type=hidden]` in every arm, including one carrying a `tabindex`; the focus fallback after a dialog closes without a live opener picks `stackOrder(remaining)[0]`; a shown Tooltip also dismisses on Escape pressed anywhere in the document (when not already default-prevented and not ending an IME composition). Not covered: a hover-only tooltip inside an open dialog, whose Escape the overlay stack consumes first; that is listed for #64, which adopts these primitives.
- Why: a hidden input broke the Tab trap edge; the last dialog in DOM order is not the topmost (the boot layer outranks it); a hover-only tooltip could not be dismissed with focus outside it (WCAG 1.4.13).
- Review: C12, C13, C14.

### `__tests__/ui-disabled.test.ts`
- What: the disabled+selected segmented colour is resolved through the same specificity/source-order cascade as the cursor checks, with controls for the selected and plain-disabled cases.
- Why: the old assertion only checked that some rule declared `color`, not that it wins.
- Review: C4.

### `__tests__/ui-token-hygiene.test.ts`
- What: rejects CSS named colours (values and TS/TSX colour-ish literals; `transparent`, `currentColor`, `inherit` and system colours stay legal); private `--ui-*` properties are validated per owning component (the setter file, and only rules whose selector names a class that file emits) instead of one global set.
- Why: `red` passed the colour-literal guard; any file could use any private property once one component set it.
- Review: C8, C9.

### `__tests__/lumen-tokens.contrast.test.ts`
- What: the status-border boundary check composites the translucent border over `--{s}-subtle` over the page surface and compares it with the surface outside the banner, for surface, canvas and raised.
- Why: it composited the border over the bare surface, but a banner paints its fill under the border. The corrected model passes (minimum 3.04:1); no token changed.
- Review: C15.

### `__tests__/ui-motion.test.ts`
- What: also parses `toast.css`: every `animation` / `transition` rule there must be set to `none` under `prefers-reduced-motion: reduce`.
- Why: the guard only read `ui.css`, so the toast motion was unchecked.
- Review: TF-3.
