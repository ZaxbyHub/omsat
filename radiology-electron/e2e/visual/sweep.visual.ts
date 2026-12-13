/**
 * Whole-app visual sweep (issue #65): every state of e2e/visual/manifest.json, in both themes,
 * as full-page shots at its viewports and element shots at the default viewport, against
 * committed win32 baselines at ZERO tolerance; plus, per state, an axe pass (@sweep-axe) and
 * rendered-DOM geometry assertions (@sweep-geometry). Recording states pass the recording gate
 * first (@sweep-recording). The keyboard / dialog / toast smoke is sweep-functional.visual.ts.
 *
 * Tags (run one family with --grep): @sweep-pixels, @sweep-recording, @sweep-axe,
 * @sweep-geometry. Runbook: e2e/visual/README.md. Page setup and state drivers: sweep-lib.ts.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  CAPTURE_WINDOW_LOST,
  DEFAULT_VIEWPORT,
  ELEMENTS,
  EXACT,
  MANIFEST,
  STATES,
  elementShot,
  fullPageShot,
  guardOrigin,
  open,
  settingsDialog,
  settle,
  startRecording,
  toastAlert,
  useViewport,
  type ManifestState,
  type Theme,
} from './sweep-lib';

test.describe.configure({ timeout: 180_000 });
guardOrigin();

/**
 * Named, scoped pixel exceptions: `${state}--${theme}--${viewport|element}` -> options and the
 * reason. Empty: every sweep shot is compared pixel for pixel. Adding one needs a reason and a
 * single shot as its scope (blanket loosening is not allowed; README.md).
 */
const PIXEL_EXCEPTIONS: Record<string, { options: { maxDiffPixels: number }; reason: string }> = {};

/**
 * Named axe exceptions: rule id -> the states it is accepted in and why. Every other violation
 * fails the state's @sweep-axe test.
 */
const AXE_EXCEPTIONS: Array<{ rule: string; states: string[]; reason: string }> = [];

const tags = (state: ManifestState, family: string): string =>
  [family, ...(state.recording ? ['@sweep-recording'] : [])].join(' ');

async function reach(page: Page, state: ManifestState, theme: Theme): Promise<void> {
  const driver = STATES[state.id];
  await open(page, { theme, config: driver.config });
  await driver.drive(page);
}

test('the manifest and the state drivers name the same states @sweep-pixels', () => {
  expect(Object.keys(STATES).sort()).toEqual(MANIFEST.states.map((s) => s.id).sort());
  const elementIds = new Set(MANIFEST.states.flatMap((s) => s.elements));
  expect([...elementIds].filter((e) => !ELEMENTS[e])).toEqual([]);
  expect(MANIFEST.themes).toEqual(['dark', 'light']);
});

