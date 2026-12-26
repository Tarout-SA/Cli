/**
 * MCP tool runtime — shared auth guard, error → JSON envelope mapping, and
 * result helpers used by every tool handler.
 *
 * Handlers NEVER call process.exit(), handleError(), or any CLI output helper
 * that writes to stdout (outputJsonLine / promptOrEmit / emitNeedsUpgrade).
 * They return one of the two shapes below via okResult()/errorResult().
 */
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getApiClient } from "../lib/api.js";
import { getCurrentProfile, isLoggedIn } from "../lib/config.js";
import {
	getCredentialResolutionDir,
	resetProjectAuthCache,
} from "../lib/project-auth.js";
import { withInvocationContext } from "../lib/invocation-context.js";
import {
	approvalIdFromMessage,
	approvalWaitCommand,
	AuthError,
	BuildFailedError,
	CliError,
	DeploymentFailedError,
	DeploymentTimeoutError,
	NotFoundError,
	rejectionReasonFromMessage,
	rejectionReasonHint,
} from "../lib/errors.js";
import { resolveEntitlementRemedy } from "../lib/entitlement-remedy.js";
import { ExitCode } from "../utils/exit-codes.js";
import { sanitizeToolResult } from "./sanitize-result.js";

export interface Envelope {
	error: string;
	code: string;
	remediation?: string;
	details?: unknown;
}

export interface ToolText {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
	structuredContent?: Record<string, unknown>;
	[key: string]: unknown;
}

// biome-ignore lint/suspicious/noExplicitAny: tRPC proxy client is untyped in the CLI package.
export type TrpcClient = any;

/**
 * Thrown by the exit guard when a tool handler (transitively) reaches a
 * `process.exit()` call — e.g. promptOrEmit → exit(NEEDS_INPUT). Catchable, so a
 * single un-annotated prompt site can no longer kill the whole stdio server.
 */
export class ProcessExitAttemptedError extends Error {
	constructor(public readonly exitCode: number) {
		super(
			`A tool handler attempted process.exit(${exitCode}); the MCP server suppressed it.`,
		);
		this.name = "ProcessExitAttemptedError";
	}
}

// Reference count of tool handlers currently executing. process.exit is only
// intercepted while this is > 0, so a genuine server-shutdown exit (startup
// failure, transport close) still terminates the process. Race-safe for
// concurrent handlers because the guard is a single patch gated on the count.
let activeHandlerDepth = 0;
let originalProcessExit: ((code?: number) => never) | undefined;

/**
 * Patch process.exit ONCE so that, while any tool handler is running, an exit
 * attempt throws {@link ProcessExitAttemptedError} instead of terminating the
 * process. Outside a handler (count 0) exits pass through untouched.
 */
export function installExitGuard(): void {
	if (originalProcessExit) return;
	originalProcessExit = process.exit.bind(process);
	process.exit = ((code?: number): never => {
		if (activeHandlerDepth > 0) {
			throw new ProcessExitAttemptedError(typeof code === "number" ? code : 0);
		}
		return (originalProcessExit as (code?: number) => never)(code);
	}) as typeof process.exit;
}

/**
 * Wraps a single tool handler so that (1) the exit guard is armed for its
 * duration, (2) a suppressed exit is converted into a clean error envelope, and
 * (3) the result is sanitized (unless the tool is credential-allowlisted).
 */
function wrapToolHandler(
	name: string,
	// biome-ignore lint/suspicious/noExplicitAny: SDK handler args are broad/untyped.
	handler: (...args: any[]) => Promise<unknown>,
	// biome-ignore lint/suspicious/noExplicitAny: SDK handler args are broad/untyped.
): (...args: any[]) => Promise<unknown> {
	// biome-ignore lint/suspicious/noExplicitAny: SDK handler args are broad/untyped.
	return async (...args: any[]) => {
		activeHandlerDepth += 1;
		try {
			const result = await handler(...args);
			return sanitizeToolResult(result, name);
		} catch (err) {
			if (err instanceof ProcessExitAttemptedError) {
				return sanitizeToolResult(errorResult(toEnvelope(err)), name);
			}
			throw err;
		} finally {
			activeHandlerDepth -= 1;
		}
	};
}

