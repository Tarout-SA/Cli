import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { markDashIds, unmarkDashIds } from "../src/lib/dash-ids";

/** Ids are nanoids, so some start with "-" and Commander read them as flags. */
const ID = "-S7h49uMwj72FNUD8bG7f";

function run(argv: string[]) {
	const seen: { id?: string; opts?: Record<string, unknown> } = {};
	const program = new Command()
		.exitOverride()
		.configureOutput({ writeErr: () => {} })
		.option("--json")
		.hook("preAction", (_program, action) => unmarkDashIds(action));
	program
		.command("deploy:logs")
		.argument("<id>")
		.option("--deployment <id>")
		.option("-n, --limit <n>")
		.action((id, opts) => {
			seen.id = id;
			seen.opts = opts;
		});
	program.parse(markDashIds(["node", "tarout", ...argv]));
	return seen;
}

describe("ids that start with a dash", () => {
	it("reach the action as an argument, with options on either side", () => {
		const seen = run(["--json", "deploy:logs", ID, "-n", "5"]);
		expect(seen.id).toBe(ID);
		expect(seen.opts?.limit).toBe("5");
	});

	it("work as an option value", () => {
		expect(run(["deploy:logs", "x", "--deployment", ID]).opts?.deployment).toBe(
			ID,
		);
	});

	it("leave real flags and everything after -- alone", () => {
		const argv = ["-n", "--json", "--reuse-database-plans", "--", ID];
		expect(markDashIds(argv)).toEqual(argv);
		expect(() => run(["deploy:logs", "x", "--nope"])).toThrow(/unknown option/);
	});
});
