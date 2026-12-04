/**
 * IPC surface truth static contract (issue #14).
 *
 * These are STATIC-SOURCE tests: they read the real production sources as
 * text (preload, d.ts, index.ts / ipc-registry.ts) and cross-check the
 * layers that drifted apart — the registry, the preload bridge, the type
 * declarations, and the emitted-event allowlist. They import NOTHING from
 * the modules under contract, so they load and run against the pre-fix
 * tree and fail for the reasons the issue names. Every assertion quotes
 * the pattern the fix must satisfy; formatting (indentation, quotes,
 * line breaks) is deliberately not pinned.
 *
 * Frozen contract surfaces gated by repro/check (issue #14 AC1/AC4).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const APP_ROOT = fileURLToPath(new URL('../../..', import.meta.url)); // radiology-electron/
const MAIN_DIR = join(APP_ROOT, 'src', 'main');
const SRC_DIR = join(APP_ROOT, 'src');

function readSource(rel: string): string {
	return readFileSync(join(APP_ROOT, rel), 'utf8');
}

function readOptional(rel: string): string | null {
	const full = join(APP_ROOT, rel);
	return existsSync(full) ? readFileSync(full, 'utf8') : null;
}

/** List files recursively under `dir`, skipping tests and node_modules. */
function listSourceFiles(dir: string, extensions: string[]): string[] {
	const out: string[] = [];
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return out;
	}
	for (const entry of entries) {
		if (entry === '__tests__' || entry === 'node_modules' || entry === '.test.ts') continue;
		const full = join(dir, entry);
		let st;
		try {
			st = statSync(full);
		} catch {
			continue;
		}
		if (st.isDirectory()) {
			out.push(...listSourceFiles(full, extensions));
		} else if (extensions.some((e) => entry.endsWith(e)) && !/\.test\.[a-z]+$/.test(entry) && !/\.adversarial\.[a-z]+$/.test(entry)) {
			out.push(full);
		}
	}
	return out;
}

/**
 * Blank out string/comment characters (preserving offsets) so structural
 * scans (object keys, brace depth) cannot be fooled by ':' or '{' inside
 * literals — e.g. the 'omsat:startRecording' channel strings.
 */
function stripStringsAndComments(source: string): string {
	const chars = source.split('');
	let i = 0;
	let quote: string | null = null;
	let blockComment = false;
	let lineComment = false;
	while (i < chars.length) {
		const ch = chars[i];
		const next = chars[i + 1] ?? '';
		if (lineComment) {
			if (ch === '\n') lineComment = false;
			else chars[i] = ' ';
			i++;
			continue;
		}
		if (blockComment) {
			if (ch === '*' && next === '/') {
				chars[i] = ' ';
				chars[i + 1] = ' ';
				blockComment = false;
				i += 2;
				continue;
			}
			if (ch !== '\n') chars[i] = ' ';
			i++;
			continue;
		}
		if (quote !== null) {
			if (ch === '\\') {
				chars[i] = ' ';
				if (i + 1 < chars.length) chars[i + 1] = ' ';
				i += 2;
				continue;
			}
			if (ch === quote) quote = null;
			if (ch !== '\n') chars[i] = ' ';
			i++;
			continue;
		}
		if (ch === '/' && next === '/') {
			lineComment = true;
			chars[i] = ' ';
			chars[i + 1] = ' ';
			i += 2;
			continue;
		}
		if (ch === '/' && next === '*') {
			blockComment = true;
			chars[i] = ' ';
			chars[i + 1] = ' ';
			i += 2;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			quote = ch;
			chars[i] = ' ';
			i++;
			continue;
		}
		i++;
	}
	return chars.join('');
}

interface ObjectKey {
	name: string;
	keyStart: number;
	valueStart: number;
}

/**
 * Parse the top-level keys of the object literal that follows `anchor`
 * (in an already-stripped source). Returns each key plus the span its
 * value occupies, so callers can assert on one method's implementation.
 */
