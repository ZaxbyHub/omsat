const assert = require('node:assert/strict');
const { appendFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium, expect } = require('@playwright/test');

const [, , port, receipt] = process.argv;
assert.match(port, /^\d{1,5}$/);
const ps = join(process.env.WINDIR, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const sentinel = 'OMSAT_JOURNEY_SENTINEL';
const initial = 'Draft \u03bc review: 2.4 cm. Echo then Echo again. ';
const measurement = '2.4 cm';

function log(line) {
  appendFileSync(receipt, String(line).slice(0, 950) + '\n', 'utf8');
}

function clip(command) {
  return execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', command], {
    timeout: 5000, maxBuffer: 16384, encoding: 'utf8', windowsHide: true,
  });
}

function nativeClipboard() {
  const command = '[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string](Get-Clipboard -Raw))))';
  return Buffer.from(clip(command).trim(), 'base64').toString('utf8');
}

function requireClipboard(expected) {
  assert.equal(nativeClipboard(), expected, 'Native clipboard contains the wrong handoff text');
}

function requireClosed(states) {
  assert.ok(states.length >= 2 && states.every(state => state === 'ended'),
    'Expected both acquired microphone tracks to be closed');
}

async function main() {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 10000 });
  try {
    const pages = browser.contexts().flatMap(context => context.pages());
    const page = pages.find(item => item.url().startsWith('file:'));
    assert.ok(page, 'Expected the installed app file renderer');
    page.setDefaultTimeout(8000);
    const start = page.getByRole('button', { name: 'Start Recording', exact: true });
    const stopReview = page.getByRole('button', { name: 'Stop and review', exact: true });
    const editor = page.getByRole('textbox', { name: 'Transcript', exact: true });
    const review = page.getByRole('region', { name: 'Review and clipboard' });
    await expect(start).toBeEnabled({ timeout: 65000 });
    await expect(page.getByRole('status', { name: 'Microphone status' })).toContainText('Ready');
    log('PASS installed renderer and bundled engine ready');

    await page.evaluate(() => {
      const media = navigator.mediaDevices;
      const original = media.getUserMedia.bind(media);
      window.qualificationTracks = [];
      media.getUserMedia = async options => {
        const stream = await original(options);
        for (const track of stream.getAudioTracks()) window.qualificationTracks.push(track);
        return stream;
      };
    });

    await editor.fill(initial);
    await start.click();
    await expect(stopReview).toBeVisible();
    await page.waitForFunction(() => window.qualificationTracks.some(track => track.readyState === 'live'),
      undefined, { timeout: 8000 });
    await delay(1600);
    await page.evaluate(() => {
      const track = window.qualificationTracks.find(item => item.readyState === 'live');
      if (!track) throw new Error('Wrong capture target');
      // Inject the disconnect notification without stopping the track. The app must close it.
      track.dispatchEvent(new Event('ended'));
    });
    const retryMic = page.getByRole('button', { name: 'Retry microphone', exact: true });
    await expect(retryMic).toBeEnabled({ timeout: 25000 });
    await expect(review.getByLabel('Missing audio')).toContainText('Microphone disconnected');
    const firstTrackStates = await page.evaluate(() => window.qualificationTracks.map(track => track.readyState));
    assert.ok(firstTrackStates.length && firstTrackStates.every(state => state === 'ended'),
      'The interrupted microphone track remained open');
    log('PASS file-backed take interrupted, missing audio surfaced, and first input track closed');

    await retryMic.click();
    await expect(stopReview).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy finalized text', exact: true })).toBeVisible();
    await page.waitForFunction(() => window.qualificationTracks.filter(track => track.readyState === 'live').length === 1
      && window.qualificationTracks.length >= 2, undefined, { timeout: 8000 });
    await page.evaluate(() => {
      window.qualificationLeakedTrack = window.qualificationTracks
        .find(track => track.readyState === 'live').clone();
    });

    // Capture enough spoken audio to exercise the real final commit while staying below a full rolling window.
    await delay(6800);
    const noteBefore = await editor.inputValue();
    const editedBefore = noteBefore.replace('Draft', 'Edited').trimEnd();
    assert.notEqual(editedBefore, noteBefore.trimEnd());
    const selectedStart = editedBefore.indexOf(measurement);
    assert.ok(selectedStart >= 0);
    await page.evaluate(({ selectedStart, length }) => {
      window.qualificationEdit = null;
      const status = document.querySelector('[aria-label="Review and clipboard"]');
      const observer = new MutationObserver(() => {
        if (!status?.textContent.includes('Waiting for final transcription')) return;
        observer.disconnect();
        const element = document.querySelector('#transcript-textarea');
        const copy = Array.from(document.querySelectorAll('.omsat-transcript-actions button'))
          .find(button => button.textContent.trim().startsWith('Copy'));
        element.focus();
        element.setSelectionRange(0, 5);
        const typed = document.execCommand('insertText', false, 'Edited');
        element.setSelectionRange(selectedStart, selectedStart + length, 'forward');
        window.qualificationEdit = { typed, copyDisabled: copy?.disabled === true };
      });
      observer.observe(status, { childList: true, characterData: true, subtree: true });
    }, { selectedStart, length: measurement.length });
    await stopReview.click();
    await page.waitForFunction(() => window.qualificationEdit !== null, undefined, { timeout: 12000 });
    assert.deepEqual(await page.evaluate(() => window.qualificationEdit), { typed: true, copyDisabled: true });
    await expect(review.getByText('Waiting for final transcription…', { exact: true })).toBeHidden({ timeout: 40000 });
    await expect(review.getByText('Review incomplete. Some audio is unavailable.', { exact: true })).toBeVisible();
    const committed = await editor.inputValue();
    assert.ok(committed.startsWith(editedBefore), 'The final commit overwrote the live edit');
    const suffix = committed.slice(editedBefore.length);
    assert.match(suffix, /blue triangle|yellow circle/i, 'The retry produced no recognized synthetic phrase');
    const selection = await editor.evaluate(element => [element.selectionStart, element.selectionEnd,
      element.value.slice(element.selectionStart, element.selectionEnd)]);
    assert.deepEqual(selection, [selectedStart, selectedStart + measurement.length, measurement]);
    const finalTracks = await page.evaluate(() => {
      const states = window.qualificationTracks.map(track => track.readyState);
      const leak = window.qualificationLeakedTrack;
      const seeded = [...states, leak.readyState];
      leak.stop();
      return { states, seeded, controlClosed: leak.readyState };
    });
    requireClosed(finalTracks.states);
    assert.throws(() => requireClosed(finalTracks.seeded), /tracks to be closed/);
    assert.equal(finalTracks.controlClosed, 'ended');
    log('PASS leak control rejects an extra live track after the app closes its own tracks');
    log('PASS retry recognized synthetic speech, closed both tracks, blocked Copy during final review, and preserved edit, measurement and selection');

    await page.getByRole('button', { name: 'Open settings' }).click();
    await page.getByText('Enable Training Mode', { exact: true }).click();
    const dialog = page.getByRole('dialog');
    if (await dialog.isVisible()) await page.keyboard.press('Escape');
    const echoes = page.getByRole('button', { name: 'Echo', exact: true });
    await expect(echoes).toHaveCount(2);
    await echoes.nth(1).click();
    await page.getByLabel('Correct "Echo" to:').fill('Écho');
    await page.getByRole('button', { name: 'Apply once' }).click();
    await page.getByRole('button', { name: 'Exit Training Mode' }).click();
    const expected = committed.replace('Echo then Echo', 'Echo then Écho');
    assert.notEqual(expected, committed);
    await expect(editor).toHaveValue(expected);
    log('PASS Apply once changed only the selected repeated occurrence and preserved the measurement');

    clip("Set-Clipboard -Value 'OMSAT_JOURNEY_SENTINEL'");
    requireClipboard(sentinel);
    const copy = page.getByRole('button', { name: 'Copy available text', exact: true });
    const copied = review.getByText('Copied to clipboard.', { exact: true });
    await page.evaluate(() => {
      const original = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async text => { window.qualificationWrongSink = text; };
      window.restoreQualificationClipboard = () => { navigator.clipboard.writeText = original; };
    });
    try {
      await copy.click();
      await expect(copied).toBeVisible();
      assert.equal(await page.evaluate(() => window.qualificationWrongSink), expected);
      assert.throws(() => requireClipboard(expected), /wrong handoff text/);
    } finally {
      await page.evaluate(() => window.restoreQualificationClipboard());
    }
    log('PASS wrong-sink control rejects apparent Copy success with the native clipboard unchanged');

    try {
      await page.evaluate(() => {
        const clipboard = navigator.clipboard;
        const write = clipboard.writeText;
        const command = document.execCommand;
        window.qualificationDeniedWrites = 0;
        clipboard.writeText = async () => {
          window.qualificationDeniedWrites++;
          throw new DOMException('Synthetic clipboard denial', 'NotAllowedError');
        };
        document.execCommand = function (action, ...args) {
          if (action === 'copy') {
            window.qualificationDeniedWrites++;
            return false;
          }
          return command.call(this, action, ...args);
        };
        window.restoreQualificationClipboard = () => {
          clipboard.writeText = write;
          document.execCommand = command;
        };
      });
      await copy.click();
      await expect(review.getByText('Could not copy to clipboard.', { exact: true })).toBeVisible();
      assert.equal(await page.evaluate(() => window.qualificationDeniedWrites), 2);
      requireClipboard(sentinel);
    } finally {
      await page.evaluate(() => window.restoreQualificationClipboard?.());
    }
    await review.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(copied).toBeVisible();
    requireClipboard(expected);
    log('PASS denied Copy preserved the native sink; Retry copied exactly the final Unicode note');

    const clearSession = async () => {
      await page.getByRole('button', { name: 'New Session', exact: true }).click();
      await page.getByRole('button', { name: 'Discard', exact: true }).click();
      await expect(editor).toHaveValue('');
    };
    await clearSession();

    await page.getByRole('button', { name: 'Open settings' }).click();
    await page.getByRole('button', { name: 'Restart engine', exact: true }).click();
    await expect(page.getByText('Engine restart started.', { exact: false })).toBeVisible({ timeout: 20000 });
    if (await dialog.isVisible()) await page.keyboard.press('Escape');
    await expect(start).toBeEnabled({ timeout: 55000 });
    await start.click();
    await expect(stopReview).toBeVisible();
    await delay(6800);
    await stopReview.click();
    await expect(editor).toHaveValue(/blue triangle|yellow circle/i, { timeout: 40000 });
    await expect(review.getByText('Ready to review.', { exact: true })).toBeVisible();
    const restartedTracks = await page.evaluate(() => window.qualificationTracks.map(track => track.readyState));
    requireClosed(restartedTracks);
    assert.ok(restartedTracks.length >= 3, 'The post-restart take did not open a new microphone track');
    log('PASS engine restart restored readiness and recognized a new take in the same installed profile');
    await clearSession();
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  log(error.stack || error);
  process.exitCode = 1;
});
