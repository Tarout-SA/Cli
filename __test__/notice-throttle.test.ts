import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => ({
	...(await original<typeof import("node:os")>()),
	homedir: () => h.home,
}));

import { claimNotice } from "../src/lib/notice-throttle";

const HOUR = 60 * 60 * 1000;
let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tarout-notice-"));
	h.home = dir;
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

describe("claimNotice", () => {
	it("shows a notice once per window, and each key on its own", () => {
		expect(claimNotice("a", HOUR)).toBe(true);
		expect(claimNotice("a", HOUR)).toBe(false);
		expect(claimNotice("b", HOUR)).toBe(true);
		vi.advanceTimersByTime(HOUR + 1);
		expect(claimNotice("a", HOUR)).toBe(true);
	});

	it("shows the notice when the record is unreadable or cannot be written", () => {
		claimNotice("a", HOUR);
		writeFileSync(join(h.home, ".tarout", "notices.json"), "not json");
		expect(claimNotice("a", HOUR)).toBe(true);
		h.home = "/dev/null/nowhere";
		expect(claimNotice("a", HOUR)).toBe(true);
		expect(claimNotice("a", HOUR)).toBe(true);
	});
});