/**
 * A lookup that finds nothing is often a lookup in the wrong account: the
 * server resolves its credential from the folder it was started in. Name the
 * account, so the caller checks that before trying other spellings.
 */
function notFoundRemediation(): string | undefined {
	const profile = getCurrentProfile();
	if (!profile?.userEmail) return undefined;
	const where = [
		profile.organizationName && `organization "${profile.organizationName}"`,
		profile.projectName && `project "${profile.projectName}"`,
	]
		.filter(Boolean)
		.join(", ");
	return `This MCP server is signed in as ${profile.userEmail}${where ? ` (${where})` : ""}. If the resource belongs to another account, a different name or id will not find it: pass projectDir, the folder that holds that project's .tarout/auth.json.`;
}

/** These already take a `path` that names the project folder. */
const TAKES_PROJECT_PATH = new Set([
	"context_status",
	"context_switch",
	"link_app",
	"unlink_app",
	"deploy",
]);

const projectDirSchema = z
	.string()
	.optional()
	.describe(
		"Project folder whose Tarout login to use (absolute path). Default: the folder this server was started in. Pass it when the project lives elsewhere.",
	);

/**
 * Give a tool an optional `projectDir`. Credentials belong to a folder, and the
 * server resolves them from wherever it was started, so without this a session
 * opened one level above a project could only reach the wrong account.
 */
function withProjectDir(
	name: string,
	// biome-ignore lint/suspicious/noExplicitAny: SDK tool config is broad/untyped.
	config: any,
	// biome-ignore lint/suspicious/noExplicitAny: SDK handler args are broad/untyped.
	handler: (...args: any[]) => Promise<unknown>,
	// biome-ignore lint/suspicious/noExplicitAny: SDK handler args are broad/untyped.
): { config: any; handler: (...args: any[]) => Promise<unknown> } {
	if (TAKES_PROJECT_PATH.has(name)) return { config, handler };
	const hadInput = config?.inputSchema !== undefined;
	return {
		config: {
			...config,
			inputSchema: { ...config?.inputSchema, projectDir: projectDirSchema },
		},
		handler: async (input = {}, ...rest) => {
			const { projectDir, ...args } = input;
			// The SDK passes arguments only to tools that declared an input.
			const call = () => (hadInput ? handler(args, ...rest) : handler(...rest));
			if (!projectDir) return call();
			if (!isAbsolute(projectDir) || !existsSync(projectDir)) {
				return errorResult({
					error: `projectDir must be the absolute path of an existing folder: ${projectDir}`,
					code: "INVALID_ARGUMENTS",
				});
			}
			return withInvocationContext(projectDir, call);
		},
	};
}

/**
 * Monkey-patches `server.registerTool` so every tool handler is wrapped by
 * {@link wrapToolHandler}. Must run before any registerTools() call so all
 * handlers are covered. The exit guard itself is installed separately via
 * {@link installExitGuard} (a global side effect scoped to the stdio server).
 */
export function guardServerHandlers(server: McpServer): void {
	const original = server.registerTool.bind(server);
	// biome-ignore lint/suspicious/noExplicitAny: SDK registerTool is overloaded; we wrap the trailing handler.
	(
		server as unknown as { registerTool: (...a: any[]) => unknown }
	).registerTool =
		// biome-ignore lint/suspicious/noExplicitAny: SDK registerTool is overloaded; we wrap the trailing handler.
		(...regArgs: any[]) => {
			const name = typeof regArgs[0] === "string" ? regArgs[0] : "unknown";
			const last = regArgs.length - 1;
			if (typeof regArgs[last] === "function") {
				const tool = withProjectDir(name, regArgs[1], regArgs[last]);
				regArgs[1] = tool.config;
				regArgs[last] = wrapToolHandler(name, tool.handler);
			}
			// biome-ignore lint/suspicious/noExplicitAny: forwarding the original overloaded call.
			return (original as (...a: any[]) => unknown)(...regArgs);
		};
}

export function okResult(data: unknown): ToolText {
	const text =
		typeof data === "string"
			? JSON.stringify(data)
			: JSON.stringify(data, null, 2);
	const result: ToolText = {
		content: [{ type: "text", text }],
	};
	if (data !== null && data !== undefined) {
		result.structuredContent =
			typeof data === "object" && !Array.isArray(data)
				? (data as Record<string, unknown>)
				: { value: data };
	}
	return result;
}

