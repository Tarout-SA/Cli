import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Choosing a database's size: `db create --size`, `db resize`, and
 * `--database-size` on deploy/up/init, against the platform's
 * `postgres.create` / `postgres.resize` / `postgres.getEntitlements` shapes.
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
vi.mock("../src/lib/auth-profile.js", () => ({
	requireProfile: async () => ({ organizationId: "org_1" }),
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
import {
	configureOptionalResources,
	ensureDatabasePlan,
	resolveNewDatabaseSize,
} from "../src/commands/deploy";
import { managedDatabaseSizeGb, parseDatabaseSizeGb } from "../src/lib/managed-db";
import { setGlobalOptions } from "../src/lib/output";

const RESET = { json: false, quiet: false, verbose: false, noColor: false, yes: false, nonInteractive: false };
const PRICE: Record<string, number> = { FREE: 0, BASIC: 900, PLUS: 1900, STARTER: 2900, STANDARD: 4900, PRO: 9900 };
const create = vi.fn();
const resize = vi.fn();
const purchase = vi.fn();
let output: string[];
let exitCodes: number[];

/** `rooms`: the largest new database per tier, in GB; 0 means no room. */
function platform(planKey: string, rooms: Record<string, number>) {
	h.client = {
		subscription: {
			getCurrent: { query: async () => ({ planKey }) },
			getCatalog: { query: async () => ({ plans: [], addons: [] }) },
			purchaseAddons: { mutate: purchase },
		},
		postgres: {
			allByOrganization: {
				query: async () => [
					{ postgresId: "pg_1", name: "main", appName: "main", plan: "STARTER" },
				],
			},
			getEntitlements: {
				query: async () => ({
					tiers: Object.keys(PRICE).map((tier) => ({
						tier,
						canCreate: (rooms[tier] ?? 0) > 0,
						limit: rooms[tier] === undefined ? 0 : 1,
						available: Math.floor(rooms[tier] ?? 0),
						maxSizeGb: rooms[tier] ?? 0,
						monthlyHalalas: PRICE[tier],
					})),
				}),
			},
			create: { mutate: create },
			resize: { mutate: resize },
			attachToApplication: { mutate: async () => ({}) },
		},
		mysql: {
			allByOrganization: { query: async () => [{ mysqlId: "my_1", name: "legacy" }] },
		},
	};
}

beforeEach(() => {
	output = [];
	exitCodes = [];
	create.mockReset().mockImplementation(async (input) => ({
		postgresId: "pg_new",
		name: input.name,
		// The real reply carries the plan but no storageLimitGb.
		plan: input.plan,
	}));
	resize.mockReset().mockImplementation(async (input) => ({ sizeGb: input.storageGb }));
	purchase.mockReset().mockResolvedValue({ applied: true });
	const push = (...a: unknown[]) => void output.push(a.map(String).join(" "));
	vi.spyOn(console, "log").mockImplementation(push);
	vi.spyOn(console, "error").mockImplementation(push);
	vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		exitCodes.push(code ?? 0);
		throw new Error(`__EXIT_${code ?? 0}`);
	}) as never);
});

afterEach(() => {
	setGlobalOptions(RESET);
	vi.restoreAllMocks();
});

async function run(argv: string[], opts: Partial<typeof RESET> = { json: true }) {
	setGlobalOptions({ ...RESET, noColor: true, ...opts });
	const program = new Command();
	program.exitOverride();
	registerDbCommands(program);
	try {
		await program.parseAsync(["node", "tarout", "db", ...argv]);
	} catch (err) {
		if (!/__EXIT_/.test(String(err))) throw err;
	}
	return output.join("\n");
}

describe("tarout db create --size", () => {
	it("sends the size, and skips a cheaper tier that is too small", async () => {
		platform("shared", { BASIC: 1, STARTER: 10 });
		await run(["create", "reports", "--size", "4"]);
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ plan: "STARTER", storageGb: 4 }),
		);
	});

	it("sends no size when none is given, as before", async () => {
		platform("shared", { STARTER: 10 });
		await run(["create", "reports"]);
		expect(create.mock.calls[0]?.[0]).not.toHaveProperty("storageGb");
		output = [];
		// The reply does not say how much it took, so no size is claimed.
		expect(await run(["create", "reports"], {})).not.toContain("Size:");
	});

	it("shows the size of the new database", async () => {
		platform("shared", { STARTER: 10 });
		expect(await run(["create", "reports", "--size", "4GB"], {})).toContain("Size: 4 GB");
	});

	it("says how much fits when the space left is too small, and buys nothing", async () => {
		platform("shared", { STARTER: 3 });
		const text = await run(["create", "reports", "--size", "4"], {});
		expect(text).toContain("largest you can create now is 3 GB");
		expect(create).not.toHaveBeenCalled();
		expect(purchase).not.toHaveBeenCalled();
		expect(exitCodes[0]).not.toBe(0);
	});

	it("does not suggest a resize when no owned tier can hold the size", async () => {
		platform("shared", { STARTER: 3 });
		const text = await run(["create", "reports", "--size", "15"], {});
		expect(text).toContain("addon:buy db.pro");
		expect(text).not.toContain("db resize");
	});

	it.each([
		[["--size", "0"], /Invalid --size/],
		[["--size", "2.5"], /Invalid --size/],
		[["--size", "21"], /Invalid --size/],
		[["--size", "6", "--plan", "plus"], /1 to 5 GB/],
	])("refuses %j before creating", async (args, message) => {
		platform("shared", { PLUS: 5, STARTER: 10 });
		expect(await run(["create", "reports", ...args], {})).toMatch(message);
		expect(create).not.toHaveBeenCalled();
	});

	it("explains that the free database has a fixed size", async () => {
		platform("free", { FREE: 0.003 });
		expect(await run(["create", "reports", "--size", "1"], {})).toMatch(/fixed size/);
		expect(create).not.toHaveBeenCalled();
	});
});

