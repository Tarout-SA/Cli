/**
 * `tarout up [path]` — single-command, agent-friendly orchestration.
 *
 * Wraps the existing inspect → auth → create → upload/connect → deploy →
 * stream chain into one entry point so an external coding agent can run
 * one command and parse one final JSON envelope.
 *
 * Defaults are agent-first: FREE plan, region me-central2, source=upload,
 * non-interactive. Re-uses the helpers in `deploy.ts` rather than
 * duplicating logic — the canonical create/upload/stream flow lives there.
 */

import { resolve } from "node:path";
import type { Command } from "commander";
import { ensureAgentSetup } from "../lib/agent-setup.js";
import { getApiClient } from "../lib/api.js";
import { getProjectConfig, setProjectConfig } from "../lib/config.js";
import { unsafeDeployDirectory } from "../lib/deploy-safety.js";
import { findRepoAccess } from "../lib/github-source.js";
import {
	applyManifestResources,
	generateSecretValue,
	manifestBuildConfig,
	missingGeneratedSecrets,
	readProjectManifest,
} from "../lib/project-manifest.js";
import {
	findSimilar,
	handleError,
	InvalidArgumentError,
	NotFoundError,
} from "../lib/errors.js";
import {
	box,
	colors,
	isJsonMode,
	isNonInteractiveMode,
	log,
	outputError,
	outputJsonLine,
	shouldSkipConfirmation,
} from "../lib/output.js";
import { ExitCode, exit } from "../utils/exit-codes.js";
import { select } from "../utils/prompts.js";
import {
	type AppSummary,
	configureOptionalResources,
	createAppFromCurrentDirectory,
	type DeployOptions,
	emitNeedsUpgrade,
	ensureAuthenticatedForDeploy,
	findApp,
	hasExplicitResourceRequest,
	inferSuggestedPlan,
	inspectCurrentProject,
	isEntitlementError,
	type AppGitSourceDetail,
	emitDeployWarnings,
	gitDeployWarnings,
	shouldRefuseUploadOverGitSource,
	type ProjectInspection,
	promptEntitlementRemedy,
	resolveNewDatabaseSize,
	streamDeploymentWithLogs,
	tryConnectGitHubSource,
	uploadCurrentDirectorySource,
} from "./deploy.js";

// Re-exported so existing imports (and tests) of these helpers from
// `cli/src/commands/up` continue to resolve after they were lifted into
// `deploy.ts` for sharing with the `tarout deploy` command.
export { inferSuggestedPlan, isEntitlementError };

/**
 * On `tarout up` REUSE (`--app`, or picking an existing app), decide which
 * backing services still need provisioning. `up` is the "make it work" command:
 * a prior run can create the app but be interrupted before provisioning (e.g. a
 * billing gate on the 1-app limit or a DB slot), leaving the app to deploy with
 * no database/storage and boot broken (Postgres falls back to localhost, storage
 * reports unconfigured).
 *
 * We detect what's ALREADY wired in from the injected connection env vars
 * (`DATABASE_URL` for a DB, `STORAGE_BUCKET` for storage — set server-side by
 * `*.attachToApplication`) and provision only DETECTED-or-requested resources
 * the app is MISSING. Attach is idempotent server-side, so re-provisioning a
 * present resource would be harmless — but we skip it to avoid needless work.
 *
 * Known limit of that signal: a user who sets their own `DATABASE_URL` pointing
 * at an external database reads as "already has a DB", so we won't provision a
 * managed one. That is usually what they want, and when it isn't,
 * `.tarout/config.json` is the way to say so — `resources.postgres` is a
 * declaration and overrides everything inferred here (see
 * applyManifestResources, which folds it over `inspection` before this runs).
 *
 * Returns the effective options to hand to `configureOptionalResources({
 * appReused: true })`, or null when nothing needs doing (a genuine redeploy of a
 * fully-provisioned app stays a no-op).
 */
