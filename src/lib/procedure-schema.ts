/**
 * Input schemas of platform procedures, read from the hosted `/api/mcp`
 * tools/list. Shared by the MCP `describe_procedure` tool and by
 * `tarout call <procedure> --describe`, so nobody has to send a guessed input
 * to a live mutation just to read its validation error.
 */
import { getApiUrl, getToken } from "./config.js";

const TIMEOUT_MS = 30_000;

export interface ProcedureDescription {
	name: string;
	description?: string;
	inputSchema?: unknown;
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() =>
				reject(
					Object.assign(
						new Error(`${label} timed out after ${TIMEOUT_MS}ms.`),
						{ data: { code: "TIMEOUT" } },
					),
				),
			TIMEOUT_MS,
		);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Fetched on first use and reused for the process lifetime: the hosted tool
// surface only changes when the platform redeploys.
let cached: Promise<Map<string, ProcedureDescription>> | undefined;

function loadDescriptions(): Promise<Map<string, ProcedureDescription>> {
	cached ??= (async () => {
		const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
		const { StreamableHTTPClientTransport } = await import(
			"@modelcontextprotocol/sdk/client/streamableHttp.js"
		);
		const token = getToken() ?? "";
		const client = new Client(
			{ name: "tarout-mcp-describe", version: "0" },
			{ capabilities: {} },
		);
		const transport = new StreamableHTTPClientTransport(
			new URL(`${getApiUrl()}/api/mcp`),
			{ requestInit: { headers: token ? { "x-api-key": token } : {} } },
		);
		await withTimeout(client.connect(transport), "MCP connect");
		const list = await withTimeout(client.listTools(), "MCP tools/list");
		await client.close();
		return new Map(
			list.tools.map((tool) => [tool.name, tool as ProcedureDescription]),
		);
	})().catch((err) => {
		// Reset on failure so a transient network error doesn't poison the cache.
		cached = undefined;
		throw err;
	});
	return cached;
}

/** The advertised description of a dot-path procedure, or undefined. */
export async function describeProcedure(
	procedure: string,
): Promise<ProcedureDescription | undefined> {
	return (await loadDescriptions()).get(procedure.replace(/\./g, "__"));
}