describe("buying space for a size", () => {
	it("never buys an add-on too small for the size", async () => {
		platform("shared", { STARTER: 0 });
		setGlobalOptions({ ...RESET });
		expect(await ensureDatabasePlan(h.client, undefined, 15)).toEqual({ ok: true, plan: "PRO" });
		expect(JSON.stringify(purchase.mock.calls[0]?.[0])).toContain("db.pro");
	});

	it("asks first in agent mode", async () => {
		platform("shared", { STARTER: 0 });
		setGlobalOptions({ ...RESET, json: true });
		expect(await ensureDatabasePlan(h.client, undefined, 15)).toMatchObject({
			needsConsent: true,
			addonKey: "db.pro",
		});
		expect(purchase).not.toHaveBeenCalled();
	});
});

describe("tarout db resize", () => {
	it("resizes a database by name", async () => {
		platform("shared", {});
		const text = await run(["resize", "main", "--size", "2"]);
		expect(resize).toHaveBeenCalledWith({ postgresId: "pg_1", storageGb: 2 });
		expect(text).toContain('"sizeGb":2');
	});

	it("passes on the platform's reason when it refuses", async () => {
		platform("shared", {});
		resize.mockRejectedValue(
			Object.assign(new Error("This database already holds 3.2 GB, so it cannot be made 2 GB."), {
				data: { code: "BAD_REQUEST" },
			}),
		);
		expect(await run(["resize", "main", "--size", "2"], {})).toContain("already holds 3.2 GB");
		expect(exitCodes[0]).not.toBe(0);
	});

	it.each([["legacy", /Only PostgreSQL/], ["nope", /not found/i]])("refuses %s", async (name, message) => {
		platform("shared", {});
		expect(await run(["resize", name, "--size", "2"], {})).toMatch(message);
		expect(resize).not.toHaveBeenCalled();
	});
});

describe("--database-size on deploy, up and init", () => {
	const app = { applicationId: "app_1", name: "web" } as any;
	const profile = { organizationId: "org_1" } as any;
	const plain = { database: "none", storage: false } as any;

	it("creates the app's database at that size", async () => {
		platform("shared", { BASIC: 1, STARTER: 10 });
		h.client.postgres.allByOrganization.query = async () => [];
		setGlobalOptions({ ...RESET, json: true });
		await configureOptionalResources(
			h.client,
			profile,
			app,
			{ database: "postgres", databaseSize: "3", skipStorage: true },
			plain,
		);
		expect(create).toHaveBeenCalledWith(
			expect.objectContaining({ plan: "STARTER", storageGb: 3 }),
		);
	});

	it("refuses a size when no new database would be created", () => {
		expect(() => resolveNewDatabaseSize({ databaseSize: "3", reuseDatabase: "main" })).toThrow(/db resize/);
		expect(() => resolveNewDatabaseSize({ databaseSize: "3", skipDatabase: true })).toThrow();
		expect(() => resolveNewDatabaseSize({ databaseSize: "3", database: "none" })).toThrow();
		expect(() => resolveNewDatabaseSize({ databaseSize: "x" })).toThrow(/--database-size/);
		expect(resolveNewDatabaseSize({ skipDatabase: true })).toBeUndefined();
	});
});

it("reads sizes", () => {
	expect(parseDatabaseSizeGb("10 gb")).toBe(10);
	expect(managedDatabaseSizeGb({ plan: "STARTER", storageLimitGb: null })).toBe(10);
	expect(managedDatabaseSizeGb({ plan: "STARTER", storageLimitGb: 4 })).toBe(4);
	expect(managedDatabaseSizeGb({ plan: "STARTER" })).toBeNull();
	expect(managedDatabaseSizeGb({ plan: "FREE" })).toBeNull();
});
