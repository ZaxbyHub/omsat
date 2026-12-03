/**
 * Issue #74 AC5: no IPC channel is registered without a renderer caller.
 *
 * Reads ValidIpcNamespaces (the registry), maps each channel to its preload
 * method by parsing `name: ... invoke('channel'` in src/preload/index.ts, and
 * asserts every such method is referenced as `electronAPI.<name>` in
 * non-test renderer source. A channel with no preload method also fails.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { ValidIpcNamespaces } from '../ipc-registry';

const SRC_DIR = fileURLToPath(new URL('../..', import.meta.url));


function listRendererSources(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name === '__tests__') continue;
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			out.push(...listRendererSources(full));
		} else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.(ts|tsx)$/.test(name)) {
			out.push(full);
		}
	}
	return out;
}

/** channel -> preload method name, from `name: (...) => ipcRenderer.invoke('channel'`. */
function channelToMethod(preload: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const m of preload.matchAll(/\b([A-Za-z_$][\w$]*)\s*:[^\n]*?invoke\(\s*['"]([^'"]+)['"]/g)) {
		map.set(m[2], m[1]);
	}
	// Multi-line form: `name: (...): Promise<T> =>\n    ipcRenderer.invoke('channel'`
	for (const m of preload.matchAll(/\b([A-Za-z_$][\w$]*)\s*:[^\n]*=>\s*\n\s*ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g)) {
		map.set(m[2], m[1]);
	}
	return map;
}

describe('IPC surface has a renderer caller for every channel (issue #74)', () => {
	it('every registered channel has a preload method that non-test renderer source calls', () => {
		const preload = readFileSync(join(SRC_DIR, 'preload', 'index.ts'), 'utf8');
		const methods = channelToMethod(preload);
		const rendererSource = listRendererSources(join(SRC_DIR, 'renderer', 'src'))
			.map((f) => readFileSync(f, 'utf8'))
			.join('\n');

		expect(ValidIpcNamespaces.size).toBeGreaterThan(0);
		const failures: string[] = [];
		for (const channel of ValidIpcNamespaces) {
			const method = methods.get(channel);
			if (!method) {
				failures.push(`${channel}: no preload method invokes this channel`);
				continue;
			}
			if (!new RegExp(String.raw`electronAPI\s*\.\s*${method}\b`).test(rendererSource)) {
				failures.push(`${channel}: preload method '${method}' is never called as electronAPI.${method} in src/renderer/src`);
			}
		}
		expect(failures, failures.join('\n')).toEqual([]);
	});
});