export function computeReuseProvisionOptions(
	existingEnvKeys: Set<string>,
	options: DeployOptions,
	inspection: ProjectInspection,
): DeployOptions | null {
	const hasDb = existingEnvKeys.has("DATABASE_URL");
	const hasStorage = existingEnvKeys.has("STORAGE_BUCKET");

	const needDetectedDb =
		!options.skipDatabase && inspection.database !== "none" && !hasDb;
	const needDetectedStorage =
		!options.skipStorage && inspection.storage === true && !hasStorage;

	// Explicit --database/--storage/--reuse-* still runs the reuse provisioning
	// path (unchanged behavior); otherwise only act when a DETECTED backend is
	// actually missing.
	if (
		!needDetectedDb &&
		!needDetectedStorage &&
		!hasExplicitResourceRequest(options)
	) {
		return null;
	}

	// Promote a detected-but-missing resource to an explicit request so the reuse
	// provisioning path acts on it, without disturbing the user's own flags.
	const effective: DeployOptions = { ...options };
	if (needDetectedDb && !options.database && !options.reuseDatabase) {
		effective.database = inspection.database; // "postgres" | "mysql"
	}
	if (needDetectedStorage && options.storage !== true && !options.reuseStorage) {
		effective.storage = true;
	}
	return effective;
}

const DEFAULT_REGION = "me-central2";

interface UpOptions {
	apiUrl?: string;
	app?: string;
	branch?: string;
	buildCommand?: string;
	database?: string;
	databasePlan?: string;
	databaseSize?: string;
	description?: string;
	frameworkPreset?: string;
	idempotencyKey?: string;
	installCommand?: string;
	name?: string;
	newApp?: boolean;
	outputDirectory?: string;
	plan?: string;
	region?: string;
	repo?: string;
	reuseDatabase?: string;
	reuseStorage?: string;
	rootDirectory?: string;
	skipDatabase?: boolean;
	skipStorage?: boolean;
	source?: string;
	startCommand?: string;
	storage?: boolean;
	storagePlan?: string;
	token?: string;
	agentSetup?: boolean; // commander sets false for --no-agent-setup
}

type Source = "upload" | "github";

export function normalizeSource(value: string | undefined): Source {
	if (!value) return "upload";
	const v = value.trim().toLowerCase();
	if (v === "upload" || v === "github") return v;
	throw new Error(
		`Invalid --source "${value}". Use "upload" (default) or "github".`,
	);
}

export function parseRepo(repo: string): { owner: string; repository: string } {
	const trimmed = repo.trim().replace(/\.git$/, "");
	const httpsMatch = trimmed.match(/github\.com[/:]([^/]+)\/([^/]+?)$/i);
	if (httpsMatch?.[1] && httpsMatch[2]) {
		return { owner: httpsMatch[1], repository: httpsMatch[2] };
	}
	const slashMatch = trimmed.split("/");
	if (slashMatch.length === 2 && slashMatch[0] && slashMatch[1]) {
		return { owner: slashMatch[0], repository: slashMatch[1] };
	}
	throw new Error(
		`--repo must be "owner/name" or a GitHub URL (got "${repo}").`,
	);
}

