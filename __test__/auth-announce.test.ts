import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The throttle keeps its record in the real home folder.
vi.mock("../src/lib/notice-throttle.js", () => ({ claimNotice: () => true }));

import { announceAuthUrl } from "../src/commands/auth";
import { emitAgentSetupHint } from "../src/lib/agent-setup";
import { setGlobalOptions } from "../src/lib/output";

/**
 * `tarout login`/`register` no longer refuse in agent/--json mode — they always
 * open the browser and wait on the local callback. `announceAuthUrl` is the
 * visibility hook: it emits a structured `auth_url` event under `--json` (so the
 * agent can show the link), prints nothing extra when a browser is reachable,
 * and points at the API-token fallback only on a genuinely headless host. It
 * must NEVER emit the old AUTH_BOOTSTRAP_REQUIRED refusal.
 */

const savedDisplay = process.env.DISPLAY;
const savedWayland = process.env.WAYLAND_DISPLAY;

function setDisplay(present: boolean) {
	if (present) {
		process.env.DISPLAY = ":0";
		delete process.env.WAYLAND_DISPLAY;
	} else {
		delete process.env.DISPLAY;
		delete process.env.WAYLAND_DISPLAY;
	}
}

let logs: string[] = [];
let spy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	logs = [];
	spy = vi.spyOn(console, "log").mockImplementation((m?: unknown) => {
		if (typeof m === "string") logs.push(m);
	});
	setGlobalOptions({ json: false, nonInteractive: false });
	setDisplay(true);
});

afterEach(() => {
	spy.mockRestore();
	setGlobalOptions({ json: false, nonInteractive: false });
	if (savedDisplay === undefined) delete process.env.DISPLAY;
	else process.env.DISPLAY = savedDisplay;
	if (savedWayland === undefined) delete process.env.WAYLAND_DISPLAY;
	else process.env.WAYLAND_DISPLAY = savedWayland;
});

describe("announceAuthUrl", () => {
	it("emits a structured auth_url event under --json and never refuses", () => {
		setGlobalOptions({ json: true, nonInteractive: true });
		announceAuthUrl("https://tarout.sa/cli-authorize?x=1", 4567, true);

		const events = logs
			.map((l) => {
				try {
					return JSON.parse(l);
				} catch {
					return null;
				}
			})
			.filter(Boolean) as Array<Record<string, unknown>>;
		const evt = events.find((e) => e.event === "auth_url");
		expect(evt).toBeTruthy();
		expect(evt?.authUrl).toBe("https://tarout.sa/cli-authorize?x=1");
		expect(evt?.browserLaunched).toBe(true);
		expect(evt?.callbackPort).toBe(4567);
		expect(logs.some((l) => l.includes("AUTH_BOOTSTRAP_REQUIRED"))).toBe(false);
	});

	it("prints nothing extra when a browser is reachable (URL already shown by openInBrowser)", () => {
		setDisplay(true);
		announceAuthUrl("https://tarout.sa/x", 4567, true);
		expect(logs).toEqual([]);
	});

	it("points at the API-token fallback only on a headless host", () => {
		setDisplay(false);
		announceAuthUrl("https://tarout.sa/x", 4567, false);
		if (process.platform === "darwin" || process.platform === "win32") {
			expect(logs).toEqual([]);
		} else {
			expect(logs.join("\n")).toMatch(/tarout login --token/);
		}
	});
});

/**
 * The agent-setup advisory runs before a command's real work. Under --json it
 * MUST go to stderr, not stdout, so `JSON.parse(stdout)` still sees exactly one
 * envelope. It keeps the same structured `agent_setup_required` shape so agents
 * watching stderr aren't blinded.
 */
describe("emitAgentSetupHint (--json advisory routing)", () => {
	const dirs: string[] = [];
	let errSpy: ReturnType<typeof vi.spyOn>;
	let errLines: string[];

	beforeEach(() => {
		errLines = [];
		errSpy = vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
			if (typeof m === "string") errLines.push(m);
		});
	});

	afterEach(() => {
		errSpy.mockRestore();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	function freshCwd(): string {
		const d = mkdtempSync(join(tmpdir(), "tarout-agent-setup-"));
		dirs.push(d);
		return d;
	}

	it("emits the advisory on stderr (not stdout) in json mode", () => {
		setGlobalOptions({ json: true, nonInteractive: true });
		emitAgentSetupHint(freshCwd());

		// stdout stays clean — no agent_setup_required line leaked into `logs`.
		expect(logs.some((l) => l.includes("agent_setup_required"))).toBe(false);

		const events = errLines
			.map((l) => {
				try {
					return JSON.parse(l);
				} catch {
					return null;
				}
			})
			.filter(Boolean) as Array<Record<string, unknown>>;
		const evt = events.find((e) => e.event === "agent_setup_required");
		expect(evt).toBeTruthy();
		expect(evt?.type).toBe("event");
		expect(typeof evt?.hint).toBe("string");
	});
});
