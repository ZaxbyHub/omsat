/**
 * Offline invariant at the network layer (audit D-01). Chromium follows the
 * Windows "automatically detect settings" proxy mode unless told otherwise,
 * so the app must force a direct connection before the app is ready: no WPAD
 * discovery, no PAC fetch. The runtime proof is scripts/check-startup-netlog.py
 * (a Windows CI step); this pin catches a removed or late switch on every OS.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const INDEX = readFileSync(
	join(fileURLToPath(new URL("../..", import.meta.url)), "main/index.ts"),
	"utf8",
);

describe("startup network switches", () => {
	it("forces a direct connection at module load, before the app is ready", () => {
		const line = /^app\.commandLine\.appendSwitch\("no-proxy-server"\);$/m.exec(INDEX);
		expect(line, 'index.ts must call app.commandLine.appendSwitch("no-proxy-server") at top level').not.toBeNull();
		const firstReady = INDEX.search(/app\.whenReady\(|app\.on\("ready"/);
		expect(firstReady).toBeGreaterThan(-1);
		expect(line!.index, "the switch must be appended before whenReady").toBeLessThan(firstReady);
	});

	it("sets no proxy, PAC script or proxy auto-detection anywhere in main", () => {
		expect(INDEX).not.toMatch(/appendSwitch\("(proxy-server|proxy-pac-url|proxy-auto-detect|proxy-bypass-list)"/);
		expect(INDEX).not.toMatch(/\.setProxy\(/);
	});
});