function parseTopLevelObjectKeys(
	stripped: string,
	anchor: RegExp,
): { keys: ObjectKey[]; closeIndex: number; start: number } | null {
	const m = anchor.exec(stripped);
	if (!m) return null;
	const openIndex = stripped.indexOf('{', m.index + m[0].length - 1);
	if (openIndex === -1) return null;
	const keys: ObjectKey[] = [];
	let depth = 0;
	let expectKey = false;
	let i = openIndex;
	while (i < stripped.length) {
		const ch = stripped[i];
		if (ch === '{') {
			depth++;
			expectKey = depth === 1;
			i++;
			continue;
		}
		if (ch === '}') {
			depth--;
			if (depth === 0) return { keys, closeIndex: i, start: openIndex };
			i++;
			continue;
		}
		if (ch === ',' && depth === 1) {
			expectKey = true;
			i++;
			continue;
		}
		if (expectKey) {
			// Keys may be preceded by whitespace/newlines (formatting not pinned).
			const km =
				/^\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*:/.exec(stripped.slice(i, i + 120)) ??
				/^\s*'([^']+)'\s*:/.exec(stripped.slice(i, i + 120)) ??
				/^\s*"([^"]+)"\s*:/.exec(stripped.slice(i, i + 120));
			if (km) {
				keys.push({ name: km[1], keyStart: i, valueStart: i + km[0].length });
				expectKey = false;
				i += km[0].length;
				continue;
			}
			if (/\s/.test(ch)) {
				i++;
				continue; // still expecting a key; skip formatting whitespace
			}
			expectKey = false;
		}
		i++;
	}
	return null;
}

/** Slice one key's value text out of a stripped object scan result. */
function valueOfKey(
	stripped: string,
	parsed: { keys: ObjectKey[]; closeIndex: number },
	key: string,
): string | null {
	const idx = parsed.keys.findIndex((k) => k.name === key);
	if (idx === -1) return null;
	const from = parsed.keys[idx].valueStart;
	const to = idx + 1 < parsed.keys.length ? parsed.keys[idx + 1].keyStart : parsed.closeIndex;
	return stripped.slice(from, to);
}