export function errorResult(env: Envelope): ToolText {
	return {
		content: [{ type: "text", text: JSON.stringify(env, null, 2) }],
		isError: true,
	};
}

const AUTH_REMEDIATION =
	"Run `tarout login` from the project directory on the machine running this MCP server (on a machine without a browser, `tarout login --device` and approve the code in any browser, or `tarout login --token <api-key>`). That writes ./.tarout/auth.json; start the MCP server from that same directory so it resolves the credential.";

export function toEnvelope(err: unknown, procedurePath?: string): Envelope {
	if (err instanceof ProcessExitAttemptedError) {
		if (err.exitCode === ExitCode.NEEDS_INPUT) {
			return {
				error:
					"This tool needs additional interactive input that isn't available over MCP. Supply the missing value as an explicit tool argument and retry.",
				code: "NEEDS_INPUT",
				details: { attemptedExitCode: err.exitCode },
			};
		}
		return {
			error: err.message,
			code: "GENERAL_ERROR",
			details: { attemptedExitCode: err.exitCode },
		};
	}
	if (err instanceof AuthError) {
		return {
			error: err.message,
			code: "AUTH_ERROR",
			remediation: AUTH_REMEDIATION,
		};
	}
	if (err instanceof DeploymentFailedError) {
		return {
			error: err.message,
			code: "DEPLOYMENT_FAILED",
			details: {
				deploymentId: err.deploymentId,
				errorAnalysis: err.errorAnalysis,
			},
		};
	}
	if (err instanceof BuildFailedError) {
		return {
			error: err.message,
			code: "BUILD_FAILED",
			details: { deploymentId: err.deploymentId },
		};
	}
	if (err instanceof DeploymentTimeoutError) {
		return {
			error: err.message,
			code: "DEPLOYMENT_TIMEOUT",
			details: { deploymentId: err.deploymentId },
		};
	}
	if (err instanceof NotFoundError) {
		return {
			error: err.message,
			code: "NOT_FOUND",
			remediation: notFoundRemediation(),
		};
	}
	if (err instanceof CliError && err.code === ExitCode.NOT_FOUND) {
		// A NOT_FOUND raised as a plain CliError (a procedure an older platform
		// does not have yet, for example) keeps the readable code too.
		return { error: err.message, code: "NOT_FOUND", details: err.details };
	}
	if (err instanceof CliError && err.code === ExitCode.INVALID_ARGUMENTS) {
		// Same readable code the tools' own argument checks return, so an agent
		// can key off INVALID_ARGUMENTS whichever layer refused the call (an
		// ambiguous app name or id prefix, for example).
		return { error: err.message, code: "INVALID_ARGUMENTS", details: err.details };
	}
	if (err instanceof CliError) {
		// CliError.code is a numeric ExitCode; the envelope carries string codes so
		// downstream consumers can key off the same identifier the tRPC/agent side
		// already uses. See errors.ts::getErrorCode for the parallel mapping.
		return { error: err.message, code: String(err.code), details: err.details };
	}
	// tRPC client errors carry a `.data.code` from the server (FORBIDDEN, ...).
	if (
		err &&
		typeof err === "object" &&
		"data" in err &&
		err.data &&
		typeof (err as { data: { code?: unknown } }).data.code === "string"
	) {
		const e = err as { message?: string; data: { code: string } };
		const message = e.message ?? "tRPC error";
		const reason = rejectionReasonOf(err, message);
		const details: Record<string, unknown> = {};
		if (procedurePath) details.procedure = procedurePath;
		if (reason) details.reason = reason;
		const env: Envelope = {
			error: message,
			code: e.data.code,
			details: Object.keys(details).length > 0 ? details : undefined,
		};
		if (env.code === "FORBIDDEN") applyForbiddenGuidance(env, err, reason);
		return env;
	}
	const message = err instanceof Error ? err.message : String(err);
	return { error: message, code: "GENERAL_ERROR" };
}

/**
 * Why the server refused the call. `data.reason` is the structured answer (the
 * platform's errorFormatter lifts it from the TRPCError cause; `null` means the
 * server did not know). Older servers, and paths that build the message by
 * hand, only carry the message prefix, so that is the fallback.
 */
