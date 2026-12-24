import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `tarout db extensions` against the real `postgres.listExtensions` /
 * `postgres.enableExtension` shapes (cloud/src/server/api/routers/postgres.ts).
 */

const h = vi.hoisted(() => ({ client: {} as any }));

vi.mock("../src/lib/api.js", () => ({ getApiClient: () => h.client }));
vi.mock("../src/lib/config.js", () => ({
	isLoggedIn: () => true,
	getCurrentProfile: () => ({ organizationId: "org_1" }),
	getApiUrl: () => "https://api.test",
	getToken: () => "tok_test",
	getAuthScope: () => ({ scope: "none" }),
}));
vi.mock("../src/utils/spinner.js", () => ({
	startSpinner: vi.fn(() => null),
	succeedSpinner: vi.fn(),
	failSpinner: vi.fn(),
	stopSpinner: vi.fn(),
	updateSpinner: vi.fn(),
}));

import { Command } from "commander";
import { registerDbCommands } from "../src/commands/db";
import { setGlobalOptions } from "../src/lib/output";

const RESET = {
	json: false,
	quiet: false,
	verbose: false,
	noColor: false,
	yes: false,
	nonInteractive: false,
};

let stdout: string[];
let stderr: string[];
let exitCodes: number[];
const listExtensions = vi.fn();
const enableExtension = vi.fn();

beforeEach(() => {
	stdout = [];
	stderr = [];
	exitCodes = [];
	listExtensions.mockReset().mockResolvedValue({
		supported: true,
		extensions: [
			{ name: "pg_trgm", installedVersion: "1.6" },
			{ name: "vector", installedVersion: null },
		],
	});
	enableExtension
		.mockReset()
		.mockImplementation(async ({ extension }) => ({ extension, enabled: true }));
	h.client = {
		postgres: {
			allByOrganization: {
				query: async () => [
					{ postgresId: "pg_1", name: "main", applicationStatus: "done" },
				],
			},
			listExtensions: { query: listExtensions },
			enableExtension: { mutate: enableExtension },
		},
		mysql: {
			allByOrganization: {
				query: async () => [
					{ mysqlId: "my_1", name: "legacy", applicationStatus: "done" },
				],
			},
		},
	};
	vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
		stdout.push(a.map(String).join(" "));
	});
	vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
		stderr.push(a.map(String).join(" "));
	});
	vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		exitCodes.push(code ?? 0);
		throw new Error(`__EXIT_${code ?? 0}`);
	}) as never);
});

afterEach(() => {
	setGlobalOptions(RESET);
	vi.restoreAllMocks();
});

async function run(argv: string[], json = false): Promise<void> {
	setGlobalOptions({ ...RESET, noColor: true, json });
	const program = new Command();
	program.exitOverride();
	registerDbCommands(program);
	try {
		await program.parseAsync(["node", "tarout", "db", "extensions", ...argv]);
	} catch (err) {
		if (!/__EXIT_/.test(String(err))) throw err;
	}
}

describe("tarout db extensions", () => {
	it("lists every extension with its state", async () => {
		await run(["list", "main"]);
		const text = stdout.join("\n");
		expect(listExtensions).toHaveBeenCalledWith({ postgresId: "pg_1" });
		expect(text).toMatch(/pg_trgm.*yes.*1\.6/);
		expect(text).toMatch(/vector.*no/);
	});

	it("returns the list as JSON", async () => {
		await run(["list", "main"], true);
		expect(JSON.parse(stdout.join("\n")).data).toEqual({
			id: "pg_1",
			extensions: [
				{ name: "pg_trgm", installedVersion: "1.6" },
				{ name: "vector", installedVersion: null },
			],
		});
	});

	it.each(["vector", "pgvector", "PGVector"])(
		"enables %s as the vector extension",
		async (name) => {
			await run(["enable", "main", name], true);
			expect(enableExtension).toHaveBeenCalledExactlyOnceWith({
				postgresId: "pg_1",
				extension: "vector",
			});
			expect(JSON.parse(stdout.join("\n")).data).toEqual({
				enabled: true,
				alreadyEnabled: false,
				id: "pg_1",
				extension: "vector",
			});
		},
	);

	it("changes nothing when the extension is already enabled", async () => {
		await run(["enable", "main", "pg_trgm"], true);
		expect(enableExtension).not.toHaveBeenCalled();
		expect(JSON.parse(stdout.join("\n")).data.alreadyEnabled).toBe(true);
	});

	it("refuses an extension the database does not offer", async () => {
		await run(["enable", "main", "dblink"]);
		expect(enableExtension).not.toHaveBeenCalled();
		expect(exitCodes[0]).toBeGreaterThan(0);
		expect([...stdout, ...stderr].join("\n")).toContain(
			"tarout db extensions list main",
		);
	});

	it("refuses MySQL and unmanaged databases", async () => {
		await run(["enable", "legacy", "vector"]);
		expect(listExtensions).not.toHaveBeenCalled();
		listExtensions.mockResolvedValue({ supported: false, extensions: [] });
		await run(["enable", "main", "vector"]);
		expect(enableExtension).not.toHaveBeenCalled();
		expect(exitCodes).toHaveLength(2);
	});

	it("reports a platform failure instead of claiming success", async () => {
		enableExtension.mockRejectedValue(new Error("Could not enable"));
		await run(["enable", "main", "vector"], true);
		expect(exitCodes[0]).toBeGreaterThan(0);
		expect([...stdout, ...stderr].join("\n")).not.toContain('"enabled"');
	});
});