/** Locate the preload `api` object in a stripped preload source. */
function findPreloadApiObject(
	strippedPreload: string,
): { keys: ObjectKey[]; closeIndex: number } | null {
	const direct = /(?:export\s+)?const\s+api\s*=\s*\{/.exec(strippedPreload);
	if (direct) return parseTopLevelObjectKeys(strippedPreload, /(?:export\s+)?const\s+api\s*=\s*\{/);
	// Fall back to whatever variable contextBridge.exposeInMainWorld receives.
	const bridge = /exposeInMainWorld\([^,)]*,\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)/.exec(strippedPreload);
	if (bridge) {
		const re = new RegExp(`(?:export\\s+)?const\\s+${bridge[1]}\\s*=\\s*\\{`);
		const again = re.exec(strippedPreload);
		if (again) return parseTopLevelObjectKeys(strippedPreload, re);
	}
	return null;
}

/**
 * Parse the ValidIpcNamespaces declaration. The fix may keep it in
 * src/main/index.ts or extract it to src/main/ipc-registry.ts — search the
 * extracted module first, then index.ts, and use whichever DECLARES it.
 */
function readValidIpcNamespaces(): { label: string; namespaces: string[] } {
	const candidates: Array<{ label: string; source: string | null }> = [
		{ label: 'src/main/ipc-registry.ts', source: readOptional('src/main/ipc-registry.ts') },
		{ label: 'src/main/index.ts', source: readOptional('src/main/index.ts') },
	];
	for (const candidate of candidates) {
		if (candidate.source === null) continue;
		const decl =
			/ValidIpcNamespaces[^=]*=\s*(?:new\s+Set(?:\s*<[^>]*>)?\s*\(\s*)?\[/.exec(candidate.source);
		if (!decl) continue;
		const open = candidate.source.indexOf('[', decl.index + decl[0].length - 1);
		const close = candidate.source.indexOf(']', open);
		if (open === -1 || close === -1) continue;
		const namespaces = [...candidate.source.slice(open, close).matchAll(/['"]([^'"]+)['"]/g)]
			.map((mm) => mm[1])
			.filter((n) => n.includes(':'));
		if (namespaces.length > 0) return { label: candidate.label, namespaces };
	}
	throw new Error(
		'Could not parse a ValidIpcNamespaces string-literal declaration from src/main/ipc-registry.ts or src/main/index.ts',
	);
}

/** Channels main actually emits (webContents.send("<channel>", ...) literals). */
function collectEmittedChannels(): Set<string> {
	const emitted = new Set<string>();
	for (const file of listSourceFiles(MAIN_DIR, ['.ts'])) {
		const source = readFileSync(file, 'utf8');
		for (const m of source.matchAll(/webContents\s*\.\s*send\s*\(\s*['"]([^'"]+)['"]/g)) {
			emitted.add(m[1]);
		}
	}
	return emitted;
}

/** String-literal-only arrays in the raw preload that contain event-shaped channels. */
function extractPreloadChannelAllowlists(rawPreload: string): string[][] {
	const allowlists: string[][] = [];
	for (const m of rawPreload.matchAll(/\[((?:\s*['"][^'"]*['"]\s*,?)*)\s*\]/g)) {
		const elements = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((e) => e[1]);
		const looksLikeChannelList = elements.some((e) => /^[a-z]+(-[a-z]+)+$/.test(e));
		if (looksLikeChannelList) allowlists.push(elements);
	}
	return allowlists;
}

describe('IPC registry static contract (issue #14)', () => {
	it('test_every_namespace_has_preload_and_renderer_or_is_removed', () => {
		const failures: string[] = [];
		const rawPreload = readSource('src/preload/index.ts');
		const strippedPreload = stripStringsAndComments(rawPreload);
		const dts = readSource('src/preload/electronAPI.d.ts');

		// --- ValidIpcNamespaces (index.ts today; ipc-registry.ts after extraction)
		const { label: nsLabel, namespaces } = readValidIpcNamespaces();
		expect(namespaces.length).toBeGreaterThanOrEqual(9); // sanity: the registry parsed

		// --- preload api object keys
		const apiObject = findPreloadApiObject(strippedPreload);
		if (apiObject === null) {
			failures.push('could not locate the preload api object (const api = { ... }) in src/preload/index.ts');
		}
		const preloadKeys = new Set(apiObject?.keys.map((k) => k.name) ?? []);

		// (a) every namespace maps to a preload method (omsat:X <-> X key,
		//     or an explicit channel->method map literal when non-trivial).
		for (const ns of namespaces) {
			const method = ns.slice(ns.indexOf(':') + 1);
			if (!preloadKeys.has(method)) {
				const mapLiteral = new RegExp(
					`${ns.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\n]{0,120}${method}`,
				).test(rawPreload);
				if (!mapLiteral) {
					failures.push(
						`namespace '${ns}' (declared in ${nsLabel}) has no preload method '${method}' in src/preload/index.ts`,
					);
				}
			}
		}

		// (b) the dead getBackendStatus / clearTranscript channels (issue #74) and
		//     the contextBridge-broken off() are gone from every layer.
		for (const removed of ['getBackendStatus', 'clearTranscript']) {
			if (preloadKeys.has(removed)) {
				failures.push(`'${removed}' is still exposed in the preload api object (removed in issue #74)`);
			}
			if (new RegExp(String.raw`\b${removed}\b`).test(dts)) {
				failures.push(`'${removed}' is still declared in src/preload/electronAPI.d.ts (removed in issue #74)`);
			}
			if (namespaces.includes(`omsat:${removed}`)) {
				failures.push(`'omsat:${removed}' is still in ValidIpcNamespaces (removed in issue #74)`);
			}
		}
		if (preloadKeys.has('off') || /off\s*\(/.test(dts)) {
			failures.push("preload/d.ts still expose off(): a renderer callback never matches across contextBridge (issue #74)");
		}

		// (c) the getAudioDevices stub is gone from BOTH layers.
		if (/getAudioDevices/.test(rawPreload)) {
			failures.push("'getAudioDevices' stub still present in src/preload/index.ts (renderer uses navigator.mediaDevices)");
		}
		if (/getAudioDevices/.test(dts)) {
			failures.push("'getAudioDevices' still declared in src/preload/electronAPI.d.ts");
		}

		// (d) stopRecording's declared return matches the handler's { success } shape
		//     (no bare Promise<string>) in preload AND d.ts.
		const preloadStop = apiObject ? valueOfKey(strippedPreload, apiObject, 'stopRecording') : null;
		if (preloadStop === null) {
			failures.push("preload has no 'stopRecording' method to check");
		} else {
			if (/Promise\s*<\s*string\s*>/.test(preloadStop)) {
				failures.push("preload stopRecording still declares Promise<string> (handler returns { success: boolean })");
			}
			if (!/success/.test(preloadStop)) {
				failures.push("preload stopRecording return type does not mention 'success' (expected Promise<{ success: boolean }>-compatible)");
			}
		}
		const dtsStop = /stopRecording\s*\(\s*\)\s*:\s*[^\n]+/.exec(dts);
		if (dtsStop === null) {
			failures.push("electronAPI.d.ts has no stopRecording(): Promise<...> declaration");
		} else {
			if (/Promise\s*<\s*string\s*>/.test(dtsStop[0])) {
				failures.push("electronAPI.d.ts stopRecording still declares Promise<string>");
			}
			if (!/success/.test(dtsStop[0])) {
				failures.push("electronAPI.d.ts stopRecording return type does not mention 'success'");
			}
		}

		// (e) the preload on/off channel allowlist contains only channels main
		//     actually emits; the three never-emitted channels must be gone.
		const emitted = collectEmittedChannels();
		const allowlists = extractPreloadChannelAllowlists(rawPreload);
		if (allowlists.length === 0) {
			failures.push('could not find any channel allowlist array in src/preload/index.ts (the on/off guards)');
		}
		for (const dead of ['audio-level', 'transcription-chunk', 'recording-state']) {
			if (allowlists.some((list) => list.includes(dead))) {
				failures.push(`dead channel '${dead}' is still in the preload on/off allowlist (main never emits it)`);
			}
		}
		for (const list of allowlists) {
			for (const channel of list) {
				if (!emitted.has(channel)) {
					failures.push(
						`preload allowlists channel '${channel}' but no src/main webContents.send("<channel>", ...) emits it`,
					);
				}
			}
		}

		// (f) on() returns a working unsubscribe (the implementation returns a function).
		const onValue = apiObject ? valueOfKey(strippedPreload, apiObject, 'on') : null;
		if (onValue === null) {
			failures.push("preload has no 'on' method to check");
		} else if (!(/return\b/.test(onValue) && /return[\s\S]{0,120}=>/.test(onValue)) && !/return\s+function/.test(onValue)) {
			failures.push("preload on() does not return an unsubscribe function (implementation must 'return () => { ... }')");
		}

		// Renderer-consumer-or-documented guard (AC1): every namespace's method
		// is either consumed by the renderer or explicitly documented in API.md.
		const rendererFiles = listSourceFiles(join(SRC_DIR, 'renderer', 'src'), ['.ts', '.tsx']);
		const rendererSources = rendererFiles.map((f) => readFileSync(f, 'utf8'));
		const apiMd = readSource('API.md');
		for (const ns of namespaces) {
			const method = ns.slice(ns.indexOf(':') + 1);
			const used = rendererSources.some((s) => new RegExp(`electronAPI\\s*\\.\\s*${method}\\b`).test(s));
			const documented = new RegExp(`\\b${method}\\b`).test(apiMd);
			if (!used && !documented) {
				failures.push(
					`namespace '${ns}' method '${method}' has neither a renderer consumer nor an API.md mention (dead entry — remove it)`,
				);
			}
		}

		const unique = [...new Set(failures)];
		expect(unique, `IPC registry truth failures:\n${unique.join('\n')}`).toEqual([]);
	});

	it('test_security_and_alignment_static_surface', () => {
		const failures: string[] = [];
		const indexRaw = readSource('src/main/index.ts');

		// (a) the scaffold appId is gone.
		if (indexRaw.includes('com.electron')) {
			failures.push('index.ts still contains "com.electron" (must be the real appId com.omsat.clinical)');
		}
		// (b) the real appId is set at runtime.
		if (!/setAppUserModelId\(\s*['"]com\.omsat\.clinical['"]\s*\)/.test(indexRaw)) {
			failures.push('setAppUserModelId is not called with "com.omsat.clinical"');
		}
		// (c) navigation is guarded.
		if (!/['"]will-navigate['"][\s\S]{0,600}?preventDefault\s*\(\s*\)/.test(indexRaw)) {
			failures.push('no will-navigate handler calling event.preventDefault() found');
		}
		// (d) model branding is truthful.
		if (/whisper/i.test(indexRaw)) {
			failures.push('index.ts still mentions "Whisper" (models are MedASR)');
		}
		// (e) openExternal stays available but only behind a scheme guard.
		const openHandler = /setWindowOpenHandler\s*\(/.exec(indexRaw);
		if (openHandler === null) {
			failures.push('setWindowOpenHandler not found in index.ts');
		} else {
			const body = indexRaw.slice(openHandler.index, openHandler.index + 500);
			if (!/openExternal/.test(body)) {
				failures.push('setWindowOpenHandler no longer calls shell.openExternal (AC4 keeps external http(s) links working, restricted)');
			} else if (!/(['"]https?['"])|(https?:)|isSafeExternalUrl/i.test(body)) {
				failures.push(
					'shell.openExternal in setWindowOpenHandler is not behind an http(s) scheme guard (quoted http/https literal, /https?:/ test, or isSafeExternalUrl helper)',
				);
			}
		}
		// (f) the transcription boundary requires a REAL Uint8Array (issue #36:
		// the wide ArrayBuffer.isView gate admitted BigInt64Array/DataView,
		// which threw in Buffer.from and leaked an in-flight slot). The
		// narrowed validator lives in worker-state; index.ts must call it at
		// the IPC layer and must NOT re-introduce the wide gate.
		if (!/validateAudioInput/.test(indexRaw)) {
			failures.push('transcribeAudio input validation not found in index.ts (expected the workerState.validateAudioInput call)');
		} else if (/ArrayBuffer\.isView|Array\.isArray/.test(indexRaw)) {
			failures.push('wide ArrayBuffer.isView/Array.isArray input gate re-introduced in index.ts (leaks in-flight slots on BigInt64Array/DataView)');
		}
		// (g) the per-handler preamble is one registrar helper: no direct
		//     per-handler ipcMain.handle registrations remain.
		const directHandles = [...indexRaw.matchAll(/ipcMain\s*\.\s*handle\s*\(/g)].length;
		if (directHandles > 1) {
			failures.push(
				`index.ts still has ${directHandles} ipcMain.handle( sites; the security preamble must be factored into one registrar helper (at most a single ipcMain.handle wiring inside the helper)`,
			);
		}
		const channelFirstArgCalls = [...indexRaw.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\(\s*['"]omsat:[A-Za-z]+['"]/g)];
		const registrarCalls = channelFirstArgCalls.filter((m) => {
			const name = m[1].toLowerCase();
			if (name === 'handle' || name === 'on' || name === 'validateipcnamespace' || name.startsWith('validate')) {
				return false;
			}
			return name.includes('regist') || (name.includes('ipc') && name.includes('handl')) || name.includes('registrar');
		});
		if (registrarCalls.length < 9) {
			failures.push(
				`expected >= 9 registrar-helper registrations receiving "omsat:*" channel literals, found ${registrarCalls.length} (the per-handler preamble must be one helper used by all 9 channels)`,
			);
		}
		// (h) handleGetBackendInfo reports the real models.
		const backendInfoFn = /function\s+handleGetBackendInfo\b[\s\S]*?\n\}/.exec(indexRaw);
		if (backendInfoFn === null) {
			failures.push('handleGetBackendInfo function not found in index.ts');
		} else {
			const literals = [...backendInfoFn[0].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
			const openvinoModel = literals.find((l) => l.includes('MedASR') && l.includes('OpenVINO'));
			if (openvinoModel === undefined) {
				failures.push('handleGetBackendInfo openvino branch has no model string containing both "MedASR" and "OpenVINO"');
			}
			const sherpaModel = literals.find((l) => l.includes('MedASR'));
			if (sherpaModel === undefined) {
				failures.push('handleGetBackendInfo sherpa branch has no model string containing "MedASR"');
			}
		}

		const unique = [...new Set(failures)];
		expect(unique, `security/alignment failures:\n${unique.join('\n')}`).toEqual([]);
	});
});
