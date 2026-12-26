/**
 * Platform ids are 21-character nanoids, and about 1 in 64 starts with "-".
 * Commander reads those as an unknown option, so `tarout deploy:logs -S7h...`
 * failed. They are marked before parsing and unmarked before the action runs.
 */
import type { Command } from "commander";

const DASH_ID = /^-[A-Za-z0-9_][A-Za-z0-9_-]{19}$/;
const MARK = "\u0001";

/** Mark ids that start with a dash. Arguments after `--` are left alone. */
export function markDashIds(argv: string[]): string[] {
	const separator = argv.indexOf("--");
	return argv.map((arg, i) =>
		(separator === -1 || i < separator) && DASH_ID.test(arg)
			? MARK + arg
			: arg,
	);
}

function unmark<T>(value: T): T {
	if (typeof value === "string" && value.startsWith(MARK)) {
		return value.slice(MARK.length) as T;
	}
	return (Array.isArray(value) ? value.map(unmark) : value) as T;
}

/** Restore the marked ids in everything the command's action will read. */
export function unmarkDashIds(command: Command): void {
	const parsed = command as Command & { processedArgs: unknown[] };
	parsed.args = parsed.args.map(unmark);
	parsed.processedArgs = parsed.processedArgs.map(unmark);
	for (const [key, value] of Object.entries(command.opts())) {
		const plain = unmark(value);
		if (plain !== value) {
			command.setOptionValueWithSource(
				key,
				plain,
				command.getOptionValueSource(key),
			);
		}
	}
}
