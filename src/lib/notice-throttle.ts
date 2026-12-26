/**
 * Remembers when an advisory notice was last printed, so a run of commands says
 * it once instead of on every line. Agents that merge stderr into stdout had to
 * filter these lines out of every `--json` result.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const file = () => join(homedir(), ".tarout", "notices.json");

/**
 * True when `key` was not shown within `windowMs`, and records it as shown now.
 * If the record cannot be read or written, the notice is shown.
 */
export function claimNotice(key: string, windowMs: number): boolean {
	const now = Date.now();
	let seen: Record<string, number> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file(), "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			seen = parsed as Record<string, number>;
		}
	} catch {
		// No record yet, or an unreadable one: show the notice.
	}
	const last = seen[key];
	if (typeof last === "number" && last <= now && now - last < windowMs) {
		return false;
	}
	try {
		const DAY = 24 * 60 * 60 * 1000;
		const recent = Object.entries(seen).filter(
			([, at]) => typeof at === "number" && now - at < DAY,
		);
		mkdirSync(join(homedir(), ".tarout"), { recursive: true });
		writeFileSync(
			file(),
			JSON.stringify({ ...Object.fromEntries(recent), [key]: now }),
			{ mode: 0o600 },
		);
	} catch {
		// Best effort.
	}
	return true;
}