export function registerUpCommand(program: Command): void {
	program
		.command("up")
		.argument("[path]", "Project directory (defaults to current)")
		.description("Inspect, create, upload, and deploy a project in one command")
		.option(
			"--api-url <url>",
			"Custom API URL (defaults to saved profile or https://tarout.sa)",
		)
		.option("--token <token>", "API token for this run")
		.option("--name <name>", "Application name (defaults to directory name)")
		.option(
			"--plan <plan>",
			"App hosting plan: free, shared, or dedicated (defaults to this project's tier)",
		)
		.option("--source <source>", "Source: upload (default) or github", "upload")
		.option(
			"--app <ref>",
			"Deploy to an existing app by id or name (skips create-or-pick prompt; 'auto' picks the lone match)",
		)
		.option(
			"--new-app",
			"Create a new app instead of being prompted to reuse an existing one",
		)
		.option("--repo <owner/repo>", "GitHub repository (when --source github)")
		.option("--branch <branch>", "GitHub branch (with --source github)", "main")
		.option("-r, --region <region>", "Deployment region", DEFAULT_REGION)
		.option(
			"--database <type>",
			"Provision and attach a database: none, postgres, or mysql (defaults to auto-detected)",
		)
		.option("--database-plan <plan>", "Database plan (e.g. free, starter)")
		.option(
			"--database-size <gb>",
			"Size of a newly created database in whole GB (defaults to all the space still free in its tier)",
		)
		.option("--skip-database", "Deploy without provisioning a database")
		.option("--storage", "Provision and attach file storage")
		.option("--storage-plan <plan>", "Storage plan (e.g. free, starter)")
		.option("--skip-storage", "Deploy without provisioning file storage")
		.option(
			"--reuse-database <ref>",
			"Reuse an existing database in this project: <id>, <name>, or 'auto'",
		)
		.option(
			"--reuse-storage <ref>",
			"Reuse an existing storage bucket in this project: <id>, <name>, or 'auto'",
		)
		.option("--description <text>", "Description for the newly created app")
		.option(
			"--framework-preset <preset>",
			"Framework preset override (e.g. nextjs, vite, astro)",
		)
		.option(
			"--root-directory <path>",
			"Project root directory inside the source",
		)
		.option("--install-command <cmd>", "Custom install command")
		.option("--build-command <cmd>", "Custom build command")
		.option(
			"--output-directory <path>",
			"Build output directory (static assets)",
		)
		.option("--start-command <cmd>", "Custom start command")
		.option(
			"--idempotency-key <key>",
			"Idempotency key for safe retries (Phase 2; logged only in v1)",
		)
		.option(
			"--no-agent-setup",
			"Don't auto-write the agent permission allowlist (CLAUDE.md / .claude/settings.local.json) on first run",
		)
		.action(async (
			cwdArg: string | undefined,
			options: UpOptions,
			command: Command,
		) => {
			try {
				resolveNewDatabaseSize(options);
				// `--source upload` is also the DEFAULT, so the flag's value alone
				// cannot say whether the user asked for an upload or simply did not
				// choose. That difference decides whether we may bind a Git remote,
				// and whether overwriting an app's configured Git source is an
				// instruction or an accident, so read where the value came from.
				const explicitSource =
					command.getOptionValueSource?.("source") === "cli";
				const cwd = cwdArg ? resolve(cwdArg) : process.cwd();
				// `up` archives this whole tree and writes the agent allowlist into
				// it, so refuse home/root/credential dirs BEFORE chdir'ing or touching
				// anything: `tarout up ~` runs unprompted under that allowlist and
				// would upload ~/.ssh, ~/.aws & co to the platform.
				const unsafeCwd = unsafeDeployDirectory(cwd);
				if (unsafeCwd) throw new InvalidArgumentError(unsafeCwd);
				if (cwdArg) process.chdir(cwd);

				// Onboarding step 0: in agent mode, grant the agent permission to run
				// tarout commands (idempotent) before doing anything else.
				ensureAgentSetup(cwd, options.agentSetup === false);

				const source = normalizeSource(options.source);
				const idempotencyKey = options.idempotencyKey?.trim();
				if (idempotencyKey) {
					emitEvent({
						event: "idempotency_key_received",
						idempotencyKey,
						note: "Phase 2 will use this to dedupe. Today it is logged only.",
					});
				}

				emitEvent({ event: "inspect_started", cwd });
				// A declared manifest beats the dependency scan. Read it BEFORE
				// inspecting so a malformed one fails here — with a message naming
				// the field — rather than after we have already created an app.
				const manifest = readProjectManifest(cwd);
				const inspection = applyManifestResources(
					inspectCurrentProject(cwd),
					manifest,
				);
				emitEvent({
					event: "inspect_done",
					database: inspection.database,
					storage: inspection.storage,
					git: inspection.git,
					manifest: manifest ? true : false,
				});
				if (manifest && !isJsonMode()) {
					log(
						colors.dim(
							`Using .tarout/config.json — declared settings override detection.`,
						),
					);
				}

				emitEvent({ event: "auth_check_started" });
				const profile = await ensureAuthenticatedForDeploy({
					apiUrl: options.apiUrl,
					token: options.token,
					region: options.region,
				});
				emitEvent({
					event: "auth_check_done",
					userEmail: profile.userEmail,
					organization: profile.organizationName,
				});

				const client = getApiClient();

				// Resolution order:
				//   1) --app <ref> (explicit; supports id, name, or 'auto')
				//   2) Linked directory (idempotent redeploy — agent edit→up→edit→up loop)
				//   3) Interactive picker ("Create new" vs existing apps in this org)
				//   4) Non-interactive fallthrough → create new
				let app: AppSummary | undefined;
				let reused = false;
				const linked = getProjectConfig();
				let allApps: AppSummary[] | undefined;
				const loadApps = async (): Promise<AppSummary[]> => {
					if (!allApps) {
						allApps =
							(await client.application.allByOrganization.query()) as AppSummary[];
					}
					return allApps;
				};

				const reuse = (picked: AppSummary, via: string) => {
					app = picked;
					reused = true;
					setProjectConfig({
						applicationId: picked.applicationId,
						name: picked.name,
						organizationId: profile.organizationId,
						linkedAt: new Date().toISOString(),
					});
					emitEvent({
						event: "app_reused",
						applicationId: picked.applicationId,
						name: picked.name,
						via,
					});
				};

				if (options.app) {
					// Explicit target — reuse without prompting.
					const apps = await loadApps();
					reuse(resolveAppRef(apps, options.app), "--app");
				} else if (!options.newApp) {
					// No explicit choice: ALWAYS surface the create-vs-reuse decision —
					// never silently redeploy to the linked/existing app, even with
					// `--yes`. `--app <id|name>` / `--new-app` are the no-prompt escapes.
					// Interactive shows a menu; agent mode emits a structured needs_input
					// naming the re-invoke flags so the human decides through the agent.
					const apps = await loadApps();
					const linkedApp = linked
						? (findApp(apps, linked.applicationId) ??
							findApp(apps, linked.name))
						: undefined;

					if (apps.length > 0) {
						const createValue = "__create__";
						const orderedApps = linkedApp
							? [
									linkedApp,
									...apps.filter(
										(a) => a.applicationId !== linkedApp.applicationId,
									),
								]
							: apps;
						const selected = await select<string>(
							"Create a new app or reuse an existing one?",
							[
								{
									name: `Create a new app${
										options.name ? ` named "${options.name}"` : ""
									}`,
									value: createValue,
								},
								...orderedApps.map((existing) => ({
									name: `Reuse ${existing.name} ${colors.dim(`(${existing.applicationId.slice(0, 8)})`)}${
										linkedApp &&
										existing.applicationId === linkedApp.applicationId
											? colors.dim(" — linked")
											: ""
									}`,
									value: existing.applicationId,
								})),
							],
							{
								field: "deploy_app",
								flag: "--new-app to create a new app, or --app <id|name> to reuse an existing one",
								context: {
									linkedApp: linkedApp
										? { id: linkedApp.applicationId, name: linkedApp.name }
										: null,
									apps: orderedApps.map((a) => ({
										id: a.applicationId,
										name: a.name,
									})),
								},
							},
						);
						if (selected !== createValue) {
							const picked = findApp(apps, selected);
							if (!picked) {
								throw new NotFoundError("Application", selected);
							}
							reuse(picked, "interactive");
						}
					}
				}

				if (!reused) {
					try {
						emitEvent({ event: "app_create_started" });
						app = await createAppFromCurrentDirectory(client, profile, {
							name: options.name,
							plan: options.plan,
							region: options.region,
							description: options.description,
							frameworkPreset: options.frameworkPreset,
							rootDirectory: options.rootDirectory,
							installCommand: options.installCommand,
							buildCommand: options.buildCommand,
							outputDirectory: options.outputDirectory,
							startCommand: options.startCommand,
						});
						emitEvent({
							event: "app_create_done",
							applicationId: app.applicationId,
							name: app.name,
							plan: app.plan ?? options.plan ?? "free",
						});
					} catch (err) {
						if (isEntitlementError(err)) {
							const message =
								err instanceof Error ? err.message : "Plan upgrade required";

							// Any non-interactive context (JSON, no TTY, or --yes) gets the
							// NEEDS_UPGRADE envelope, which lists both the buy-addon and
							// upgrade-plan options for the agent to put to the user.
							if (
								isJsonMode() ||
								isNonInteractiveMode() ||
								shouldSkipConfirmation()
							) {
								await emitNeedsUpgrade(client, err, options.plan, "tarout up");
								exit(ExitCode.PERMISSION_DENIED);
							}

							log("");
							log(colors.warn(message));

							const upgraded = await promptEntitlementRemedy(
								client,
								err,
								options.plan,
							);

							if (!upgraded) {
								await emitNeedsUpgrade(client, err, options.plan, "tarout up");
								exit(ExitCode.PERMISSION_DENIED);
							}

							box("Billing updated", [
								colors.success("Subscription updated."),
								`Run ${colors.cyan("tarout up")} again to deploy on the new plan.`,
							]);
							return;
						}
						throw err;
					}

					// Provision the backend the project actually needs (detected DB /
					// storage, or the explicit --database/--storage flags) and wire it
					// in, only on first creation. `deploy` already does this; `up` used
					// to detect resources but never create them, leaving the app to boot
					// without its backend.
					emitEvent({
						event: "provision_started",
						database: inspection.database,
						storage: inspection.storage,
					});
					await configureOptionalResources(
						client,
						profile,
						app,
						{
							database: options.database,
							databasePlan: options.databasePlan,
							databaseSize: options.databaseSize,
							storage: options.storage,
							storagePlan: options.storagePlan,
							reuseDatabase: options.reuseDatabase,
							reuseStorage: options.reuseStorage,
							skipDatabase: options.skipDatabase,
							skipStorage: options.skipStorage,
						},
						inspection,
					);
					emitEvent({ event: "provision_done" });
				}

				if (!app) {
					throw new Error("Failed to resolve the target application.");
				}

				// `tarout up` ensures a REUSED app has the backend the project needs.
				// A prior run may have created the app but been interrupted before
				// provisioning (e.g. a billing gate on the app or DB slot), leaving it
				// to deploy with no DB/storage and boot broken. Detect what's already
				// wired in from the injected connection env vars and provision only
				// what's missing; an explicit --database/--storage/--reuse-* is still
				// honored. Attach is idempotent, so this never duplicates a resource
				// that's already attached. First-create is handled in the `!reused`
				// block above.
				if (reused) {
					const baseOptions: DeployOptions = {
						database: options.database,
						databasePlan: options.databasePlan,
						databaseSize: options.databaseSize,
						storage: options.storage,
						storagePlan: options.storagePlan,
						reuseDatabase: options.reuseDatabase,
						reuseStorage: options.reuseStorage,
						skipDatabase: options.skipDatabase,
						skipStorage: options.skipStorage,
					};
					let existingKeys: Set<string> | null = new Set<string>();
					try {
						const existingVars = await client.envVariable.list.query({
							applicationId: app.applicationId,
							includeValues: false,
						});
						existingKeys = new Set(
							(Array.isArray(existingVars) ? existingVars : []).map(
								(v: { key: string }) => v.key,
							),
						);
					} catch {
						// Couldn't read env vars → don't guess about attachment; fall back
						// to the prior explicit-flags-only behavior.
						existingKeys = null;
					}
					const provisionOptions = existingKeys
						? computeReuseProvisionOptions(existingKeys, baseOptions, inspection)
						: hasExplicitResourceRequest(baseOptions)
							? baseOptions
							: null;
					if (provisionOptions) {
						emitEvent({
							event: "provision_started",
							database: null,
							storage: null,
						});
						await configureOptionalResources(
							client,
							profile,
							app,
							provisionOptions,
							inspection,
							{ appReused: true },
						);
						emitEvent({ event: "provision_done" });
					}
				}

				let buildsFromGit = source === "github";
				if (source === "github") {
					if (!options.repo) {
						throw new Error(
							"`--source github` requires `--repo owner/name` or a GitHub URL.",
						);
					}
					const { owner, repository } = parseRepo(options.repo);

					emitEvent({
						event: "github_connect_started",
						owner,
						repository,
						branch: options.branch ?? "main",
					});
					// Prove the connection can read the repo before binding: the bind
					// clears the app's uploaded source and does not check access itself.
					const { access, providers } = await findRepoAccess(client, {
						owner,
						repository,
					});
					if (!access) {
						throw new NotFoundError(
							"GitHub repository access",
							`${owner}/${repository}`,
							[
								providers === 0
									? "Connect GitHub to Tarout first: tarout providers github connect --wait"
									: `Your GitHub connection cannot read ${owner}/${repository}. Grant it access: tarout providers github connect --wait`,
							],
						);
					}
					await client.application.saveGithubProvider.mutate({
						applicationId: app.applicationId,
						repository: access.repository,
						owner: access.owner,
						branch: options.branch ?? "main",
						buildPath: "/",
						githubId: access.githubId,
						watchPaths: [],
						enableSubmodules: false,
					});
					emitEvent({
						event: "github_connect_done",
						repository: `${owner}/${repository}`,
					});
				} else {
					// An app already sourced from Git must not be silently converted
					// back to an uploaded zip. `up` uploads by default, so reusing an
					// app that deploys on push - via `--app`, a linked directory, or
					// the picker - used to drop the connection with no warning: the
					// app kept deploying, pushes just stopped doing anything, and the
					// person who noticed was whoever pushed a fix that never shipped.
					// An explicit `--source upload` still wins; this only refuses to
					// infer the destructive option from a default.
					// Only a REUSED app can already deploy on push; fetch its real
					// source (the app list carries no repository fields) before
					// refusing. A freshly created app always reads sourceType
					// "github" with no repository and must upload normally.
					const sourceDetail =
						!explicitSource && reused
							? ((await client.application.one.query({
									applicationId: app.applicationId,
								})) as AppGitSourceDetail)
							: {};
					if (
						shouldRefuseUploadOverGitSource({
							explicitSource,
							reused,
							app: sourceDetail,
						})
					) {
						throw new InvalidArgumentError(
							`${app.name} deploys from its connected ${sourceDetail.sourceType ?? "Git"} repository, and \`tarout up\` would replace that with an upload of this folder, stopping push-to-deploy.\n` +
								`  • Redeploy it as-is:        tarout deploy ${app.name} --wait\n` +
								`  • Or push to the branch it is connected to.\n` +
								`  • Really replace the source: tarout up --source upload`,
						);
					}

					// Prefer binding the GitHub remote over uploading a zip, exactly as
					// `tarout deploy` does - a Git-sourced app redeploys on every push,
					// an uploaded one only when someone reruns the CLI. Opportunistic:
					// no remote, no GitHub App, or several installations all fall
					// through to the upload below.
					const connectedGit = explicitSource
						? false
						: await tryConnectGitHubSource(client, app, inspection, {
								offerInstall: true,
							});

					if (!connectedGit) {
						emitEvent({ event: "upload_started" });
						await uploadCurrentDirectorySource(
							client,
							app.applicationId,
							app.name,
						);
						emitEvent({ event: "upload_done" });
					}
					buildsFromGit = connectedGit;
				}

				// A Git-sourced build clones the pushed branch, not this folder.
				const warnings = buildsFromGit
					? await gitDeployWarnings(client, app.applicationId, inspection)
					: [];
				emitDeployWarnings(warnings);

				// Apply the manifest's declared build/health/release settings before
				// triggering, so this deploy runs under them rather than the next
				// one. Applied last so a manifest edit takes effect on the very
				// deploy that follows it.
				if (manifest) {
					const buildConfig = manifestBuildConfig(manifest);
					if (buildConfig) {
						await client.application.saveBuildConfig.mutate({
							applicationId: app.applicationId,
							...buildConfig,
						});
						emitEvent({
							event: "manifest_applied",
							applicationId: app.applicationId,
							settings: Object.keys(buildConfig),
						});
						if (!isJsonMode()) {
							log(
								colors.dim(
									`Applied from .tarout/config.json: ${Object.keys(buildConfig).join(", ")}`,
								),
							);
						}
					}

					// Mint any declared secret the app doesn't have yet. ADD only —
					// an existing secret is never touched, because silently rotating
					// e.g. SESSION_SECRET on a deploy would sign every user out.
					const currentKeys = new Set<string>(
						(
							(await client.envVariable.list.query({
								applicationId: app.applicationId,
								includeValues: false,
							})) as Array<{ key: string }>
						).map((v) => v.key),
					);
					const toGenerate = missingGeneratedSecrets(manifest, currentKeys);
					for (const key of toGenerate) {
						await client.envVariable.create.mutate({
							applicationId: app.applicationId,
							key,
							value: generateSecretValue(),
							isSecret: true,
						});
					}
					if (toGenerate.length > 0) {
						emitEvent({
							event: "secrets_generated",
							applicationId: app.applicationId,
							// Names only. The values are secrets and must not reach a
							// log, a JSON event, or an agent's transcript.
							keys: toGenerate,
						});
						if (!isJsonMode()) {
							log(
								colors.dim(
									`Generated ${toGenerate.length} secret${toGenerate.length === 1 ? "" : "s"}: ${toGenerate.join(", ")}`,
								),
							);
						}
					}
				}

				emitEvent({
					event: "deploy_started",
					applicationId: app.applicationId,
				});
				const result = await client.application.deployToCloud.mutate({
					applicationId: app.applicationId,
				});
				emitEvent({
					event: "deploy_enqueued",
					deploymentId: result.deploymentId,
				});

				// streamDeploymentWithLogs emits its own final JSON envelope on
				// success/failure/timeout and throws on failure. We let that
				// envelope be the canonical success/error response for the
				// caller — emitEvent lines above are the streaming preamble.
				await streamDeploymentWithLogs(
					client,
					result.deploymentId,
					app.name,
					app.applicationId,
					{ localRemote: inspection.git.githubRepo, warnings },
				);
			} catch (err) {
				// Entitlement gates hit during resource provisioning
				// (`configureOptionalResources` — db / storage) land here, outside
				// the app-creation handler above. Offer the same upgrade-vs-addon
				// chooser. `client` from the try block isn't in catch scope, so
				// re-fetch the cached client.
				if (isEntitlementError(err)) {
					const message =
						err instanceof Error ? err.message : "Plan upgrade required";
					if (
						isJsonMode() ||
						isNonInteractiveMode() ||
						shouldSkipConfirmation()
					) {
						await emitNeedsUpgrade(
							getApiClient(),
							err,
							options.plan,
							"tarout up",
						);
						exit(ExitCode.PERMISSION_DENIED);
					}
					log("");
					log(colors.warn(message));
					const upgraded = await promptEntitlementRemedy(
						getApiClient(),
						err,
						options.plan,
					);
					if (!upgraded) {
						await emitNeedsUpgrade(
							getApiClient(),
							err,
							options.plan,
							"tarout up",
						);
						exit(ExitCode.PERMISSION_DENIED);
					}
					box("Billing updated", [
						colors.success("Subscription updated."),
						`Run ${colors.cyan("tarout up")} again to deploy on the new plan.`,
					]);
					return;
				}
				if (
					err instanceof Error &&
					err.message.startsWith("Invalid --source")
				) {
					outputError("INVALID_ARGUMENTS", err.message);
					exit(ExitCode.INVALID_ARGUMENTS);
				}
				if (err instanceof Error && err.message.startsWith("--repo must be")) {
					outputError("INVALID_ARGUMENTS", err.message);
					exit(ExitCode.INVALID_ARGUMENTS);
				}
				handleError(err);
			}
		});
}