function rejectionReasonOf(err: unknown, message: string): string | undefined {
	const e = err as {
		data?: { reason?: unknown } | null;
		shape?: { data?: { reason?: unknown } | null } | null;
	};
	const reason = e.data?.reason ?? e.shape?.data?.reason;
	if (typeof reason === "string" && reason) return reason;
	return rejectionReasonFromMessage(message);
}

/**
 * Agent guardrail and membership refusals. None of these is fixed by paying,
 * retrying, or switching credentials, so each names the human step instead.
 */
const FORBIDDEN_REASON_REMEDIATION: Record<string, string> = {
	insufficient_tier:
		"This API key's access tier does not allow this action. Retrying will not help. Ask the user to raise the key's tier in the Tarout dashboard under Agent > Keys, or to do this action themselves.",
	area_not_allowed:
		"This API key is limited to certain areas or projects, and this action is outside them. Retrying will not help. Ask the user to widen the key's allowed areas in the Tarout dashboard under Agent > Keys.",
	member_read_only:
		"The signed-in user is a read-only (view-only) member of this organization, so nothing can be created, changed or deleted. Retrying or switching credentials will not help. Ask an organization owner or admin to make this change, or to give the user a role that can.",
	needs_interactive_session:
		"This action is deliberately unavailable to API keys and requires a signed-in human session in the Tarout dashboard. Re-authenticating or using a different key will not help; ask the user to do it in the dashboard.",
	policy_denied:
		"An agent policy rule set by the organization forbids this action for this key; the message names the rule. Do not retry or look for another credential. Ask the user whether the rule should change (Agent > Policies in the Tarout dashboard).",
};

const GUARDRAIL_REMEDIATION =
	"An agent guardrail on this API key refused the action; the error message says why. Do not retry with different parameters. Tell the user, who can resolve it in the Tarout dashboard under Agent (for example by clearing waiting approvals).";

const GENERIC_FORBIDDEN_REMEDIATION =
	"The platform refused this action; this is a permission refusal, not a plan limit. Follow any instruction in the error message. Otherwise do not retry with different parameters or switch credentials: tell the user what was refused so they can grant access or do it themselves.";

/**
 * Sets the remediation for a FORBIDDEN envelope from what the server said.
 * Entitlement refusals are left bare: {@link withAuth} fills them in with the
 * catalog-backed `billing_upgrade` remedy, which needs a network call.
 */
function applyForbiddenGuidance(
	env: Envelope,
	err: unknown,
	reason: string | undefined,
): void {
	if (reason === "needs_approval") {
		const details = (env.details ?? {}) as Record<string, unknown>;
		const approvalId = approvalIdFromMessage(env.error);
		const idJson = JSON.stringify(approvalId ?? "<approvalId>");
		env.code = "NEEDS_APPROVAL";
		if (approvalId) details.approvalId = approvalId;
		env.details = details;
		env.remediation =
			"This action has not failed: it is parked for a human to approve or deny in the Tarout dashboard under Agent > Approvals. Tell the user, then poll the `approvals_get` tool with " +
			`{ "id": ${idJson} } every few seconds (in a terminal, \`${approvalWaitCommand(approvalId)}\` does the same wait). ` +
			'"pending" or "approved" means keep polling; "executed" means it was approved and performed; "failed" means it was approved but errored when it ran; "denied" or "expired" means it will not run. Do NOT retry the action with different parameters, and do not try to approve it yourself.';
		return;
	}
	if (reason) {
		env.remediation =
			FORBIDDEN_REASON_REMEDIATION[reason] ??
			capitalize(rejectionReasonHint(reason)) ??
			GENERIC_FORBIDDEN_REMEDIATION;
		return;
	}
	if (/\bAGENT_GUARDRAIL:/.test(env.error)) {
		env.remediation = GUARDRAIL_REMEDIATION;
		return;
	}
	if (isEntitlementRefusal(err)) return;
	env.remediation = GENERIC_FORBIDDEN_REMEDIATION;
}

function capitalize(text: string | undefined): string | undefined {
	return text ? text.charAt(0).toUpperCase() + text.slice(1) : undefined;
}

