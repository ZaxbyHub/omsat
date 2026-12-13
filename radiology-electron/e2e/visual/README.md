# Visual smoke and whole-app sweep (e2e/visual)

Pixel, accessibility and layout checks of the production renderer on Windows, in Playwright's
bundled Chromium. Two layers share one config (`playwright.visual.config.ts`):

| Layer | Files | What it is for |
| --- | --- | --- |
| Smoke (issue #64) | `smoke.visual.ts`, 7 baselines in `__screenshots__/win32/` | A fast check of the dark theme's main states. It uses a 1% pixel budget and masks the live parts. |
| Sweep (issue #65) | `sweep.visual.ts`, `sweep-functional.visual.ts`, `sweep-lib.ts`, `manifest.json`, 76 baselines in `__screenshots__/win32/sweep/` | Every state in both themes at three window sizes, compared at zero tolerance. Each state also gets an axe pass, and the run adds rendered-DOM geometry and z-order checks plus a functional smoke. |

Support files:

- `serve.mjs` serves `out/renderer` on 127.0.0.1.
- `electron-api-stub.ts` provides the `window.electronAPI` stub, the canonical device list and the per-page sweep setup.
- `fake-audio.ts` provides the tone that Chromium's fake microphone plays.
- `origin.ts` holds the off-loopback guard.
- `verify-manifest.mjs` checks the baseline set.
- `generate-gallery.mjs` writes `gallery/README.md`.

The app makes no network calls. Every spec fails if the page requests anything outside the loopback server.

## Running

Everything runs from `radiology-electron/`. You need a build (`npm run build`) and the browser
(`npx playwright install chromium`, a development-time download).

```
node e2e/visual/run-smoke.mjs                 # the 7-shot smoke only (fast)
node e2e/visual/run-smoke.mjs --all           # smoke + sweep, what CI runs
node e2e/visual/verify-manifest.mjs           # the baseline set matches manifest.json
node e2e/visual/generate-gallery.mjs          # regenerate gallery/README.md
```

To run one part of the sweep, select it by tag. These are the issue's acceptance commands:

```
npx playwright test -c playwright.visual.config.ts --grep @sweep-recording
npx playwright test -c playwright.visual.config.ts --grep "@sweep-geometry|@sweep-axe"
npx playwright test -c playwright.visual.config.ts --grep @sweep-smoke-functional
npx playwright test -c playwright.visual.config.ts --grep @sweep-pixels
```

| Tag | Covers |
| --- | --- |
| `@sweep-pixels` | Full-page and element captures of every manifest state, in both themes. |
| `@sweep-axe` | `@axe-core/playwright` on every state. Any violation fails, unless it is a named exception. |
| `@sweep-geometry` | The status bar is anchored to the bottom. The record button is centred, sits on the status bar and does not move when recording starts. The visualizer strip stays above the button. In Training Mode the button stays clear of the correction form. The Lumen z-contract (toast 1200 > dialog 1000 > control 3) is checked by hit tests. |
| `@sweep-recording` | Every state that records. Each one first passes the recording gate (below). |
| `@sweep-smoke-functional` | Keys: `Space`, `F2`, two-step `Esc` with its 3 s disarm, `Ctrl+,`, `?`. The Settings focus trap. Focus returns to the help dialog's opener. Toast lifecycle: info dismisses at 5 s, errors persist. Theme: persistence across reload, bootstrap-only resolution with the app bundle blocked, System following the OS live. |

The config runs with `workers: 1` and `retries: 0`. Each sweep test has a 180 s timeout. A
full local run of `--all` takes about 5 minutes.

## Determinism

Each page is set up before any app script runs (`sweep-lib.ts` `open()`):

- **Theme.** The preference is seeded in `localStorage` (`omsat.theme-preference`), and
  `prefers-color-scheme` is emulated to match. The real `theme-bootstrap.js` resolves it. `open()`
  asserts the resulting `data-theme`, so a bootstrap that silently fell back to dark fails the run
  instead of recording a wrong baseline.
- **Freeze seam.** `data-visual-freeze` is set on `<html>`. The init script can run before
  `<html>` exists, so it waits for the element with a MutationObserver, and `open()` asserts that
  the attribute is present.
- **Devices.** `enumerateDevices` returns the canonical microphone list
  (`CANONICAL_DEVICES`), so the Settings dropdown does not depend on the machine. `getUserMedia`
  stays real: Chromium's fake device plays `fake-audio.ts`'s tone.
- **Engine.** The `electronAPI` stub answers deterministically. Transcription modes are
  `draft`, `commit`, `error` and `hang`. `emit()` replays main-process events.
- **Before every capture.** Focus is blurred, the pointer is parked at (0,0), fonts are awaited,
  and the page settles for 300 ms. On the config side: fonts are pinned (`smoke.css`), Chromium uses
  software rendering with grayscale antialiasing, CSS animations are disabled and the caret is
  hidden.

### The freeze seam

Playwright's `animations: 'disabled'` stops CSS animations and transitions only. Three surfaces
animate from JavaScript instead. While `<html data-visual-freeze>` is present, each one renders a
single canonical frame and starts no timer:

| Surface | Normal behaviour | Frozen frame |
| --- | --- | --- |
| `AudioVisualizer` | `requestAnimationFrame` wave | Phase 1.2, level 160: both waves visible |
| `RecordButton` | Elapsed counter, ticking every 1 s | `00:00`, the button's mm:ss format |
| `LoadingScreen` | Cycling dots, every 500 ms | `...` |

The values live in `src/renderer/src/lib/visualFreeze.ts`.
`src/renderer/__tests__/visual-freeze-seam.test.tsx` pins them against an unfrozen control.
Nothing in the app sets the attribute. The functional smoke runs with the seam off.

### Recording states and the recording gate

A recording capture proceeds only after the RecordButton reports `Stop Recording`
(`expectRecording`). A recorder stuck in `starting` fails loudly and names what it observed. It
never produces a picture of an idle button labelled as a recording.

### Info-toast timing

An info toast dismisses itself after 5 s (`TOAST_DURATION_MS`). The `toast-info` state captures
it inside that window. The capture runs straight after the toast appears, and its only waits are
the 300 ms settle and the screenshot itself, about 1 s locally. If a slow runner ever pushes the
capture past 5 s, the toast is missing from the frame and the pixel test fails. It never passes
with the wrong picture. Error toasts persist, so they have no timing constraint.

## The matrix

`manifest.json` is the single source. The pixel spec iterates it, `verify-manifest.mjs` checks the
files against it, and `generate-gallery.mjs` renders it. The pixel spec also asserts that its
state drivers (`STATES` in `sweep-lib.ts`) name exactly the manifest's states.

- **Themes.** Dark and light. System resolves to one of them, so it is covered by the functional
  smoke rather than by pixels.
- **Viewports.**
  - `min` 750x550: the BrowserWindow minimum.
  - `default` 900x650: the BrowserWindow default.
  - `wide` 1280x800: a maximised laptop window.
  - All three viewports apply to 5 of the 18 states, the ones whose layout depends on width or
    height: idle, transcript-populated, recording, training-active and settings-top. The other 13
    states (dialogs, toasts, loading screens and the rest) are captured at the default viewport
    only, because their layout is the same at each size.
- **Elements.** Element shots are taken at the default viewport: the record button, status bar,
  control bar, transcript panel, vocabulary panel, correction form, and two Settings sections. They
  give a reviewer a close-up, and they localise a diff.
- **Count.** 18 states, 56 full-page and 20 element shots: 76 sweep PNGs, about 2.1 MB (2,088,873 bytes); with the smoke
  baselines all 83 PNGs under `win32/` are about 2.3 MB (2,321,302 bytes). The issue's
  target is about 40 to 80 shots.

### Tolerance and named exceptions

Every sweep capture is compared at zero tolerance (`maxDiffPixels: 0`, `threshold: 0`). An
unchanged UI must be pixel-identical. The only way to loosen a comparison is a named, scoped
exception in `sweep.visual.ts`:

- `PIXEL_EXCEPTIONS` is keyed by one shot (`<state>--<theme>--<viewport|element>`). Each entry
  carries its options and a reason.
- `AXE_EXCEPTIONS` is keyed by a rule id and lists the states it applies to, with a reason.

Both are empty. Blanket loosening, such as a global ratio or a whole-state mask, is not allowed.
Add an exception only together with its reason and a link to the issue that will remove it.

**CI escalation clause.** The baselines are recorded on a Windows 11 developer machine, and CI
compares them on `windows-latest`. If CI fails only on glyph-edge antialiasing, with the same
layout and colours, check the diff images in the `visual-smoke-results` artifact. Then follow
these steps in order:

1. Re-baseline from the CI artifact's `-actual.png` files. They are win32 too, so this rule allows
   it.
2. If CI does not reproduce its own output from run to run, add a named per-shot exception that
   states the measured pixel count.
3. If it is still not stable, pin the fonts harder, or move the sweep to its own job and raise it
   with the maintainers.

Never raise the tolerance for the whole sweep.

## Re-baselining

Re-baseline only for an intended visual change, and review every changed image.

1. `npm run build`
2. Re-record only what changed:
   `npx playwright test -c playwright.visual.config.ts --grep "<state or tag>" --update-snapshots`.
   For the smoke, use `node e2e/visual/run-smoke.mjs --grep "<test>" --update-snapshots`.
   - For a new or renamed state, edit `manifest.json` and the `STATES` driver first.
   - Delete the retired PNGs. `verify-manifest.mjs` reports orphans.
3. Look at each changed PNG, in both themes and at every viewport it has.
4. Run the full sweep twice. The second run must pass untouched, which proves determinism.
5. `node e2e/visual/verify-manifest.mjs`
6. `node e2e/visual/generate-gallery.mjs`, then commit `gallery/README.md` with the PNGs. CI
   fails if the gallery is stale.

### Never commit another platform's baselines

Font rendering differs between operating systems, so baselines are recorded and compared on
Windows only. `run-smoke.mjs` refuses to run on another OS. Playwright writes to
`__screenshots__/<platform>/`, so a run elsewhere would create `linux/` or `darwin/`.

- Never commit those directories.
- `verify-manifest.mjs` fails if `__screenshots__/` holds anything other than `win32/`.

### Size budget

The committed baselines stay within 25 MB in total, counting `__screenshots__/win32/`, smoke and
sweep together. The limit is `budgetBytes` in `manifest.json`, and `verify-manifest.mjs` enforces
it. Today they take about 2.3 MB (2,321,302 bytes: the 76 sweep PNGs, 2,088,873 bytes, plus the 7 smoke
baselines).

## CI

The Windows leg of the `node` job in `.github/workflows/ci.yml` runs these steps after the
build:

1. `run-smoke.mjs --all`
2. `verify-manifest.mjs`
3. The gallery freshness check: `generate-gallery.mjs`, then `git diff --exit-code` and
   `git status --porcelain` on `e2e/visual/gallery`.

On failure it uploads `e2e/visual/.results/`, which holds the expected, actual and diff images.
The sweep's envelope is 20 minutes on a runner, inside the job's 40-minute timeout. If it outgrows
that, split it into its own job instead of raising the timeout again.

## Findings and dispositions (issue #65)

The sweep's first run found the following. All were fixed in the same PR.

| Finding | Disposition | Shot |
| --- | --- | --- |
| Training Mode: the record button covered the correction form's Cancel button | Fixed here. The training column reserves the record button's band (`pb-24`). | `training-active--*` |
| Training Mode: the visualizer line ran across the training and vocabulary panels | Fixed here. The strip is hidden while Training Mode is on. | `training-*` |
| Starting a recording lifted the record button 20 px into the visualizer strip | Fixed here. The elapsed time sits beside the button, out of flow. | `recording*--*` |
| axe `html-has-lang` | Fixed here: `<html lang="en">`. | every state |
| axe `region`: content outside landmarks | Fixed here: header, footer, a named Recording region, and the loading screen as a labelled region. | every state |
| Native widgets (select, scrollbars) stayed light-styled in the dark theme | Fixed here: `color-scheme` follows `data-theme`. | `settings-*--dark--*` |

## Native discard acceptance

The two discard specs under `src/main/__tests__/` launch the compiled Electron app. Run them individually on Windows with a bounded supervisor that owns the entire Electron and Python child process tree. The ordinary Vitest suite runs without the two real-window specs.

Build the checkout under test and provision the pinned Sherpa model and Python requirements. Set `OMSAT_TEST_APP_DIR` to that checkout’s absolute `radiology-electron` path and `OMSAT_TEST_MIC_WAV` to a synthetic 16 kHz mono WAV. Put the verified worker Python on PATH and set its absolute executable as `OMSAT_TEST_PYTHON`. The pending-finalization case temporarily pauses only that owned worker and independently resumes it within a fixed deadline. Use a fresh, owned temporary directory for TEMP and TMP. From the repository root, run each command separately in the supervisor.

```text
npm --prefix radiology-electron test -- src/main/__tests__/closeout-native-discard.test.ts
npm --prefix radiology-electron test -- src/main/__tests__/closeout-discard-teardown.test.ts
```

Verify the process cleanup receipt, then remove the owned temporary directory. Electron uses separate user data, roaming and local directories within that directory. The test cases exercise native menu and window behavior. The regular visual suite uses its Chromium stub.
