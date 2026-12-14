# Patches to vendored Lumen files

Files vendored from trainingapp@ce6b7c6 carry `/* VENDORED-FROM trainingapp@ce6b7c6 */` on line 1.
A file changed after vendoring says `/* VENDORED-FROM trainingapp@ce6b7c6 (patched: see PATCHES.md) */`
instead and has exactly one entry below (`lumen-vendor-inventory.test.ts` pins both directions). Each
behavioural patch has a regression test in `__tests__/lumen-patches.test.tsx`.
Paths are relative to `src/renderer/`. "Review" refs are the review comments on ZaxbyHub/omsat#80
(issue #63): C# are the cubic findings, TF# the test-review findings. "#64 P#" refs are the adoption
prerequisites carried into issue #64 (the re-skin that adopts these primitives) from that review.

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
- What: a non-dismissible overlay no longer calls `preventDefault()` on an Escape that has `isComposing` set. Tooltips join the stack (`registerTooltip`): while an overlay is registered, an Escape (not ending an IME composition) with a shown tooltip inside the TOPMOST live overlay panel (the first panel in stack order that is modal, dismissible or holds the target, the routing loop's own predicate) dismisses that tooltip and is consumed; a tooltip inside a covered lower dialog does not swallow the Escape, so the top dialog closes in one press; the next Escape reaches the overlay as before. Registering a tooltip does not install the listener, so with no overlay open the Tooltip's own document listener still handles Escape. The stack also exports `routeAppShortcut`, which lets app shortcuts run only when no live overlay owns the keyboard event.
- Why: the Escape that cancels an IME composition must keep its default action; propagation is still stopped. The stack's capture-phase listener consumed Escape before a hover-only tooltip inside a dialog could see it, so closing the dialog was the only way to dismiss the tooltip (WCAG 1.4.13 dismiss-first). App shortcuts must not trigger through an open overlay.
- Review: C5, #64 P3, #96.

### `src/ui/index.ts`
- What: exports `routeAppShortcut` from the Lumen UI barrel.
- Why: app keyboard shortcuts must use the barrel-only UI import path while respecting overlay ownership.
- Review: #95, #96, PR #111.

### `src/ui/Forms.tsx`
- What: Field treats a 0 help/error as present (text, `aria-describedby`, `aria-invalid`); PasswordInput passes `disabled` to its reveal toggle.
- Why: a numeric 0 was dropped; a disabled password field kept a working reveal button.
- Review: C11, C21.

### `src/ui/Combobox.tsx`
- What: a click on the input only opens the list (it no longer toggles it closed); with duplicate option names only the first match is `aria-selected`.
- Why: clicking the focused input to place the caret closed the popup; several options reported as selected in a single-select listbox.
- Review: C16, C17.

### `src/ui/Overlays.tsx`
- What: `FOCUSABLE` excludes `input[type=hidden]` in every arm, including one carrying a `tabindex`; the focus fallback after a dialog closes without a live opener picks `stackOrder(remaining)[0]`; a shown Tooltip also dismisses on Escape pressed anywhere in the document (when not already default-prevented and not ending an IME composition). A shown Tooltip registers with the overlay stack (`registerTooltip`), so inside an open dialog its Escape dismisses it before the dialog. The `end` placement flips to the trigger's start side when the bubble would overflow the viewport's right edge and the start side overflows less (`computeTooltipSide`, class `ui-tooltip--start`); while shown, a window `resize` re-measures the flip / shift (listener removed on hide / unmount). In the overlay stack only tooltips inside the topmost live panel are dismissed first, so a tooltip in a covered lower dialog does not swallow the Escape that closes the dialog above it. Dialog registers its optional `closeShortcut` and `shortcutOpener` with the overlay stack.
- Why: a hidden input broke the Tab trap edge; the last dialog in DOM order is not the topmost (the boot layer outranks it); a hover-only tooltip could not be dismissed with focus outside it, or at all inside a dialog (WCAG 1.4.13); an `end` tooltip on a control near the right edge was clipped off-screen. The top dialog can close on its matching shortcut and return focus to the saved opener.
- Review: C12, C13, C14; #64 P1, P3; #96.

### `src/ui/tooltip-position.ts`
- What: added `computeTooltipSide(tip, trigger, side, viewportWidth, margin)`, which keeps `end` when the bubble fits and returns `start` only when the start side overflows strictly less.
- Why: the `end` placement had no collision handling, unlike `top`/`bottom` (which shift). Kept pure so it is unit-tested without layout.
- Review: #64 P1.

### `src/ui/Toast.tsx`
- What: `showToast(message, type, options?)` accepts `{ persistent: true }`: such a toast starts no auto-dismiss timer, is never dropped by the MAX_TOASTS cap (nor is the toast just added), and an identical repeat makes a showing toast persistent. A replacement key groups related notices and lets an explicit new recording attempt acknowledge only its own startup error.
- Why: clinical errors must stay until the user dismisses them (issue #64 AC4); the vendored toast always auto-dismissed after 5 s and the cap could evict an unread error.
- Review: #64 AC4, #86.

### `src/ui/ui.css`
- What: removed the unused AppShell rules (`.ui-shell*` and their forced-colors lines; the page header keeps its forced-colors border); added `.ui-tooltip--end.ui-tooltip--start`, the flipped `end` placement and its hover bridge.
- Why: the app shell is the app's own grid layout, so the shell CSS was dead weight in the shipped sheet; the flip needs its position rule.
- Review: #64 P1, P4.

### `src/styles/lumen-tokens.css`
- What: raised the `--{s}-border` alphas so a banner border is at least 3:1 against its own `--{s}-subtle` fill as well as against the page outside: light warning 0.75 to 0.8, danger 0.6 to 0.65, info 0.7 to 0.75; dark success and warning 0.45 to 0.55, danger 0.6 to 0.75, info 0.55 to 0.65. Each changed line keeps the old value in a comment.
- Why: the inner edge measured 2.56:1 (dark success on raised) and 2.80:1 (light danger), below WCAG 1.4.11. Minimums are now 3.03:1 inside and 3.13:1 outside.
- Review: #64 P2.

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
- What (#64): adds the inner-side check, the same composited edge against the banner's own fill (`--{s}-subtle` over each base), which must also be at least 3:1.
- Why (#64): the outer check alone passed borders that were 2.56:1 against the fill they enclose; `lumen-tokens.css` was raised to meet both.
- Review: C15; #64 P2.

### `__tests__/ui-motion.test.ts`
- What: also parses `toast.css`: every `animation` / `transition` rule there must be set to `none` under `prefers-reduced-motion: reduce`.
- Why: the guard only read `ui.css`, so the toast motion was unchecked.
- Review: TF-3.

### `src/ui/toast.css`
- What: leaves room below the notice viewport for the recording control and timer. Keeps scrollable notices below the toolbar at minimum window size.
- Why: persistent interruption and loss notices could intercept Start and Stop in a small window (#85).
- Review: #85.
- The Toast provider supports a replacement key so consecutive lost windows can update one live notice per take (#86).
