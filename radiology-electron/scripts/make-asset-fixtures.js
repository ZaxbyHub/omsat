#!/usr/bin/env node
/**
 * Fixture driver for the asset gate (issue #22, CI asset-gate job).
 *
 * Proves the fetch-assets verification mechanism end-to-end WITHOUT network
 * and WITHOUT the real multi-GB model:
 *   1. POSITIVE  - fixture bytes verify against their own computed SHA256 and
 *                  install to the gate's normal target.
 *   2. TAMPER    - one flipped byte in the provisioned copy must be refused
 *                  ("SHA256 verification failed").
 *   3. UNKNOWN   - a non-golden entry in the --from directory must be refused.
 *
 * The driver cleans up everything it created — including the gate's own
 * install target under data/models/ — so a run leaves no tree changes
 * (the frozen acceptance check C5 diffs `git status --porcelain --ignored`
 * before vs after and fails on any new entry under radiology-electron/).
 *
 * Run from radiology-electron/: node scripts/make-asset-fixtures.js
 */
'use strict';

const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { run } = require('./fetch-assets.js');

const GOLDEN_REL = 'data/models/medasr-openvino/openvino_model.bin';
const GOLDEN_BASENAME = path.basename(GOLDEN_REL);
const APP_ROOT = path.join(__dirname, '..');
const INSTALL_TARGET = path.join(APP_ROOT, GOLDEN_REL);

function sha256File(filePath) {
	return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function pruneEmptyDirs(dir) {
	// Remove now-empty directories between INSTALL_TARGET's parent and data/.
	const dataRoot = path.join(APP_ROOT, 'data');
	let cursor = path.dirname(INSTALL_TARGET);
	while (cursor.startsWith(dataRoot) && cursor !== dataRoot) {
		try {
			fs.rmdirSync(cursor);
		} catch {
			break; // not empty (pre-existing content) — leave it alone
		}
		cursor = path.dirname(cursor);
	}
}

function main() {
	if (fs.existsSync(INSTALL_TARGET)) {
		console.error(
			`[make-asset-fixtures] refusing to run: ${INSTALL_TARGET} already exists.\n` +
				'The positive-install leg writes fixture bytes to that path, which would clobber a provisioned real model.\n' +
				'Move it aside (or run in a clean checkout) and re-run.'
		);
		process.exit(2);
	}
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-fixtures-'));
	const provision = path.join(tmp, 'provision');
	fs.mkdirSync(provision, { recursive: true });
	let installed = false;
	try {
		// 1) POSITIVE: content matching the expected hash verifies and installs.
		const fixtureBytes = randomBytes(64 * 1024);
		const fixturePath = path.join(provision, GOLDEN_BASENAME);
		fs.writeFileSync(fixturePath, fixtureBytes);
		const assets = [{ path: GOLDEN_REL, sha256: sha256File(fixturePath) }];
		run(['--from', provision], assets);
		if (!fs.existsSync(INSTALL_TARGET)) {
			throw new Error('positive path did not install the asset');
		}
		installed = true;

		// 2) TAMPER: flip one byte; the gate must refuse the install.
		const tampered = Buffer.from(fixtureBytes);
		tampered[0] ^= 0xff;
		fs.writeFileSync(fixturePath, tampered);
		let tamperRefused = false;
		try {
			run(['--from', provision], assets);
		} catch (err) {
			if (String(err.message).includes('SHA256 verification failed')) {
				tamperRefused = true;
			} else {
				throw err;
			}
		}
		if (!tamperRefused) {
			throw new Error('tampered bytes were NOT refused by the asset gate');
		}

		// 3) UNKNOWN ENTRY: junk beside the golden basename must be refused.
		const junkDir = path.join(tmp, 'junk');
		fs.mkdirSync(junkDir, { recursive: true });
		fs.writeFileSync(path.join(junkDir, GOLDEN_BASENAME), fixtureBytes);
		fs.writeFileSync(path.join(junkDir, 'not-a-golden-asset.bin'), Buffer.from('junk'));
		let unknownRefused = false;
		try {
			run(['--from', junkDir], assets);
		} catch (err) {
			if (String(err.message).includes('unknown entry')) {
				unknownRefused = true;
			} else {
				throw err;
			}
		}
		if (!unknownRefused) {
			throw new Error('unknown entry was NOT refused by the asset gate');
		}

		console.log('[make-asset-fixtures] OK: positive install, tamper refusal, unknown-entry refusal');
	} finally {
		if (installed && fs.existsSync(INSTALL_TARGET)) {
			fs.rmSync(INSTALL_TARGET, { force: true });
			pruneEmptyDirs(path.dirname(INSTALL_TARGET));
		}
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

module.exports = { GOLDEN_REL, main };

if (require.main === module) {
	main();
	console.log('[make-asset-fixtures] asset-gate fixture+tamper proof complete');
}