/**
 * Run a tool body against an authenticated client.
 *
 * `cwd` matters more than it looks. Credentials are project-scoped
 * (`.tarout/auth.json`, resolved by walking up from a directory), but an MCP
 * server is launched by the editor and may be running from the editor's own
 * working directory or `$HOME` — while the tool call names the project it should
 * act on. Tools that take a `path` argument pass it here so the credential is
 * resolved from the project being operated on, not from wherever the server
 * happened to start. The override is restored afterwards so one tool call can
 * never leak its directory into the next.
 */
export async function withAuth(
	fn: (client: TrpcClient) => Promise<unknown>,
	procedurePath?: string,
	options: { cwd?: string } = {},
): Promise<ToolText> {
	return withInvocationContext(
		options.cwd ?? getCredentialResolutionDir(),
		async () => {
			resetProjectAuthCache();
			if (!isLoggedIn()) {
				return errorResult({
					error: "Not authenticated.",
					code: "AUTH_ERROR",
					remediation: AUTH_REMEDIATION,
				});
			}
			try {
				const client = getApiClient();
				const result = await fn(client);
				return okResult(result);
			} catch (err) {
				const env = toEnvelope(err, procedurePath);
				if (env.code === "FORBIDDEN" && isEntitlementRefusal(err)) {
					await enrichForbiddenEnvelope(env, err);
				}
				return errorResult(env);
			}
		},
	);
}

/**
 * Parses the failed entitlement key from a server-side `assertEntitlement`
 * message of the form `Plan limit reached for <key>: <used>/<limit>.` (mirrors
 * commands/deploy.ts::extractEntitlementKeyFromError without importing that
 * heavy module into the runtime hot path).
 */
function entitlementKeyFromError(err: unknown): string | undefined {
	const msg = err instanceof Error ? err.message : "";
	return msg.match(/Plan limit reached for ([\w.]+)/i)?.[1];
}

/**
 * True only for a plan/entitlement refusal, the one FORBIDDEN that paying
 * fixes. A server-named reason (approval, key tier, area, read-only member)
 * or an agent guardrail prefix rules it out. The message signals mirror
 * commands/deploy.ts::isEntitlementError, kept local for the same reason as
 * entitlementKeyFromError above.
 */
function isEntitlementRefusal(err: unknown): boolean {
	const message =
		err && typeof err === "object" && "message" in err
			? String((err as { message?: unknown }).message ?? "")
			: "";
	if (rejectionReasonOf(err, message)) return false;
	if (/\bAGENT_GUARDRAIL:/.test(message)) return false;
	const msg = message.toLowerCase();
	return (
		msg.includes("plan limit reached") ||
		msg.includes("entitlement") ||
		msg.includes("upgrade to add more") ||
		msg.includes("active subscription") ||
		msg.includes("free_not_allowed_on_paid_plan")
	);
}

/**
 * Best-effort: turn a bare FORBIDDEN entitlement rejection into an actionable
 * remedy (the exact `billing_upgrade`/addon command), the way tools/deploy.ts
 * does. Only called for {@link isEntitlementRefusal}; a guardrail refusal told
 * to "upgrade" sends an agent to pay for something no plan unlocks. Wrapped so
 * a catalog-fetch or resolver failure never masks the original error: on any
 * failure the envelope is left as the plain FORBIDDEN it was.
 */
async function enrichForbiddenEnvelope(
	env: Envelope,
	err: unknown,
): Promise<void> {
	try {
		const client = getApiClient();
		// biome-ignore lint/suspicious/noExplicitAny: catalog shape narrows in resolveEntitlementRemedy.
		const catalog: any = await client.subscription.getCatalog
			.query()
			.catch(() => ({ plans: [], addons: [] }));
		const failedKey = entitlementKeyFromError(err);
		const remedy = resolveEntitlementRemedy(failedKey, catalog, {});
		env.remediation =
			"Upgrade or add an addon: call `billing_upgrade` with the remedy in `details`.";
		const prior =
			env.details && typeof env.details === "object" ? env.details : {};
		env.details = { ...prior, remedy, entitlementKey: failedKey };
	} catch {
		// best-effort enrichment; keep the original FORBIDDEN envelope intact.
	}
}