/**
 * Streaming JSON event line for agents to read while the orchestration
 * runs. No-op when --json is off; the human path gets the spinners and
 * boxed output the underlying helpers already produce.
 */
function emitEvent(payload: Record<string, unknown>): void {
	if (isJsonMode()) {
		outputJsonLine({ type: "event", ...payload });
	}
}

/**
 * Resolve `--app <ref>` against the org's app list.
 *
 * `auto`     → pick the lone match; error if 0 or >1
 * `<id>`     → exact applicationId
 * `<name>`   → name-equality lookup (case-insensitive)
 * fallthrough → fuzzy "did you mean" suggestions in the error
 */
function resolveAppRef(apps: AppSummary[], ref: string): AppSummary {
	const normalized = ref.trim();

	if (normalized.toLowerCase() === "auto") {
		if (apps.length === 0) {
			throw new InvalidArgumentError(
				"--app=auto: no existing apps in this organization. Drop --app to create a new one.",
			);
		}
		if (apps.length > 1) {
			const sample = apps
				.slice(0, 5)
				.map((a) => `${a.name} (${a.applicationId.slice(0, 8)})`)
				.join(", ");
			throw new InvalidArgumentError(
				`--app=auto needs exactly one match, found ${apps.length}. Candidates: ${sample}. Pick one by id or name.`,
			);
		}
		return apps[0]!;
	}

	const match = findApp(apps, normalized);
	if (match) return match;

	const suggestions = findSimilar(
		normalized,
		apps.flatMap((a) => [a.name, a.applicationId]),
	);
	throw new NotFoundError(
		"Application",
		normalized,
		suggestions.length > 0
			? suggestions
			: apps.length > 0
				? apps
						.slice(0, 5)
						.map((a) => `${a.name} (${a.applicationId.slice(0, 8)})`)
				: [
						"No apps exist in this organization yet. Drop --app to create a new one.",
					],
	);
}