for (const state of MANIFEST.states) {
  for (const theme of MANIFEST.themes) {
    test(`${state.id} [${theme}] ${tags(state, '@sweep-pixels')}`, async ({ page }) => {
      await reach(page, state, theme);
      // Collect every pixel mismatch before reporting failure for this state.
      for (const vp of state.viewports) {
        await useViewport(page, vp);
        await settle(page);
        const key = `${state.id}--${theme}--${vp}`;
        await expect.soft(page, key).toHaveScreenshot(fullPageShot(state.id, theme, vp), {
          ...EXACT,
          ...PIXEL_EXCEPTIONS[key]?.options,
        });
      }
      if (state.elements.length > 0) {
        await useViewport(page, 'default');
        await settle(page);
        for (const el of state.elements) {
          const key = `${state.id}--${theme}--${el}`;
          const target = ELEMENTS[el](page);
          await expect(target, `${key}: one element`).toHaveCount(1);
          await expect.soft(target, key).toHaveScreenshot(elementShot(state.id, el, theme), {
            ...EXACT,
            ...PIXEL_EXCEPTIONS[key]?.options,
          });
        }
      }
      await STATES[state.id].cleanup?.(page);
    });

    test(`${state.id} [${theme}] has no axe violations ${tags(state, '@sweep-axe')}`, async ({ page }) => {
      await reach(page, state, theme);
      await settle(page);
      const results = await new AxeBuilder({ page }).analyze();
      const accepted = (rule: string): boolean =>
        AXE_EXCEPTIONS.some((e) => e.rule === rule && e.states.includes(state.id));
      const violations = results.violations
        .filter((v) => !accepted(v.id))
        .map((v) => ({ rule: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => n.target.join(' ')) }));
      expect(violations, `axe violations in ${state.id} [${theme}]`).toEqual([]);
      await STATES[state.id].cleanup?.(page);
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Geometry: alignment proven on the rendered DOM, at every manifest viewport.

type Box = { x: number; y: number; width: number; height: number };

async function box(locator: Locator): Promise<Box> {
  const b = await locator.boundingBox();
  if (!b) throw new Error(`no bounding box for ${locator}`);
  return b;
}

const intersects = (a: Box, b: Box): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const recordButton = (page: Page): Locator => page.locator('button[aria-label$="Recording"]');
const statusBar = ELEMENTS['status-bar'];
/** The visualizer strip: the svg's wrapper chain up to the absolutely positioned strip. */
const visualizerStrip = (page: Page): Locator => page.locator('svg.overflow-visible').locator('xpath=ancestor::div[contains(@class,"absolute")][1]');

for (const vp of Object.keys(MANIFEST.viewports)) {
  const { width, height } = MANIFEST.viewports[vp];

  test(`[${vp}] status bar is anchored to the bottom edge, full width @sweep-geometry`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, { theme: 'dark' });
    await STATES.idle.drive(page);
    const bar = await box(statusBar(page));
    expect(bar.x).toBe(0);
    expect(bar.width).toBe(width);
    expect(bar.y + bar.height).toBe(height);
    expect(bar.height).toBe(32);
  });

  for (const mode of ['idle', 'recording'] as const) {
    test(`[${vp}] record button is centred and sits on the status bar (${mode}) ${mode === 'recording' ? '@sweep-recording ' : ''}@sweep-geometry`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await open(page, { theme: 'dark', config: { draftText: '' } });
      if (mode === 'recording') await startRecording(page);
      else await STATES.idle.drive(page);
      await settle(page);
      const button = await box(recordButton(page));
      const wrapper = await box(recordButton(page).locator('xpath=../..'));
      // The button is in the same place idle and recording (the elapsed label is out of flow).
      expect(button.y + button.height, 'button bottom edge').toBe(height - 32);
      const bar = await box(statusBar(page));
      expect(Math.abs(button.x + button.width / 2 - width / 2), 'horizontal centring').toBeLessThanOrEqual(0.5);
      expect(button.width).toBe(64);
      expect(button.height).toBe(64);
      // bottom-8 = the status bar's height: the control's bottom edge meets the bar's top edge.
      expect(Math.abs(wrapper.y + wrapper.height - bar.y), 'the control sits on the status bar').toBeLessThanOrEqual(0.5);
      // The visualizer strip ends where the idle button begins (App.tsx bottom-24); it never
      // reaches below the button's top edge.
      const strip = await box(visualizerStrip(page));
      expect(strip.y + strip.height).toBeLessThanOrEqual(button.y + 0.5);
      await STATES.processing.cleanup?.(page);
    });
  }

  test(`[${vp}] Training Mode: the record button and visualizer stay clear of the correction form @sweep-geometry`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, { theme: 'dark' });
    await STATES['training-active'].drive(page);
    await settle(page);
    const form = await box(page.locator('form').filter({ has: page.getByPlaceholder('Enter correct spelling...') }));
    const button = await box(recordButton(page).locator('xpath=../..'));
    expect(intersects(form, button), `record button ${JSON.stringify(button)} overlaps the correction form ${JSON.stringify(form)}`).toBe(false);
    for (const name of ['Cancel', 'Apply once', 'Remember']) {
      const control = await box(page.getByRole('button', { name, exact: true }));
      expect(intersects(control, button), `record button overlaps ${name}`).toBe(false);
    }
    await expect(visualizerStrip(page)).toBeHidden();
    // The affordance stays visible (inert, half opacity) as in #64.
    await expect(recordButton(page)).toBeVisible();
    // And it is the topmost thing at its own centre (nothing is drawn over it either). The
    // section is click-inert in Training Mode (pointer-events: none), which makes hit testing
    // skip it, so lift that for this one probe: it checks stacking, not clickability.
    const topmost = await recordButton(page).evaluate((btn) => {
      const section = btn.closest('section');
      const previous = section ? section.style.pointerEvents : '';
      if (section) section.style.pointerEvents = 'auto';
      const r = btn.getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (section) section.style.pointerEvents = previous;
      return el ? { inside: btn.contains(el), hit: `${el.tagName.toLowerCase()}.${el.className}` } : { inside: false, hit: 'none' };
    });
    expect(topmost.inside, `the element at the record button's centre is ${topmost.hit}, not the button`).toBe(true);
    const vocab = await box(page.locator('#training-manual-edit'));
    expect(intersects(vocab, button)).toBe(false);
  });
}

