/**
 * Offline invariant at the network layer (audit D-01). Chromium follows the
 * Windows "automatically detect settings" proxy mode unless told otherwise,
 * so the app must force a direct connection before the app is ready: no WPAD
 * discovery, no PAC fetch. The runtime proof is scripts/check-startup-netlog.py
 * (a Windows CI step); this pin catches a removed or late switch on every OS.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const MAIN_DIR = join(fileURLToPath(new URL("../..", import.meta.url)), "main");
const INDEX = readFileSync(join(MAIN_DIR, "index.ts"), "utf8");
// Every main-process source file, not just index.ts; tests excluded.
const MAIN_SOURCES = readdirSync(MAIN_DIR, { recursive: true, encoding: "utf8" })
	.filter((f) => f.endsWith(".ts") && !f.includes("__tests__") && !/\.test\.ts$/.test(f))
	.map((f) => ({ file: f, text: readFileSync(join(MAIN_DIR, f), "utf8") }));

describe("startup network switches", () => {
	it("forces a direct connection at module load, before the app is ready", () => {
		const line = /^app\.commandLine\.appendSwitch\("no-proxy-server"\);$/m.exec(INDEX);
		expect(line, 'index.ts must call app.commandLine.appendSwitch("no-proxy-server") at top level').not.toBeNull();
		const firstReady = INDEX.search(/app\.whenReady\(|app\.on\("ready"/);
		expect(firstReady).toBeGreaterThan(-1);
		expect(line!.index, "the switch must be appended before whenReady").toBeLessThan(firstReady);
	});

	it("sets no proxy, PAC script or proxy auto-detection anywhere in main", () => {
		expect(MAIN_SOURCES.map((s) => s.file)).toContain("index.ts");
		for (const { file, text } of MAIN_SOURCES) {
			expect(text, file).not.toMatch(/appendSwitch\(\s*["'`](proxy-server|proxy-pac-url|proxy-auto-detect|proxy-bypass-list)["'`]/);
			expect(text, file).not.toMatch(/\.setProxy\s*\(|\[\s*["'`]setProxy["'`]\s*\]/);
		}
	});
});