test('Lumen z-contract with a dialog and a toast open together @sweep-recording @sweep-geometry', async ({ page }) => {
  await page.setViewportSize(DEFAULT_VIEWPORT);
  await open(page, { theme: 'dark', config: { draftText: '' } });
  await startRecording(page);
  await page.waitForTimeout(1_500);
  await page.evaluate(() => {
    (window as unknown as { __omsatSmoke: { mode: string } }).__omsatSmoke.mode = 'error';
  });
  await page.keyboard.press('Escape');
  await expect(toastAlert(page)).toContainText(CAPTURE_WINDOW_LOST);
  await page.keyboard.press('Control+Comma');
  await expect(settingsDialog(page)).toBeVisible();
  await settle(page);

  const z = await page.evaluate(() => {
    const zOf = (sel: string): number => {
      let el = document.querySelector(sel) as HTMLElement | null;
      // The effective layer is the nearest positioned ancestor's z-index.
      while (el && getComputedStyle(el).zIndex === 'auto') el = el.parentElement;
      return el ? Number(getComputedStyle(el).zIndex) : NaN;
    };
    return {
      toast: zOf('.ui-toast-viewport'),
      dialog: zOf('[data-testid="ui-dialog-backdrop"]'),
      control: zOf('button[aria-label$="Recording"]'),
    };
  });
  expect(z.toast).toBe(1200);
  expect(z.dialog).toBe(1000);
  expect(z.control).toBe(3);

  const hit = async (target: Locator): Promise<string> => {
    const b = await box(target);
    return page.evaluate(
      ([x, y]) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return 'none';
        if (el.closest('.ui-toast-viewport')) return 'toast';
        if (el.closest('.ui-dialog')) return 'dialog';
        if (el.closest('[data-testid="ui-dialog-backdrop"]')) return 'backdrop';
        return el.tagName.toLowerCase();
      },
      [b.x + b.width / 2, b.y + b.height / 2]
    );
  };
  // The toast is above the dialog, the dialog above its backdrop, the backdrop above the page:
  // the record button (z-control) and the status bar (z-chrome) are covered.
  expect(await hit(toastAlert(page).locator('.ui-toast').first())).toBe('toast');
  expect(await hit(settingsDialog(page).getByRole('heading', { name: 'Settings' }))).toBe('dialog');
  expect(['dialog', 'backdrop']).toContain(await hit(recordButton(page)));
  expect(await hit(statusBar(page).getByText('ONNX Runtime 1.20 (CPU)'))).toBe('backdrop');
});
