import { execFile } from "node:child_process";
import {
	createReadStream,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Command } from "commander";
import open from "open";
import { resolveActiveProject } from "../lib/active-project.js";
import { ensureAgentSetup } from "../lib/agent-setup.js";
import { getApiClient, resetApiClient } from "../lib/api.js";
import { toAppNameSlug } from "../lib/app-name.js";
import { selectAuthStrategy } from "../lib/auth-strategy.js";
import {
	browserLaunchSuppressed,
	canLaunchBrowser,
	openInBrowser,
	paymentBrowserOpener,
} from "../lib/browser.js";
import {
	isCredentialError,
	resolveProfileFromCredential,
} from "../lib/auth-profile.js";
import { startCliBrowserAuth } from "../lib/auth-server.js";
import {
	AGENT_BILLING_PERMISSION_HINT,
	type BillingChangeResult,
	emitBillingResult,
	type PerformBillingChangeInput,
	performBillingChange,
} from "../lib/billing-upgrade.js";
import {
	getApiUrl,
	getCurrentProfile,
	getProjectConfig,
	getToken,
	isLoggedIn,
	type Profile,
	setProjectConfig,
} from "../lib/config.js";
import {
	persistProfile,
	refreshActiveProfile,
} from "../lib/credential-store.js";
import { resolveCredentialPlacement } from "../lib/project-auth.js";
import { unsafeDeployDirectory } from "../lib/deploy-safety.js";
import {
	type DeploySourceSummary,
	describeDeploySource,
	findRepoAccess,
	type GitHubRepoRef,
	gitHubSetupUrl,
	readLocalGitState,
	type RepoAccess,
	type RepoAccessLookup,
	unshippedWorkWarnings,
	waitForRepoAccess,
} from "../lib/github-source.js";
import {
	type Catalog,
	type EntitlementRemedy,
	nextPlanForRequested,
	resolveEntitlementRemedy,
	upgradeTargetPlan,
} from "../lib/entitlement-remedy.js";
import {
	AuthError,
	analyzeDeploymentError,
	BuildFailedError,
	CliError,
	DeploymentFailedError,
	DeploymentTimeoutError,
	findSimilar,
	handleError,
	InvalidArgumentError,
	NotFoundError,
} from "../lib/errors.js";
import {
	assertSizeFitsTier,
	DATABASE_TIER_SIZE_GB,
	parseDatabaseSizeGb,
} from "../lib/managed-db.js";
import {
	box,
	colors,
	getStatusBadge,
	isJsonMode,
	isNonInteractiveMode,
	log,
	outputData,
	outputError,
	outputJsonLine,
	quietOutput,
	shouldSkipConfirmation,
	success,
	table,
} from "../lib/output.js";
import {
	dbAddonKeyForPlanFamily,
	planFamily,
	purchasableDbAddonKeys,
} from "../lib/plan-cart.js";
import { streamDeploymentLogs } from "../lib/websocket.js";
import { ExitCode, exit } from "../utils/exit-codes.js";
import {
	confirm,
	input,
	password,
	promptOrEmit,
	select,
} from "../utils/prompts.js";
import {
	failSpinner,
	startSpinner,
	stopSpinner,
	succeedSpinner,
} from "../utils/spinner.js";
import { formatAppUrl } from "../utils/url.js";

const DEFAULT_REGION = "me-central2";
const DROP_UPLOAD_CONTENT_TYPE = "application/zip";

const execFileAsync = promisify(execFile);

export interface AppSummary {
	appName?: string;
	applicationId: string;
	name: string;
	plan?: string | null;
	sourceType?: string | null;
}

interface DeploymentSummary {
	createdAt: Date | string;
	deploymentId: string;
	status: string;
	title?: string | null;
}

export type DeploymentLookupType =
	| "application"
	| "previewDeployment"
	| "backup";

export function buildDeploymentTypeQuery(
	id: string,
	type: string,
): { id: string; type: DeploymentLookupType } {
	if (
		type !== "application" &&
		type !== "previewDeployment" &&
		type !== "backup"
	) {
		throw new InvalidArgumentError(
			'Deployment type must be "application", "previewDeployment", or "backup".',
		);
	}
	return { id, type };
}

export function shouldConfirmRollback(): boolean {
	return !shouldSkipConfirmation();
}

export interface DeployOptions {
	apiUrl?: string;
	buildCommand?: string;
	database?: string;
	databasePlan?: string;
	databaseSize?: string;
	description?: string;
	frameworkPreset?: string;
	installCommand?: string;
	name?: string;
	newApp?: boolean;
	outputDirectory?: string;
	plan?: string;
	region?: string;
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
	wait?: boolean;
	watch?: boolean;
	agentSetup?: boolean; // commander sets false for --no-agent-setup
}

type AppPlan = "FREE" | "SHARED" | "DEDICATED";
// BASIC and PLUS are database-only tiers (1 GB / 5 GB); storage has none.
export type ResourcePlan =
	| "FREE"
	| "BASIC"
	| "PLUS"
	| "STARTER"
	| "STANDARD"
	| "PRO";

/** Tiers each resource kind offers, cheapest first. */
const RESOURCE_TIER_ORDER: Record<ResourceKind, readonly ResourcePlan[]> = {
	database: ["FREE", "BASIC", "PLUS", "STARTER", "STANDARD", "PRO"],
	storage: ["FREE", "STARTER", "STANDARD", "PRO"],
};
type DatabaseKind = "none" | "postgres" | "mysql";
type SourcePreference = "auto" | "upload" | "configured" | "connect";

export interface ProjectInspection {
	database: DatabaseKind;
	databaseReasons: string[];
	git: {
		hasGit: boolean;
		provider?: string;
		remoteUrl?: string;
		/**
		 * `owner`/`repository` parsed from a github.com remote. Only set when the
		 * remote is GitHub — it's what `saveGithubProvider` needs to bind the repo.
		 */
		githubRepo?: { owner: string; repository: string };
		/** Checked-out branch from `.git/HEAD`; undefined on a detached HEAD. */
		branch?: string;
	};
	storage: boolean;
	storageReasons: string[];
	/** Whether the project ships a backend server (not just a static front-end). */
	server: boolean;
	serverReasons: string[];
	/**
	 * True only when the project is a pure static front-end with no server, DB, or
	 * storage — i.e. eligible for the no-account instant static deploy. Advisory:
	 * the authoritative gate runs server-side (see the platform's
	 * static-eligibility classifier).
	 */
	isStatic: boolean;
}

interface DeploymentTarget {
	app: AppSummary;
	createdApp: boolean;
	hasConfiguredSource: boolean;
	shouldUploadSource: boolean;
}

export async function ensureAuthenticatedForDeploy(
	options: DeployOptions,
): Promise<Profile> {
	const apiUrl = (options.apiUrl || getApiUrl()).replace(/\/+$/, "");
	const optionToken = options.token?.trim();
	if (optionToken) {
		return authenticateViaApiToken(optionToken, apiUrl, {
			showSuccess: true,
			persist: true,
		});
	}

	if (!isLoggedIn()) {
		// Zero-friction default: open the browser and sign in through the local
		// callback server whenever a GUI is reachable. This runs in agent / --json
		// mode too — the browser opens on the user's machine, we wait for sign-in,
		// then continue the deploy. No "go run `tarout login` yourself" hand-off.
		// Only a headless host (no display) falls back to the API-token prompt.
		if (canLaunchBrowser()) {
			return authenticateViaBrowser("login", apiUrl);
		}
		if (isJsonMode()) {
			await promptOrEmit<never>(
				{
					field: "token",
					kind: "password",
					question: `Paste a Tarout API token. Generate one at ${apiUrl}/dashboard/settings/profile`,
					flag: "--token",
					sensitive: true,
					context: {
						step: "auth",
						reason: "not_logged_in",
						generateUrl: `${apiUrl}/dashboard/settings/profile`,
					},
				},
				// Unreachable: promptOrEmit exits the process in JSON mode.
				async () => {
					throw new AuthError();
				},
			);
		}
		return promptForCredentials(
			apiUrl,
			"Tarout needs an authenticated account before deploying.",
		);
	}

	const token = getToken();
	if (!token) throw new AuthError();

	const existingProfile = getCurrentProfile();
	try {
		const profile = await resolveProfileFromCredential({
			token,
			apiUrl,
			fallback: existingProfile,
		});
		if (existingProfile) {
			// Refresh the layer that is actually in effect. Writing this to the
			// machine-wide profile instead would copy a project's key into the
			// global store on every deploy run and re-point unrelated directories
			// at this project's account.
			refreshActiveProfile(profile);
			resetApiClient();
		}
		return profile;
	} catch (err) {
		if (!isCredentialError(err)) throw err;
		// Stored credential is bad — re-auth through the browser when a GUI is
		// reachable (same auto-login as the not-logged-in path); headless falls
		// back to a fresh token.
		if (canLaunchBrowser()) {
			return authenticateViaBrowser("login", apiUrl);
		}
		if (isJsonMode()) {
			await promptOrEmit<never>(
				{
					field: "token",
					kind: "password",
					question: `Stored credentials are invalid or expired. Paste a new Tarout API token from ${apiUrl}/dashboard/settings/profile`,
					flag: "--token",
					sensitive: true,
					context: {
						step: "auth",
						reason: "expired_credentials",
						generateUrl: `${apiUrl}/dashboard/settings/profile`,
					},
				},
				async () => {
					throw new AuthError();
				},
			);
		}
		return promptForCredentials(
			apiUrl,
			"Your Tarout credentials are invalid or expired.",
		);
	}
}

/**
 * Generic auth gate for every command that needs a signed-in account. Unlike
 * {@link ensureAuthenticatedForDeploy} (which also resolves a deploy-shaped
 * Profile and revalidates stored credentials), this just guarantees the user
 * ends up authenticated, then returns — the caller's existing `isLoggedIn()`
 * guard then passes. The whole point is to never dead-end on "go run
 * `tarout login` yourself": a human at a terminal gets an arrow menu, an agent
 * gets the browser opened for them, a headless host gets an API-token prompt.
 * Already-signed-in callers return immediately (the per-command API call still
 * revalidates the token, so a stale credential surfaces there as usual).
 */
export async function ensureAuthenticated(opts?: {
	apiUrl?: string;
	token?: string;
}): Promise<void> {
	const strategy = selectAuthStrategy({
		loggedIn: isLoggedIn(),
		hasToken: Boolean(opts?.token?.trim()),
		json: isJsonMode(),
		nonInteractive: isNonInteractiveMode(),
		canLaunchBrowser: canLaunchBrowser(),
	});

	if (strategy === "already-authenticated") return;

	const apiUrl = (opts?.apiUrl || getApiUrl()).replace(/\/+$/, "");

	switch (strategy) {
		case "token-auth":
			await authenticateViaApiToken(
				(opts?.token ?? "").trim(),
				apiUrl,
				{ persist: true, showSuccess: true },
			);
			return;
		case "browser-menu":
			// Human at a TTY: offer the arrow menu (its default opens the browser).
			await promptForCredentials(apiUrl, "You're not signed in to Tarout.");
			return;
		case "browser-auto":
			// Agent / non-TTY / JSON: a menu can't render, so open the browser
			// straight away and wait on the local callback.
			await authenticateViaBrowser("login", apiUrl);
			return;
		case "token-headless":
			await promptOrEmit<never>(
				{
					field: "token",
					kind: "password",
					question: `Paste a Tarout API token to authenticate. Create one at ${apiUrl}/dashboard/agent/keys`,
					flag: "--token",
					sensitive: true,
					context: {
						step: "auth",
						reason: "not_logged_in",
						generateUrl: `${apiUrl}/dashboard/agent/keys`,
					},
				},
				// Unreachable: promptOrEmit exits in JSON/non-interactive mode, and
				// this branch is only chosen when one of those is true.
				async () => {
					throw new AuthError();
				},
			);
			return;
	}
}

async function promptForCredentials(
	apiUrl: string,
	message: string,
): Promise<Profile> {
	if (isJsonMode()) {
		throw new AuthError();
	}

	log("");
	log(message);
	const authAction = await select<"login" | "token" | "register">(
		"Continue with:",
		[
			{ name: "Log in to an existing account", value: "login" },
			{ name: "Paste an API token", value: "token" },
			{ name: "Create a free Tarout account", value: "register" },
		],
		{ field: "auth_method", flag: "--token" },
	);

	if (authAction === "token") {
		const apiToken = await password("Tarout API token:", {
			field: "token",
			flag: "--token",
		});
		return authenticateViaApiToken(apiToken.trim(), apiUrl, {
			showSuccess: true,
			persist: true,
		});
	}

	return authenticateViaBrowser(authAction, apiUrl);
}

async function authenticateViaBrowser(
	action: "login" | "register",
	apiUrl: string,
): Promise<Profile> {
	const authServer = await startCliBrowserAuth(apiUrl, { action });
	const authUrl = authServer.authUrl;

	// Human output is suppressed in --json mode, so surface the auth URL through
	// a structured event — that's the agent's signal to tell the user a browser
	// opened (and to share the link if the launch didn't raise a window).
	if (isJsonMode()) {
		outputJsonLine({
			type: "event",
			event: "auth_browser_opened",
			action,
			url: authUrl,
			hint: "A browser was opened to sign in. Complete sign-in there; the command continues automatically once authorized.",
		});
	}

	log("");
	log(
		action === "register"
			? "Opening browser to create your account..."
			: "Opening browser to authenticate...",
	);
	await openInBrowser(authUrl, {
		hint:
			action === "register"
				? "If the browser didn't open, visit this URL to create your account:"
				: "If the browser didn't open, visit this URL to authenticate:",
	});

	const _spinner = startSpinner(
		action === "register"
			? "Waiting for account creation..."
			: "Waiting for authentication...",
	);

	try {
		const authData = await authServer.waitForCallback();
		succeedSpinner(
			action === "register"
				? "Account created and CLI authorized."
				: "CLI authorized.",
		);
		authServer.close();

		const fallbackProfile = {
			token: authData.token,
			apiUrl,
			userId: authData.userId,
			userEmail: authData.userEmail,
			userName: authData.userName,
			organizationId: authData.organizationId,
			organizationName: authData.organizationName,
			projectId: authData.projectId,
			projectName: authData.projectName,
			projectSlug: authData.projectSlug,
		};
		const profile = await resolveProfileFromCredential({
			token: authData.token,
			apiUrl,
			fallback: fallbackProfile,
		}).catch(() => fallbackProfile);
		// Deploy-driven sign-in lands where `tarout login` would: this project.
		const credentialPath = persistProfile(
			profile,
			resolveCredentialPlacement("auto"),
			action === "register" ? "register" : "login",
		);
		resetApiClient();

		if (isJsonMode()) {
			outputJsonLine({
				type: "event",
				event: "authenticated",
				userEmail: profile.userEmail,
				organization: profile.organizationName,
				scope: credentialPath ? "project" : "global",
				credentialPath,
			});
		}

		log("");
		success(`Logged in as ${colors.cyan(profile.userEmail)}`);
		const activeProjectName = profile.projectName || authData.projectName;
		box("Account", [
			`Organization: ${colors.bold(profile.organizationName)}`,
			// Account-only login may leave no project selected yet.
			...(activeProjectName
				? [`Project: ${colors.bold(activeProjectName)}`]
				: []),
		]);

		// up/deploy/init are exempt from the root project gate because they
		// authenticate here, inside the action. Without this a first-run deploy
		// would finish the whole browser dance and only then dead-end on the
		// server's "No project selected".
		if (!profile.projectId && !isNonInteractiveMode()) {
			await resolveActiveProject().catch(() => null);
		}
		return profile;
	} catch (err) {
		failSpinner(
			action === "register"
				? "Account creation failed"
				: "Authentication failed",
		);
		authServer.close();
		throw err;
	}
}

async function authenticateViaApiToken(
	apiToken: string,
	apiUrl: string,
	options: { persist: boolean; showSuccess: boolean },
): Promise<Profile> {
	if (!apiToken) throw new AuthError("An API token is required.");

	const _spinner = startSpinner("Verifying token...");
	try {
		const profile = await resolveProfileFromCredential({
			token: apiToken,
			apiUrl,
			fallback: getCurrentProfile(),
		});
		succeedSpinner("Token verified!");

		let credentialPath: string | undefined;
		if (options.persist) {
			// Same placement rules as `tarout login --token`: a key passed to
			// `deploy`/`up`/`init` is a key for *this* project, so it lands in
			// ./.tarout/auth.json unless the directory is not a project at all.
			credentialPath = persistProfile(
				profile,
				resolveCredentialPlacement("auto"),
				"deploy --token",
			);
			resetApiClient();
		}

		if (options.showSuccess && !isJsonMode()) {
			log("");
			success(`Authenticated as ${colors.cyan(profile.userEmail)}`);
			box("Account", [
				`Organization: ${colors.bold(profile.organizationName)}`,
				`Project: ${colors.bold(profile.projectName || "None")}`,
				credentialPath
					? `Credential: ${colors.bold(credentialPath)} ${colors.dim("(this project only)")}`
					: `Credential: ${colors.bold("machine-wide CLI profile")}`,
			]);
		}

		return profile;
	} catch (err) {
		failSpinner("Token verification failed");
		if (isCredentialError(err)) {
			// Deliberately does not say "expired". Agent keys have no expiry
			// (STALE_CREDENTIAL_HINT says so explicitly), and an agent told the
			// credential expired concludes it simply aged out and stops looking.
			// handleError appends the server's reason when it named one.
			throw new AuthError("Tarout rejected this credential.");
		}
		throw err;
	}
}

async function confirmRegion(region: string | undefined): Promise<void> {
	const requestedRegion = region || DEFAULT_REGION;
	if (requestedRegion === DEFAULT_REGION) return;

	const message = `Tarout currently deploys only to ${DEFAULT_REGION} (Dammam, Saudi Arabia). The requested region "${requestedRegion}" would move workloads outside the active Saudi region when additional regions are enabled.`;

	if (shouldSkipConfirmation()) {
		if (!isJsonMode()) {
			log("");
			log(colors.warn(message));
			log(colors.dim(`Continuing with ${DEFAULT_REGION}.`));
		}
		return;
	}

	if (!isJsonMode()) {
		log("");
		log(colors.warn(message));
	}

	const proceed = await promptOrEmit<boolean>(
		{
			field: "region",
			kind: "confirm",
			question: `${message} Continue with ${DEFAULT_REGION}?`,
			default: false,
			flag: "--yes",
			context: {
				step: "region_confirmation",
				requestedRegion,
				activeRegion: DEFAULT_REGION,
			},
		},
		() => confirm(`Continue with ${DEFAULT_REGION}?`, false),
	);
	if (!proceed) {
		throw new InvalidArgumentError("Deployment cancelled.");
	}
}

export function inspectCurrentProject(cwd = process.cwd()): ProjectInspection {
	const packageJson = readJsonFile(join(cwd, "package.json"));
	const dependencies = new Set(
		Object.keys({
			...(packageJson?.dependencies ?? {}),
			...(packageJson?.devDependencies ?? {}),
			...(packageJson?.optionalDependencies ?? {}),
			...(packageJson?.peerDependencies ?? {}),
		}).map((dependency) => dependency.toLowerCase()),
	);
	const files = collectInspectableFiles(cwd);
	const snippets = files.map((file) => ({
		file,
		content: readTextFile(file, 256 * 1024),
	}));
	const database = detectDatabase(dependencies, snippets, cwd);
	const storage = detectStorage(dependencies, snippets);
	const server = detectServer(dependencies, snippets, cwd);

	return {
		database: database.kind,
		databaseReasons: database.reasons,
		git: detectGitSource(cwd),
		storage: storage.detected,
		storageReasons: storage.reasons,
		server: server.detected,
		serverReasons: server.reasons,
		isStatic:
			database.kind === "none" && !storage.detected && !server.detected,
	};
}

/**
 * Detect whether the project ships a backend server (vs a pure static
 * front-end). Advisory only — the platform re-derives this with a hardened,
 * fail-closed classifier server-side; the CLI uses it to tell the user upfront
 * when a deploy needs an account (backend/DB/storage) vs qualifies for the
 * instant no-account static deploy.
 */
function detectServer(
	dependencies: Set<string>,
	files: Array<{ file: string; content: string }>,
	cwd: string,
): { detected: boolean; reasons: string[] } {
	const reasons: string[] = [];

	for (const dependency of [
		"express",
		"fastify",
		"koa",
		"@nestjs/core",
		"hono",
		"@hapi/hapi",
		"restify",
		"elysia",
		"nitropack",
		"@trpc/server",
		"apollo-server",
		"@apollo/server",
		"socket.io",
		"@remix-run/node",
		"firebase-admin",
	]) {
		if (dependencies.has(dependency)) {
			reasons.push(`dependency ${dependency}`);
			break;
		}
	}

	// Non-JS ecosystems and containers are always server-shaped.
	for (const marker of [
		"requirements.txt",
		"pyproject.toml",
		"go.mod",
		"cargo.toml",
		"gemfile",
		"composer.json",
		"pom.xml",
		"dockerfile",
	]) {
		if (existsSync(join(cwd, marker)) || existsSync(join(cwd, capitalize(marker)))) {
			reasons.push(`${marker} present`);
			break;
		}
	}

	// Serverless / server function directories.
	for (const dir of [
		"api",
		"functions",
		join("netlify", "functions"),
		join("server", "api"),
		join("src", "pages", "api"),
		join("app", "api"),
	]) {
		if (existsSync(join(cwd, dir))) {
			reasons.push(`${dir}/ backend directory`);
			break;
		}
	}

	for (const { file, content } of files) {
		if (!content) continue;
		const label = basename(file);
		if (
			/createServer\(|app\.listen\(|new\s+Elysia\(|defineEventHandler\(|getServerSideProps|\.listen\(\s*(process\.env\.PORT|\d)/i.test(
				content,
			)
		) {
			reasons.push(`${label} server code`);
		}
	}

	return { detected: reasons.length > 0, reasons: uniqueReasons(reasons) };
}

function capitalize(value: string): string {
	return value.charAt(0).toUpperCase() + value.slice(1);
}

function printProjectInspection(inspection: ProjectInspection): void {
	if (isJsonMode()) return;

	const lines: string[] = [];
	if (inspection.database !== "none") {
		lines.push(
			`Database: ${colors.cyan(formatDatabaseKind(inspection.database))} detected (${inspection.databaseReasons.slice(0, 3).join("; ")})`,
		);
	}
	if (inspection.storage) {
		lines.push(
			`File storage: ${colors.cyan("detected")} (${inspection.storageReasons.slice(0, 3).join("; ")})`,
		);
	}
	if (inspection.server) {
		lines.push(
			`Backend: ${colors.cyan("server detected")} (${inspection.serverReasons.slice(0, 3).join("; ")})`,
		);
	}
	if (inspection.isStatic) {
		lines.push(
			`${colors.cyan("Static site")} — no backend or database detected`,
		);
	}
	if (inspection.git.hasGit) {
		lines.push(
			inspection.git.provider
				? `Git: ${colors.cyan(inspection.git.provider)} repository detected`
				: "Git: repository detected",
		);
	}
	if (lines.length > 0) {
		box("Project Inspection", lines);
	}
}

function readJsonFile(path: string): any | null {
	try {
		if (!existsSync(path)) return null;
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

function readTextFile(path: string, maxBytes: number): string {
	try {
		const stat = statSync(path);
		if (stat.size > maxBytes) return "";
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}

function collectInspectableFiles(root: string): string[] {
	const files: string[] = [];
	const excludedDirs = new Set([
		".git",
		".next",
		".nuxt",
		".svelte-kit",
		// Holds the project credential (`auth.json`) and link metadata. Framework
		// detection reads the CONTENT of every .json it finds, so without this the
		// API key would be slurped into CLI memory on every up/deploy.
		".tarout",
		"build",
		"coverage",
		"dist",
		"node_modules",
		"out",
		"target",
		"vendor",
	]);
	const includedNames = new Set([
		".env.example",
		".env.sample",
		"build.gradle",
		"build.gradle.kts",
		"drizzle.config.js",
		"drizzle.config.mjs",
		"drizzle.config.ts",
		"package.json",
		"pom.xml",
		"schema.prisma",
		"settings.gradle",
		"settings.gradle.kts",
	]);
	const includedExtensions = [
		".cjs",
		".go",
		".js",
		".jsx",
		".json",
		".mjs",
		".php",
		".prisma",
		".properties",
		".py",
		".rb",
		".ts",
		".tsx",
		".yml",
		".yaml",
	];

	const walk = (dir: string, depth: number) => {
		if (files.length >= 400 || depth > 5) return;

		let entries: Array<{
			name: string;
			isDirectory(): boolean;
			isFile(): boolean;
		}>;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			if (files.length >= 400) return;
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!excludedDirs.has(entry.name)) walk(fullPath, depth + 1);
				continue;
			}
			if (!entry.isFile()) continue;

			const lowerName = entry.name.toLowerCase();
			if (
				includedNames.has(lowerName) ||
				includedExtensions.some((extension) => lowerName.endsWith(extension))
			) {
				files.push(fullPath);
			}
		}
	};

	walk(root, 0);
	return files;
}

function detectDatabase(
	dependencies: Set<string>,
	files: Array<{ file: string; content: string }>,
	cwd: string,
): { kind: DatabaseKind; reasons: string[] } {
	const postgresReasons: string[] = [];
	const mysqlReasons: string[] = [];
	const genericReasons: string[] = [];

	for (const dependency of [
		"@neondatabase/serverless",
		"@supabase/supabase-js",
		"pg",
		"postgres",
		"postgres.js",
	]) {
		if (dependencies.has(dependency)) {
			postgresReasons.push(`dependency ${dependency}`);
			break;
		}
	}

	for (const dependency of ["mariadb", "mysql", "mysql2"]) {
		if (dependencies.has(dependency)) {
			mysqlReasons.push(`dependency ${dependency}`);
			break;
		}
	}

	for (const dependency of [
		"@prisma/client",
		"drizzle-orm",
		"knex",
		"sequelize",
		"typeorm",
	]) {
		if (dependencies.has(dependency)) {
			genericReasons.push(`database ORM dependency ${dependency}`);
			break;
		}
	}

	const prismaSchema = readTextFile(
		join(cwd, "prisma", "schema.prisma"),
		256 * 1024,
	);
	if (/provider\s*=\s*"postgresql"/i.test(prismaSchema)) {
		postgresReasons.push("Prisma provider postgresql");
	}
	if (/provider\s*=\s*"mysql"/i.test(prismaSchema)) {
		mysqlReasons.push("Prisma provider mysql");
	}

	for (const { file, content } of files) {
		if (!content) continue;
		const label = basename(file);
		if (/dialect\s*:\s*["']postgres(?:ql)?["']/i.test(content)) {
			postgresReasons.push(`${label} postgres dialect`);
		}
		if (/dialect\s*:\s*["']mysql["']/i.test(content)) {
			mysqlReasons.push(`${label} mysql dialect`);
		}
		if (/postgres(?:ql)?:\/\/|PGHOST|POSTGRES_/i.test(content)) {
			postgresReasons.push(`${label} postgres connection`);
		}
		if (/mysql:\/\/|MYSQL_HOST|MYSQL_/i.test(content)) {
			mysqlReasons.push(`${label} mysql connection`);
		}
		// Java / Spring Boot (Maven `pom.xml`, Gradle, `application*.properties`):
		// the JDBC scheme or the driver artifact, neither of which carries a `://`
		// when the host comes from an env placeholder like `${PGHOST}`.
		if (/jdbc:postgresql|org\.postgresql/i.test(content)) {
			postgresReasons.push(`${label} postgresql driver`);
		}
		if (/jdbc:mysql|mysql-connector|org\.mariadb|mariadb-java-client/i.test(content)) {
			mysqlReasons.push(`${label} mysql driver`);
		}
		if (/DATABASE_URL/i.test(content)) {
			postgresReasons.push(`${label} DATABASE_URL`);
		}
	}

	if (mysqlReasons.length > postgresReasons.length) {
		return { kind: "mysql", reasons: uniqueReasons(mysqlReasons) };
	}
	if (postgresReasons.length > 0 || mysqlReasons.length > 0) {
		return {
			kind:
				postgresReasons.length >= mysqlReasons.length ? "postgres" : "mysql",
			reasons: uniqueReasons(
				postgresReasons.length >= mysqlReasons.length
					? postgresReasons
					: mysqlReasons,
			),
		};
	}
	if (genericReasons.length > 0) {
		return { kind: "postgres", reasons: uniqueReasons(genericReasons) };
	}

	return { kind: "none", reasons: [] };
}

function detectStorage(
	dependencies: Set<string>,
	files: Array<{ file: string; content: string }>,
): { detected: boolean; reasons: string[] } {
	const reasons: string[] = [];

	for (const dependency of [
		"@aws-sdk/client-s3",
		"@google-cloud/storage",
		"@uploadthing/react",
		"aws-sdk",
		"busboy",
		"firebase",
		"firebase-admin",
		"formidable",
		"minio",
		"multer",
		"uploadthing",
	]) {
		if (dependencies.has(dependency)) {
			reasons.push(`dependency ${dependency}`);
			break;
		}
	}

	for (const { file, content } of files) {
		if (!content) continue;
		const label = basename(file);
		if (
			/S3Client|PutObjectCommand|GetObjectCommand|AWS_S3|S3_BUCKET|STORAGE_BUCKET|FIREBASE_STORAGE_BUCKET|UploadThing|getStorage\(/i.test(
				content,
			)
		) {
			reasons.push(`${label} object storage usage`);
		}
		if (
			/multer|diskStorage|upload\.single|upload\.array|multipart\/form-data/i.test(
				content,
			)
		) {
			reasons.push(`${label} file upload handling`);
		}
	}

	return { detected: reasons.length > 0, reasons: uniqueReasons(reasons) };
}

/**
 * Pull `owner`/`repository` out of a github.com remote. Handles the HTTPS, SSH
 * (`git@github.com:owner/repo.git`) and `ssh://` spellings, with or without the
 * trailing `.git`. Returns undefined for a non-GitHub or unparseable remote.
 */
export function parseGitHubRemote(
	remoteUrl: string | undefined,
): { owner: string; repository: string } | undefined {
	if (!remoteUrl) return undefined;
	const match = remoteUrl
		.trim()
		.match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
	const owner = match?.[1];
	const repository = match?.[2];
	if (!owner || !repository) return undefined;
	return { owner, repository };
}

function detectGitSource(cwd: string): ProjectInspection["git"] {
	const gitPath = join(cwd, ".git");
	if (!existsSync(gitPath)) return { hasGit: false };

	let gitDir = gitPath;
	try {
		const stat = statSync(gitPath);
		if (stat.isFile()) {
			// Worktree / submodule: `.git` is a file pointing at the real gitdir.
			const content = readTextFile(gitPath, 4096);
			const match = content.match(/gitdir:\s*(.+)/i);
			if (match?.[1]) gitDir = join(cwd, match[1].trim());
		}
	} catch {}

	const config = readTextFile(join(gitDir, "config"), 64 * 1024);
	const remoteUrl = config.match(/url\s*=\s*(.+)/)?.[1]?.trim();
	const provider = remoteUrl?.includes("github.com")
		? "GitHub"
		: remoteUrl?.includes("gitlab.com")
			? "GitLab"
			: remoteUrl?.includes("bitbucket.org")
				? "Bitbucket"
				: remoteUrl
					? "Git"
					: undefined;

	// `ref: refs/heads/<branch>`; a detached HEAD holds a bare SHA, which we
	// deliberately leave undefined rather than binding the app to a commit.
	const head = readTextFile(join(gitDir, "HEAD"), 4096);
	const branch = head.match(/ref:\s*refs\/heads\/(.+)/)?.[1]?.trim();

	return {
		hasGit: true,
		provider,
		remoteUrl,
		githubRepo: parseGitHubRemote(remoteUrl),
		branch: branch || undefined,
	};
}

function uniqueReasons(reasons: string[]): string[] {
	return Array.from(new Set(reasons)).slice(0, 5);
}

function formatDatabaseKind(kind: DatabaseKind): string {
	if (kind === "postgres") return "Postgres";
	if (kind === "mysql") return "MySQL";
	return "none";
}

export async function resolveDeploymentTarget(
	client: any,
	profile: Profile,
	appIdentifier?: string,
	options: DeployOptions = {},
	sourcePreference: SourcePreference = "auto",
): Promise<DeploymentTarget> {
	const _spinner = startSpinner("Finding application...");
	const apps: AppSummary[] = await client.application.allByOrganization.query();
	succeedSpinner();

	if (appIdentifier) {
		const app = findApp(apps, appIdentifier);
		if (!app) {
			const suggestions = findSimilar(
				appIdentifier,
				apps.map((a) => a.name),
			);
			throw new NotFoundError("Application", appIdentifier, suggestions);
		}

		const details = await getApplicationDetails(client, app.applicationId);
		return {
			app,
			createdApp: false,
			hasConfiguredSource: hasConfiguredSource(details),
			shouldUploadSource: shouldUseLocalSource(details, {
				explicitApp: true,
			}),
		};
	}

	// Explicit "create a new app" — skip the picker entirely.
	if (options.newApp) {
		assertConfiguredSourceAllowsCreate(sourcePreference);
		return createNewAppTarget(client, profile, options);
	}

	// A linked app (`.tarout/project.json`) is no longer auto-reused — we ALWAYS
	// ask whether to create a new app or reuse an existing one when any app
	// exists. `--app <id|name>` / `--new-app` (handled above) are the explicit
	// no-prompt escapes for a deterministic / hands-free deploy.
	const linkedProject = getProjectConfig();
	const linkedApp = linkedProject
		? (findApp(apps, linkedProject.applicationId) ??
			findApp(apps, linkedProject.name))
		: undefined;
	if (linkedProject && !linkedApp && !isJsonMode()) {
		log("");
		log(
			colors.warn(
				`Linked application "${linkedProject.name}" was not found in this organization.`,
			),
		);
	}

	// Nothing to reuse — creating is the only path.
	if (apps.length === 0) {
		assertConfiguredSourceAllowsCreate(sourcePreference, true);
		return createNewAppTarget(client, profile, options);
	}

	// Apps exist — ASK which to use (no silent auto-reuse, even of a linked app).
	// Interactive shows the menu; agent mode (--json / non-interactive) emits a
	// structured needs_input naming the exact re-invoke mechanisms so the human
	// decides through the agent. The linked app, if any, is listed first.
	const createValue = "__create__";
	const ordered = linkedApp
		? [
				linkedApp,
				...apps.filter((a) => a.applicationId !== linkedApp.applicationId),
			]
		: apps;
	const selected = await select<string>(
		"Create a new app or reuse an existing one?",
		[
			{
				name: `Create a new app from ${colors.cyan(basename(process.cwd()) || "this directory")}`,
				value: createValue,
			},
			...ordered.map((app) => ({
				name: `Reuse ${app.name} ${colors.dim(`(${app.applicationId.slice(0, 8)})`)}${
					linkedApp && app.applicationId === linkedApp.applicationId
						? colors.dim(" — linked")
						: ""
				}`,
				value: app.applicationId,
			})),
		],
		{
			field: "deploy_app",
			flag: "--new-app to create a new app, or pass the app id or name as the positional argument (tarout deploy <id|name>) to reuse an existing one",
			context: {
				apps: ordered.map((a) => ({
					id: a.applicationId,
					name: a.name,
				})),
				linkedApp: linkedApp
					? { id: linkedApp.applicationId, name: linkedApp.name }
					: null,
			},
		},
	);

	if (selected === createValue) {
		assertConfiguredSourceAllowsCreate(sourcePreference);
		return createNewAppTarget(client, profile, options);
	}

	const app = findApp(apps, selected);
	if (!app) {
		throw new NotFoundError("Application", selected);
	}
	return reuseAppTarget(client, profile, app);
}

/** Guard: a brand-new app has no configured Git provider, so `--source
 * configured` can't apply to it. */
function assertConfiguredSourceAllowsCreate(
	sourcePreference: SourcePreference,
	noAppsExist = false,
): void {
	if (sourcePreference !== "configured") return;
	throw new InvalidArgumentError(
		noAppsExist
			? 'No Tarout app exists to deploy from a configured source. Create or select an app with a configured Git provider first, or rerun with "--source upload".'
			: 'New apps do not have a configured Git provider source yet. Connect a Git provider first, or rerun with "--source upload".',
	);
}

async function createNewAppTarget(
	client: any,
	profile: Profile,
	options: DeployOptions,
): Promise<DeploymentTarget> {
	const app = await createAppFromCurrentDirectory(client, profile, options);
	return {
		app,
		createdApp: true,
		hasConfiguredSource: false,
		shouldUploadSource: true,
	};
}

async function reuseAppTarget(
	client: any,
	profile: Profile,
	app: AppSummary,
	opts: { promptForSource?: boolean } = {},
): Promise<DeploymentTarget> {
	setProjectConfig({
		applicationId: app.applicationId,
		name: app.name,
		organizationId: profile.organizationId,
		linkedAt: new Date().toISOString(),
	});
	const details = await getApplicationDetails(client, app.applicationId);
	return {
		app,
		createdApp: false,
		hasConfiguredSource: hasConfiguredSource(details),
		// A deterministic redeploy (linked app) must not prompt for a source
		// override — it silently reuses the app's existing source, or the current
		// folder when `--source upload` is set downstream. Only an interactive
		// menu reuse offers the override.
		shouldUploadSource:
			opts.promptForSource === false
				? shouldUseLocalSource(details, { linkedProject: true })
				: await promptForLocalSourceIfNeeded(details),
	};
}

export async function createAppFromCurrentDirectory(
	client: any,
	profile: Profile,
	options: DeployOptions = {},
	workingDirectory = process.cwd(),
): Promise<AppSummary> {
	const defaultName = basename(workingDirectory) || "tarout-app";
	const providedName = options.name?.trim();
	let appName = providedName || defaultName;

	// In JSON/agent mode, auto-apply the directory-name default instead of
	// emitting a needs_input round-trip — `--name` is documented as defaulting to
	// the directory name, and the agent already has no TTY to answer.
	if (!providedName && !shouldSkipConfirmation() && !isJsonMode()) {
		appName = await promptOrEmit<string>(
			{
				field: "name",
				kind: "input",
				question: "Application name:",
				default: defaultName,
				flag: "--name",
				context: { step: "app_name", defaultName },
			},
			() => input("Application name:", defaultName),
		);
	}

	const slug = toAppNameSlug(appName);
	const plan = await resolveAppPlanForCreate(client, options);
	const buildConfig = buildConfigFromOptions(options);
	const _spinner = startSpinner("Creating application...");
	const application = await client.application.create.mutate({
		name: appName,
		appName: slug,
		organizationId: profile.organizationId,
		region: options.region ?? DEFAULT_REGION,
		...(options.description ? { description: options.description } : {}),
		...(plan ? { plan } : {}),
		...(buildConfig ? { buildConfig } : {}),
	});
	succeedSpinner("Application created!");

	setProjectConfig(
		{
			applicationId: application.applicationId,
			name: application.name,
			organizationId: profile.organizationId,
			linkedAt: new Date().toISOString(),
		},
		workingDirectory,
	);

	if (!isJsonMode()) {
		box("Project Linked", [
			`Application: ${colors.cyan(application.name)}`,
			`Plan: ${colors.bold(application.plan ?? plan ?? "auto")}`,
			"Source: current directory upload (no GitHub required)",
			`ID: ${colors.dim(application.applicationId)}`,
			`Directory: ${colors.dim(workingDirectory)}`,
		]);
	}

	return {
		applicationId: application.applicationId,
		name: application.name,
		appName: application.appName,
		plan: application.plan,
		sourceType: application.sourceType,
	};
}

/** Best-effort "is this project on a paid subscription?" — drives the FREE→paid
 * tier reconciliation. A failed lookup is treated as free (the server still
 * enforces the real rule, so we never wrongly suppress a valid FREE create). */
async function isProjectPaidSafely(client: any): Promise<boolean> {
	try {
		const opts = await client.application.getCreateOptions.query();
		return opts?.isPaid === true;
	} catch {
		return false;
	}
}

async function resolveAppPlanForCreate(
	client: any,
	options: DeployOptions,
): Promise<AppPlan | undefined> {
	const explicitPlan = normalizeAppPlan(options.plan);

	// A non-FREE explicit tier is honored as-is.
	if (explicitPlan && explicitPlan !== "FREE") return explicitPlan;

	// FREE is only valid on a free project — the server rejects `plan: FREE` for
	// a paid project with FREE_NOT_ALLOWED_ON_PAID_PLAN. So whenever the resolved
	// tier is FREE (explicit `--plan free`, or `tarout up`'s historical default),
	// we confirm the project is actually free; if it's paid we send no plan and
	// let the server auto-pick the project's real (paid) tier instead of erroring.
	if (explicitPlan === "FREE") {
		if (await isProjectPaidSafely(client)) {
			if (!isJsonMode()) {
				log(
					colors.dim(
						"This project is on a paid plan — free apps aren't available, so this app will use your paid tier.",
					),
				);
			}
			return undefined;
		}
		return "FREE";
	}

	if (isJsonMode() || shouldSkipConfirmation()) return undefined;

	// Free-tier subscriptions get an extra upsell step: continue with FREE,
	// or upgrade to a paid plan inline (checkout → confirmation) before the
	// deploy proceeds. This matches the dashboard's planned upsell on the
	// `applications/new` page so both flows offer the same path.
	let createOptions: any;
	try {
		createOptions = await client.application.getCreateOptions.query();
	} catch {
		createOptions = null;
	}

	if (createOptions && createOptions.isPaid === false) {
		const upgraded = await promptFreeTierUpsell(client, createOptions);
		if (upgraded) return upgraded;
	}

	const choices = await getAppPlanChoices(client, createOptions);
	if (choices.length === 0) return undefined;

	return select<AppPlan>("Application hosting plan:", choices);
}

/**
 * Free-tier upsell: shown when the project's subscription is `free` (i.e.
 * `isPaid === false`). User picks one of:
 *   - "Continue with Free"           → returns "FREE", deploy continues on free
 *   - "Upgrade to Shared and deploy" → runs inline billing upgrade, returns SHARED on success
 *   - "Upgrade to Dedicated …"       → same, returns DEDICATED on success
 *
 * Returns `undefined` when the user picks "Continue with Free" (so the
 * caller falls through to the existing tier picker which will return FREE)
 * OR when the upgrade is cancelled/fails (caller should NOT proceed in that
 * case — `promptFreeTierUpsell` throws `InvalidArgumentError` on cancel).
 */
async function promptFreeTierUpsell(
	client: any,
	createOptions: any,
): Promise<AppPlan | undefined> {
	const catalog = await fetchCatalogSafely(client);
	const planByKey = new Map<string, { priceHalalas?: number }>();
	if (catalog) {
		for (const p of catalog.plans ?? []) {
			const key = (p?.planKey || p?.key) as string | undefined;
			if (key) planByKey.set(key, p);
		}
	}

	const sharedPrice = formatPlanPrice(planByKey.get("shared")?.priceHalalas);
	const dedicatedPrice = formatPlanPrice(
		planByKey.get("dedicated_small")?.priceHalalas,
	);

	const choice = await select<"free" | "shared" | "dedicated_small">(
		"You're on the Free plan. How do you want to deploy?",
		[
			{ name: "Continue with Free (no upgrade)", value: "free" },
			{
				name: `Upgrade to Shared and deploy${sharedPrice ? ` (${sharedPrice})` : ""}`,
				value: "shared",
			},
			{
				name: `Upgrade to Dedicated Small and deploy${dedicatedPrice ? ` (${dedicatedPrice})` : ""}`,
				value: "dedicated_small",
			},
		],
	);

	if (choice === "free") {
		return undefined;
	}

	const upgradeOk = await runInlineUpgrade(client, choice);
	if (!upgradeOk) {
		// User abandoned checkout, payment failed, or polling timed out.
		// Abort the deploy so we don't silently land them on FREE after
		// they explicitly asked to upgrade.
		throw new InvalidArgumentError(
			`Deploy cancelled — the ${choice} upgrade did not complete. Re-run \`tarout deploy\` once payment is confirmed, or run \`tarout billing wait <orderId> --timeout 600\` to resume polling.`,
		);
	}

	return choice === "shared" ? "SHARED" : "DEDICATED";
}

async function fetchCatalogSafely(client: any): Promise<{
	plans?: Array<{ planKey?: string; key?: string; priceHalalas?: number }>;
} | null> {
	try {
		return await client.subscription.getCatalog.query();
	} catch {
		return null;
	}
}

export function formatPlanPrice(priceHalalas: number | undefined): string {
	if (!priceHalalas || priceHalalas <= 0) return "";
	return `${(priceHalalas / 100).toFixed(2)} SAR/mo`;
}

/**
 * Inline plan upgrade: `subscription.changePlan` → if `applied`, return
 * true immediately; if `paymentUrl + orderId`, open the browser and poll
 * `pollCheckoutUntilTerminal` until PAID / FAILED / EXPIRED / timeout.
 *
 * Returns true only on PAID or applied-immediately. False (or throws via
 * the caller's InvalidArgumentError) means the upgrade did not complete
 * and the deploy should stop.
 */
export async function runInlineUpgrade(
	client: any,
	planKey: string,
): Promise<boolean> {
	// Interactive-only path (callers short-circuit to NEEDS_UPGRADE in JSON
	// mode). Delegate to the shared billing engine so the changePlan → branch →
	// poll behavior is identical to `tarout billing upgrade`.
	const _changing = startSpinner(`Switching to plan "${planKey}"...`);
	const result = await performBillingChange(client, {
		kind: "plan",
		planKey,
		wait: true,
		timeoutMs: 600_000,
		openBrowser: paymentBrowserOpener(),
		onCheckoutOpened: ({ orderId, paymentUrl }) => {
			log("");
			log("Open this URL to complete payment:");
			log(`  ${colors.cyan(paymentUrl)}`);
			log(`Order ID: ${colors.dim(orderId)}`);
		},
	});

	if (result.status === "applied" || result.status === "paid") {
		succeedSpinner("Plan applied.");
		return true;
	}

	failSpinner(
		result.status === "deferred"
			? "Plan change did not require an immediate payment."
			: result.status === "pending_timeout"
				? "Payment still pending after 10 minutes."
				: `Payment ${result.status}.`,
	);

	if (result.failureReason) log(colors.error(result.failureReason));
	if (result.orderId) {
		log(
			colors.dim(
				`Resume later with: tarout billing wait ${result.orderId.slice(0, 8)} --timeout 600`,
			),
		);
	}

	return false;
}

async function getCurrentPlanQuantitySafely(client: any): Promise<number> {
	try {
		const sub = await client.subscription.getCurrent.query();
		const q = Number(sub?.planQuantity);
		return Number.isFinite(q) && q > 0 ? q : 1;
	} catch {
		return 1;
	}
}

// The project's current plan key (e.g. "free", "shared", "dedicated_small"),
// used to compute the "upgrade the plan" ladder (free → shared → dedicated_*).
// A null subscription means the project is still on the implicit free tier.
// Never throws — a failed lookup yields undefined and callers fall back to the
// requested-plan heuristic.
async function getCurrentPlanKeySafely(
	client: any,
): Promise<string | undefined> {
	try {
		const sub = await client.subscription.getCurrent.query();
		return sub?.planKey ?? "free";
	} catch {
		return undefined;
	}
}

/**
 * Inline targeted remedy — the "add just the missing resource" counterpart to
 * {@link runInlineUpgrade}: buy a single resource addon, or bump the
 * quantity-aware plan by one app slot. `setPlanQuantity` is absolute, so the
 * quantity-bump path reads the current quantity and adds one. Returns true only
 * when the change applied immediately or the checkout was paid.
 */
export async function runInlineTargetedRemedy(
	client: any,
	remedy: EntitlementRemedy,
): Promise<boolean> {
	let input: PerformBillingChangeInput;
	let label: string;
	if (remedy.kind === "addon") {
		input = { kind: "addon", addonKey: remedy.targetKey, quantity: 1 };
		label = remedy.targetName ?? remedy.targetKey;
	} else {
		const next = (await getCurrentPlanQuantitySafely(client)) + 1;
		input = {
			kind: "plan_quantity",
			planKey: remedy.targetKey,
			quantity: next,
		};
		label = `${remedy.targetName ?? remedy.targetKey} ×${next}`;
	}

	const _spinner = startSpinner(`Adding ${label}...`);
	const result = await performBillingChange(client, {
		...input,
		wait: true,
		timeoutMs: 600_000,
		openBrowser: paymentBrowserOpener(),
		onCheckoutOpened: ({ orderId, paymentUrl }) => {
			log("");
			log("Open this URL to complete payment:");
			log(`  ${colors.cyan(paymentUrl)}`);
			log(`Order ID: ${colors.dim(orderId)}`);
		},
	});

	if (result.status === "applied" || result.status === "paid") {
		succeedSpinner(`${label} added.`);
		return true;
	}

	failSpinner(
		result.status === "deferred"
			? "Change did not require an immediate payment."
			: result.status === "pending_timeout"
				? "Payment still pending after 10 minutes."
				: `Payment ${result.status}.`,
	);
	if (result.failureReason) log(colors.error(result.failureReason));
	if (result.orderId) {
		log(
			colors.dim(
				`Resume later with: tarout billing wait ${result.orderId.slice(0, 8)} --timeout 600`,
			),
		);
	}
	return false;
}

/**
 * Entitlement-gate chooser. When a FORBIDDEN entitlement error can be cleared
 * by buying a single resource (a db / storage / domain addon, or one more app
 * slot on the quantity-aware plan), offer two paths — add just that resource,
 * or upgrade the whole plan — and apply the chosen one inline. When the only
 * remedy is a plan change (free-tier slot caps, dedicated host) there is no
 * cheaper targeted option, so fall straight through to the plan-upgrade picker.
 *
 * Interactive-only: callers short-circuit to `emitNeedsUpgrade` in JSON / agent
 * mode before reaching here. Returns true when a billing change applied or was
 * paid (caller should retry), false on cancel or non-completion.
 */
export async function promptEntitlementRemedy(
	client: any,
	err: unknown,
	requestedPlan?: string,
): Promise<boolean> {
	const [catalog, currentPlanKey, currentSharedQuantity] = await Promise.all([
		fetchCatalogSafely(client) as Promise<Catalog | null>,
		getCurrentPlanKeySafely(client),
		getCurrentPlanQuantitySafely(client),
	]);
	const failedKey =
		extractEntitlementKeyFromError(err) ?? inferAppSlotKey(err, currentPlanKey);
	const remedy = resolveEntitlementRemedy(failedKey, catalog, {
		requestedPlan,
		currentPlanKey,
		currentSharedQuantity,
	});

	// No cheaper targeted action — only a full plan change unlocks these.
	if (remedy.kind === "plan") {
		return promptUpgradeFromEntitlementError(
			client,
			err,
			requestedPlan,
			currentPlanKey,
		);
	}

	const price =
		remedy.priceHalalas !== undefined
			? ` (${formatPlanPrice(remedy.priceHalalas)})`
			: "";
	// Name the upgrade target (free → Starter, shared → Pro Small, …) so the
	// choice reads as a concrete tier change rather than a vague "upgrade".
	const upgradePlanKey = upgradeTargetPlan({ currentPlanKey, requestedPlan });
	const upgradePlanDef = (catalog?.plans ?? []).find(
		(p) => (p.planKey ?? p.key) === upgradePlanKey,
	);
	const upgradeLabel = `Upgrade to ${upgradePlanDef?.name ?? upgradePlanKey}`;

	// A database-slot gate is satisfied by ANY tier — offer the whole menu so the
	// user picks the tier they want (cheapest first) instead of one default.
	const dbTiers =
		remedy.kind === "addon" &&
			(remedy.failedKey?.startsWith("db.") ||
				remedy.targetKey?.startsWith("db."))
			? databaseTierChoices(catalog, currentPlanKey)
			: [];

	log("");
	log(colors.warn("That resource isn't included in your current plan."));
	log("");

	const UPGRADE = "__upgrade__";
	const TARGETED = "__targeted__";
	const CANCEL = "__cancel__";

	if (dbTiers.length > 0) {
		// One choice per database tier (+ upgrade + cancel). "upgrade the plan" is
		// listed first as the highlighted default, then tiers cheapest-first.
		const tierChoices = dbTiers.map((tier) => ({
			name: dbTierBuyOption(tier).label,
			value: tier.addonKey,
		}));
		const choice = await select<string>(
			"How would you like to add a database?",
			[
				{ name: upgradeLabel, value: UPGRADE },
				...tierChoices,
				{ name: "Cancel", value: CANCEL },
			],
			{
				field: "entitlement_remedy",
				flag: "--plan <key> (upgrade) | tarout billing addon:buy <db.tier> (addon)",
				context: {
					failedEntitlementKey: failedKey,
					remedyKind: remedy.kind,
					upgradePlanKey,
					databaseTiers: dbTiers.map((t) => ({
						addonKey: t.addonKey,
						command: t.command,
					})),
				},
			},
		);
		if (choice === CANCEL) return false;
		if (choice === UPGRADE) {
			return promptUpgradeFromEntitlementError(
				client,
				err,
				requestedPlan,
				currentPlanKey,
			);
		}
		const picked = dbTiers.find((t) => t.addonKey === choice);
		return runInlineTargetedRemedy(client, {
			...remedy,
			targetKey: picked?.addonKey ?? choice,
			targetName: picked?.name,
			priceHalalas: picked?.priceHalalas,
			command: picked?.command ?? remedy.command,
		});
	}

	const targetedLabel =
		remedy.kind === "plan_quantity"
			? `Add one more app slot${price}`
			: `Add just the ${remedy.targetName ?? remedy.targetKey}${price}`;
	// "Upgrade the plan" is listed first so it is the highlighted default.
	const choice = await select<string>(
		"How would you like to add it?",
		[
			{ name: upgradeLabel, value: UPGRADE },
			{ name: targetedLabel, value: TARGETED },
			{ name: "Cancel", value: CANCEL },
		],
		{
			field: "entitlement_remedy",
			flag: "--plan <key> (upgrade) | tarout billing addon:buy <key> (addon)",
			context: {
				failedEntitlementKey: failedKey,
				remedyKind: remedy.kind,
				targetKey: remedy.targetKey,
				command: remedy.command,
				upgradePlanKey,
			},
		},
	);

	if (choice === CANCEL) return false;
	if (choice === UPGRADE) {
		return promptUpgradeFromEntitlementError(
			client,
			err,
			requestedPlan,
			currentPlanKey,
		);
	}
	return runInlineTargetedRemedy(client, remedy);
}

async function getAppPlanChoices(
	client: any,
	preloadedOptions?: any,
): Promise<Array<{ name: string; value: AppPlan }>> {
	try {
		const options =
			preloadedOptions ?? (await client.application.getCreateOptions.query());
		const tiers = Array.isArray(options?.tiers) ? options.tiers : [];
		const defaultTier = options?.defaultTier as AppPlan | null | undefined;
		const availableChoices = tiers
			.filter((tier: any) => tier && Number(tier.available ?? 0) > 0)
			.map((tier: any) => ({
				name: formatAppPlanChoice(tier.tier, tier, tier.tier === defaultTier),
				value: tier.tier as AppPlan,
			}));

		if (defaultTier) {
			availableChoices.sort(
				(
					a: { name: string; value: AppPlan },
					b: { name: string; value: AppPlan },
				) => {
					if (a.value === defaultTier) return -1;
					if (b.value === defaultTier) return 1;
					return 0;
				},
			);
		}

		return availableChoices;
	} catch {
		return [
			{ name: "Free app", value: "FREE" },
			{ name: "Shared app", value: "SHARED" },
			{ name: "Dedicated app", value: "DEDICATED" },
		];
	}
}

function formatAppPlanChoice(
	plan: AppPlan,
	tier: { available?: number; total?: number },
	isDefault: boolean,
): string {
	const label =
		plan === "FREE"
			? "Free app"
			: plan === "SHARED"
				? "Shared app"
				: "Dedicated app";
	const availability =
		typeof tier.available === "number" && typeof tier.total === "number"
			? ` ${colors.dim(`(${tier.available}/${tier.total} slots available)`)}`
			: "";
	const suffix = isDefault ? ` ${colors.dim("recommended")}` : "";
	return `${label}${availability}${suffix}`;
}

function normalizeAppPlan(value: string | undefined): AppPlan | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toUpperCase();
	if (
		normalized === "FREE" ||
		normalized === "SHARED" ||
		normalized === "DEDICATED"
	) {
		return normalized;
	}

	throw new InvalidArgumentError(
		'Invalid app plan. Use "free", "shared", or "dedicated".',
	);
}

// Recognizes the structured FORBIDDEN reasons raised by `application.create`
// in `src/server/api/routers/application.ts` (entitlement caps,
// "no active subscription", "FREE_NOT_ALLOWED_ON_PAID_PLAN", etc.) so the
// dashboard and CLI surface the same upgrade signal.
export function isEntitlementError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	// tRPC v10 wraps server `TRPCError` into `TRPCClientError`, putting the
	// real code on `.data.code`. Accept either shape.
	const e = err as {
		code?: string;
		message?: string;
		data?: { code?: string };
	};
	const code = e.code ?? e.data?.code;
	if (code !== "FORBIDDEN") return false;
	const msg = (e.message ?? "").toLowerCase();
	return (
		msg.includes("plan limit reached") ||
		msg.includes("entitlement") ||
		msg.includes("upgrade to add more") ||
		msg.includes("active subscription") ||
		msg.includes("free_not_allowed_on_paid_plan")
	);
}

// Best-effort upgrade suggestion when the entitlement gate rejects the
// requested plan. Returns the next tier so an agent has something concrete
// to ask for: "free" → "shared" → "dedicated_small".
export function inferSuggestedPlan(requested?: string): string {
	return nextPlanForRequested(requested);
}

// Short human labels for entitlement keys used in the plan-includes summary.
// Mirrors the stable set in `src/server/constants/billing-pricing.ts`
// `ENTITLEMENT_KEYS`. If a new key is added server-side without an entry
// here, we fall back to the raw key — degraded but not broken.
const ENTITLEMENT_LABELS: Record<string, string> = {
	"app.free.slots": "Free app slot",
	"app.shared.slots": "Starter app slot",
	"app.dedicated.slots": "Dedicated app slot",
	"host.small.slots": "Small Pro host",
	"host.medium.slots": "Medium Pro host",
	"host.large.slots": "Large Pro host",
	"db.free.slots": "Free database",
	"db.basic.slots": "Basic database",
	"db.plus.slots": "Plus database",
	"db.starter.slots": "Starter database",
	"db.standard.slots": "Standard database",
	"db.pro.slots": "Pro database",
	"storage.free.slots": "Free storage bucket",
	"storage.starter.slots": "Starter storage bucket",
	"storage.standard.slots": "Standard storage bucket",
	"storage.pro.slots": "Pro storage bucket",
	"domain.slots": "Custom domain",
	"email_service.slots": "Email service",
	"cloud_server.cpu.slots": "CPU cloud server",
	"cloud_server.gpu.slots": "GPU cloud server",
	"feature.custom_domain": "Custom domains feature",
};

function humanizeGrant(g: {
	entitlementKey: string;
	quantity: number;
}): string {
	const label = ENTITLEMENT_LABELS[g.entitlementKey] ?? g.entitlementKey;
	if (g.entitlementKey.startsWith("feature.")) return label;
	return g.quantity > 1
		? `${g.quantity}× ${label}s`
		: `${g.quantity}× ${label}`;
}

function summarizePlanGrants(plan: {
	grants?: Array<{ entitlementKey: string; quantity: number }>;
}): string {
	const grants = Array.isArray(plan?.grants) ? plan.grants : [];
	if (!grants.length) return "";
	return grants.map(humanizeGrant).join(" · ");
}

// Parses the failed entitlement key from a server-side `assertEntitlement`
// message of the form `Plan limit reached for <key>: <used>/<limit>.`.
// Used to mark the matching plan as "recommended" in the upgrade picker
// and surface it on JSON-mode output for agents.
export function extractEntitlementKeyFromError(
	err: unknown,
): string | undefined {
	const msg = err instanceof Error ? err.message : "";
	const m = msg.match(/Plan limit reached for ([\w.]+)/i);
	return m?.[1];
}

/**
 * Fallback app-slot key for the LEGACY keyless gate message
 * ("No app slots available on your current plan.") that older servers still
 * send. Newer servers name the key directly (`Plan limit reached for
 * app.<tier>.slots`), which {@link extractEntitlementKeyFromError} parses — so
 * this only kicks in when that returns nothing, deriving the tier from the
 * project's current plan family. Returns undefined when the error isn't the
 * app-slot gate.
 */
export function inferAppSlotKey(
	err: unknown,
	currentPlanKey?: string,
): string | undefined {
	const msg = (err instanceof Error ? err.message : "").toLowerCase();
	if (!msg.includes("no app slots available")) return undefined;
	const family = planFamily(currentPlanKey);
	if (family === "SHARED") return "app.shared.slots";
	if (family === "DEDICATED") return "app.dedicated.slots";
	return "app.free.slots";
}

/**
 * Emit the structured NEEDS_UPGRADE envelope for an entitlement gate. When a
 * cheaper targeted action exists (buy a single addon, or add one app slot), the
 * envelope carries BOTH that option AND the full plan upgrade in an `options`
 * array — so the agent presents the choice to the human instead of committing
 * to one on its own. Plan-only gates (free-tier caps, dedicated host) carry the
 * single upgrade option. Pairs with ExitCode.PERMISSION_DENIED at the call site.
 */
export interface RemedyOption {
	action: "buy_addon" | "add_app_slot" | "upgrade_plan" | "reuse_app";
	label: string;
	command: string;
}

/** Max per-app reuse options listed before falling back to `tarout apps list`. */
const MAX_REUSE_OPTIONS = 5;

/** A managed-database tier the user can pick, with its catalog price. */
interface DbTierChoice {
	addonKey: string;
	name: string;
	priceHalalas?: number;
	command: string;
}

/**
 * The full set of managed-database tiers the project can buy — cheapest first,
 * with catalog names + prices — so a "no database slot" gate lets the user pick
 * ANY tier (Starter / Standard / Pro), not just the plan default. Returns []
 * when the plan family isn't known to be paid (the caller falls back to the
 * single generic db-addon option).
 */
export function databaseTierChoices(
	catalog: Catalog | null,
	currentPlanKey: string | undefined,
): DbTierChoice[] {
	const addons = catalog?.addons ?? [];
	return purchasableDbAddonKeys(currentPlanKey)
		.map((addonKey) => {
			const def = addons.find((a) => (a.addonKey ?? a.key) === addonKey);
			return {
				addonKey,
				name: def?.name ?? addonKey,
				priceHalalas: def?.priceHalalas,
				command: `tarout billing addon:buy ${addonKey} --wait`,
			};
		})
		.sort(
			(a, b) =>
				(a.priceHalalas ?? Number.MAX_SAFE_INTEGER) -
				(b.priceHalalas ?? Number.MAX_SAFE_INTEGER),
		);
}

/** A DB tier as a buy `RemedyOption`, price shown in the label when known. */
function dbTierBuyOption(tier: DbTierChoice): RemedyOption {
	const price =
		tier.priceHalalas !== undefined
			? ` (${formatPlanPrice(tier.priceHalalas)})`
			: "";
	return {
		action: "buy_addon",
		label: `Add a ${tier.name}${price}`,
		command: tier.command,
	};
}

/**
 * The list of concrete actions that clear an entitlement gate. A targeted
 * remedy (addon / app-slot) is paired with the full plan upgrade so the caller
 * can present BOTH and let the human choose; a plan-only remedy yields the
 * single upgrade action. For an APP-slot gate, the project's existing apps in
 * the current environment are also offered as `reuse_app` options — reusing
 * one avoids any charge.
 */
export function buildRemedyOptions(
	remedy: EntitlementRemedy,
	requestedPlan: string | undefined,
	catalog: Catalog | null,
	currentPlanKey?: string,
	existingApps?: Array<{ id: string; name: string }>,
): RemedyOption[] {
	const options: RemedyOption[] = [];

	if (remedy.kind === "addon" || remedy.kind === "plan_quantity") {
		// The "upgrade the plan" alternative follows the current-plan ladder
		// (free → shared, shared → dedicated_small, …) when we know the project's
		// plan; otherwise it falls back to the requested-plan heuristic.
		const upgradePlan = upgradeTargetPlan({ currentPlanKey, requestedPlan });
		const planDef = (catalog?.plans ?? []).find(
			(p) => (p.planKey ?? p.key) === upgradePlan,
		);

		// A database-slot gate is satisfied by ANY tier — present the full menu
		// (Starter / Standard / Pro, cheapest first, priced) so the user chooses
		// the tier they want instead of being pushed the plan default. Other
		// addon gates (storage, domain, …) keep the single targeted option.
		const dbTiers =
			remedy.kind === "addon" &&
			(remedy.failedKey?.startsWith("db.") ||
				remedy.targetKey?.startsWith("db."))
				? databaseTierChoices(catalog, currentPlanKey)
				: [];
		if (dbTiers.length > 0) {
			for (const tier of dbTiers) options.push(dbTierBuyOption(tier));
		} else {
			options.push({
				action: remedy.kind === "addon" ? "buy_addon" : "add_app_slot",
				label:
					remedy.kind === "addon"
						? `Buy just the ${remedy.targetName ?? remedy.targetKey}`
						: "Add one more app slot",
				command: remedy.command,
			});
		}
		options.push({
			action: "upgrade_plan",
			label: `Upgrade to ${planDef?.name ?? upgradePlan}`,
			command: `tarout billing upgrade ${upgradePlan} --wait`,
		});
	} else {
		options.push({
			action: "upgrade_plan",
			label: `Upgrade to ${remedy.targetName ?? remedy.targetKey}`,
			command: remedy.command,
		});
	}

	// App-slot gate → reusing an existing app is the no-charge alternative. List
	// the project's apps (current environment) as ready-to-run options (capped;
	// the rest via `apps list`).
	if (remedy.failedKey?.startsWith("app.") && existingApps?.length) {
		for (const app of existingApps.slice(0, MAX_REUSE_OPTIONS)) {
			options.push({
				action: "reuse_app",
				label: `Reuse "${app.name}"`,
				command: `tarout up --app ${app.id}`,
			});
		}
		if (existingApps.length > MAX_REUSE_OPTIONS) {
			options.push({
				action: "reuse_app",
				label: `…and ${existingApps.length - MAX_REUSE_OPTIONS} more existing app(s)`,
				command: "tarout apps list",
			});
		}
	}

	return options;
}

/**
 * Agent-facing entitlement guidance derived from the options actually offered.
 * This deliberately avoids naming retired actions (for example Starter plan
 * quantity changes) when they are not present in the authoritative option list.
 */
export function buildNeedsUpgradeHint(
	remedy: EntitlementRemedy,
	options: RemedyOption[],
	retryCommand: string,
): string {
	const context = remedy.hint.trim();
	const prefix = context ? `${context} ` : "";
	const hasReuse = options.some((o) => o.action === "reuse_app");
	const billingActions = [
		...new Set(
			options
				.filter((o) => o.action !== "reuse_app")
				.map((o) => o.action),
		),
	];

	if (options.length > 1) {
		return `${prefix}Present the available options to the user and let them choose; do not choose for them. Billing options (${billingActions.join(" / ")}) open the payment page and wait until confirmed, then retry: ${retryCommand}.${hasReuse ? " reuse_app options deploy to an existing app instead (no charge)." : ""}`;
	}

	return `${prefix}The billing command opens the payment page and waits until confirmed, then retry: ${retryCommand}.`;
}

/** Map the project's apps (current environment) to `{id,name}` for reuse options. Best-effort: [] on error. */
async function listAppsSafely(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
): Promise<Array<{ id: string; name: string }>> {
	try {
		const apps: AppSummary[] =
			await client.application.allByOrganization.query();
		return (apps ?? []).map((a) => ({ id: a.applicationId, name: a.name }));
	} catch {
		return [];
	}
}

export async function emitNeedsUpgrade(
	client: any,
	err: unknown,
	requestedPlan: string | undefined,
	retryCommand: string,
): Promise<void> {
	const message = err instanceof Error ? err.message : "Plan upgrade required";
	const [catalog, currentPlanKey, existingApps, currentSharedQuantity] =
		await Promise.all([
			fetchCatalogSafely(client) as Promise<Catalog | null>,
			getCurrentPlanKeySafely(client),
			listAppsSafely(client),
			getCurrentPlanQuantitySafely(client),
		]);
	// Newer servers name the key in the message; older ones send a keyless
	// app-slot gate, so fall back to inferring it from the project's plan family.
	const failedKey =
		extractEntitlementKeyFromError(err) ?? inferAppSlotKey(err, currentPlanKey);
	const remedy = resolveEntitlementRemedy(failedKey, catalog, {
		requestedPlan,
		currentPlanKey,
		currentSharedQuantity,
	});
	const options = buildRemedyOptions(
		remedy,
		requestedPlan,
		catalog,
		currentPlanKey,
		existingApps,
	);

	const hint = buildNeedsUpgradeHint(remedy, options, retryCommand);

	// For a database gate the primary/back-compat suggestion is the CHEAPEST
	// tier (the first buy option), never the plan default — so an agent that
	// reads only `nextCommand` still proposes the cheap tier. `options` remains
	// the authoritative full menu.
	const isDbGate =
		remedy.kind === "addon" &&
		(remedy.failedKey?.startsWith("db.") ||
			remedy.targetKey?.startsWith("db."));
	const cheapestBuy = isDbGate
		? options.find((o) => o.action === "buy_addon")
		: undefined;
	const cheapestKey = cheapestBuy?.command.match(/addon:buy\s+(\S+)/)?.[1];

	outputError("NEEDS_UPGRADE", message, {
		failedEntitlementKey: failedKey,
		remedyKind: remedy.kind,
		// `suggestedPlan`/`nextCommand` retained for back-compat (the recommended
		// targeted action); `options` is the authoritative choice list.
		suggestedPlan: cheapestKey ?? remedy.targetKey,
		suggestedTarget: cheapestKey ?? remedy.targetKey,
		nextCommand: cheapestBuy?.command ?? remedy.command,
		options,
		hint,
		permissionHint: AGENT_BILLING_PERMISSION_HINT,
	});
}

// Best-effort lookup of the free-tier databases already holding the single
// project-wide `db.free.slots` reservation, so the deploy error can name what's
// blocking instead of leaving the user to hunt for it. Never throws — a failed
// lookup just yields an empty list and a slightly less specific message.
// Note: `allByOrganization` is scoped to the active environment, so a free DB
// living in another environment won't appear here; that's surfaced in the hint.
async function listFreeDatabasesSafely(
	client: any,
): Promise<Array<{ kind: "postgres" | "mysql"; id: string; name: string }>> {
	try {
		const [pgRows, myRows] = await Promise.all([
			client.postgres.allByOrganization.query().catch(() => []),
			client.mysql.allByOrganization.query().catch(() => []),
		]);
		const out: Array<{ kind: "postgres" | "mysql"; id: string; name: string }> =
			[];
		for (const r of (pgRows ?? []) as any[]) {
			if ((r?.plan ?? "FREE") === "FREE" && r?.postgresId) {
				out.push({ kind: "postgres", id: r.postgresId, name: r.name });
			}
		}
		for (const r of (myRows ?? []) as any[]) {
			if ((r?.plan ?? "FREE") === "FREE" && r?.mysqlId) {
				out.push({ kind: "mysql", id: r.mysqlId, name: r.name });
			}
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Explain an exhausted free-tier resource slot (`db.free.slots` /
 * `storage.free.slots`). The free plan grants exactly ONE database and ONE
 * storage bucket for the whole project (Postgres + MySQL combined, across
 * every environment), so the fix is almost never "buy an addon" — it's reuse
 * the existing one, delete it, or upgrade. Name the resource holding the slot
 * and list those three concrete paths.
 */
async function explainFreeResourceSlotExhaustion(
	client: any,
	failedKey: string,
): Promise<void> {
	const isDb = failedKey === "db.free.slots";
	const resource = isDb ? "database" : "storage bucket";
	log("");
	log(
		colors.warn(
			`The free plan includes one ${resource} for this project (across all its environments).`,
		),
	);

	if (isDb) {
		const existing = await listFreeDatabasesSafely(client);
		if (existing.length > 0) {
			log("You already have:");
			for (const d of existing) {
				log(`  • ${d.name} ${colors.dim(`(${d.kind} · ${d.id.slice(0, 8)})`)}`);
			}
		} else {
			log(
				colors.dim(
					"Your existing free database may be in another environment — run `tarout db list`.",
				),
			);
		}
	}

	log("");
	log("To continue, pick one:");
	if (isDb) {
		log(`  • Reuse it:  ${colors.cyan("tarout deploy --reuse-database auto")}`);
		log(`  • Delete it: ${colors.cyan("tarout db delete <id>")}`);
	}
	log(`  • Upgrade:   ${colors.cyan("tarout billing upgrade shared --wait")}`);
	log("");
}

/**
 * Interactive plan picker shown when the deploy flow hits a FORBIDDEN
 * entitlement gate. Lists each upgrade-worthy plan with name, price, and
 * a human-readable summary of included entitlements, then delegates to
 * `runInlineUpgrade` for the actual `changePlan` + checkout poll.
 *
 * Returns true only if the upgrade reached PAID / applied-immediately.
 * False means the user cancelled, the catalog was empty, or the
 * checkout did not complete — caller should fall back to the static
 * NEEDS_UPGRADE error.
 */
export async function promptUpgradeFromEntitlementError(
	client: any,
	err: unknown,
	requestedPlan?: string,
	currentPlanKey?: string,
): Promise<boolean> {
	const catalog = await fetchCatalogSafely(client);
	const allPlans: any[] = catalog?.plans ?? [];

	// Drop "free" (nothing to upgrade *to*) and zero-priced plans.
	const upgradeable = allPlans.filter(
		(p) => (p.planKey || p.key) !== "free" && (p.priceHalalas ?? 0) > 0,
	);

	if (!upgradeable.length) {
		return false;
	}

	// Recommend the next tier up from the project's current plan (free → Starter,
	// shared → Pro Small, …). Only when that target isn't an upgradeable plan do
	// we fall back to a plan whose grants cover the failed entitlement key.
	const failedKey = extractEntitlementKeyFromError(err);
	const ladderKey = upgradeTargetPlan({ currentPlanKey, requestedPlan });
	const ladderPlan = upgradeable.find(
		(p) => (p.planKey || p.key) === ladderKey,
	);
	const matchingPlan = failedKey
		? upgradeable.find((p) =>
				p.grants?.some((g: any) => g.entitlementKey === failedKey),
			)
		: undefined;
	const recommendedKey: string | undefined = ladderPlan
		? ladderKey
		: matchingPlan
			? matchingPlan.planKey || matchingPlan.key
			: inferSuggestedPlan(requestedPlan);

	// Details block printed before the selector so users can read full
	// price + includes lines (inquirer's list collapses each choice to
	// a single line).
	log("");
	log(colors.bold("Available upgrade plans:"));
	log("");
	for (const p of upgradeable) {
		const key = p.planKey || p.key;
		const isRec = key === recommendedKey;
		const price = formatPlanPrice(p.priceHalalas) || "Free";
		const includes = summarizePlanGrants(p);
		const header = `  ${colors.cyan(p.name || key)}  ${colors.dim(`(${key})`)}  ${colors.bold(price)}${isRec ? `  ${colors.success("← recommended")}` : ""}`;
		log(header);
		if (p.description) log(`    ${colors.dim(p.description)}`);
		if (includes) log(`    Includes: ${includes}`);
		if (p.quantityAware) {
			log(
				`    ${colors.dim(`Quantity-aware (${p.minQuantity}–${p.maxQuantity} units)`)}`,
			);
		}
		log("");
	}

	// Surface the recommended plan at the top of the selector.
	const choices = upgradeable
		.slice()
		.sort((a, b) => {
			if ((a.planKey || a.key) === recommendedKey) return -1;
			if ((b.planKey || b.key) === recommendedKey) return 1;
			return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
		})
		.map((p) => {
			const key = (p.planKey || p.key) as string;
			const price = formatPlanPrice(p.priceHalalas);
			const tag = key === recommendedKey ? " — recommended" : "";
			return {
				name: `${p.name || key} ${price ? `(${price})` : ""}${tag}`,
				value: key,
			};
		});

	choices.push({
		name: "Cancel — exit without upgrading",
		value: "__cancel__",
	});

	const picked = await select<string>("Select a plan to upgrade to:", choices);

	if (picked === "__cancel__") return false;

	return runInlineUpgrade(client, picked);
}

// Mirrors the dashboard's "Advanced" section in
// `src/pages/dashboard/applications/new.tsx`: empty strings are collapsed so
// the server-side framework detector still wins when a flag is not provided.
export function buildConfigFromOptions(
	options: DeployOptions,
): Record<string, string> | undefined {
	const fields: Array<[keyof DeployOptions, string]> = [
		["frameworkPreset", "frameworkPreset"],
		["rootDirectory", "rootDirectory"],
		["installCommand", "installCommand"],
		["buildCommand", "buildCommand"],
		["outputDirectory", "outputDirectory"],
		["startCommand", "startCommand"],
	];

	const config: Record<string, string> = {};
	for (const [source, target] of fields) {
		const raw = options[source];
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		config[target] = trimmed;
	}

	return Object.keys(config).length > 0 ? config : undefined;
}

async function resolveSourcePreference(
	options: DeployOptions,
	inspection: ProjectInspection,
): Promise<SourcePreference> {
	const explicitSource = normalizeSourcePreference(options.source);
	if (explicitSource !== "auto") return explicitSource;
	if (!inspection.git.hasGit || isJsonMode() || shouldSkipConfirmation()) {
		return "auto";
	}

	const label = inspection.git.provider
		? `${inspection.git.provider} Git repository detected. Deployment source:`
		: "Git repository detected. Deployment source:";
	const choices: Array<{ name: string; value: SourcePreference }> = [
		{
			name: "Upload this folder for this deploy (pushes will not deploy)",
			value: "upload",
		},
		{
			name: "Use an app source already connected in Tarout",
			value: "configured",
		},
		{
			name: "Open Tarout Git provider setup in the browser, then rerun deploy",
			value: "connect",
		},
	];
	// The first choice is the default. For a GitHub repo that is the repo
	// itself: picking upload here is an explicit choice, which also switches
	// off the automatic bind, so it must never be the one Enter selects.
	const github = inspection.git.githubRepo;
	if (github) {
		choices.unshift({
			name: `Deploy from GitHub (${github.owner}/${github.repository}), every push redeploys (recommended)`,
			value: "auto",
		});
	}
	return select<SourcePreference>(label, choices);
}

function normalizeSourcePreference(
	value: string | undefined,
): SourcePreference {
	if (!value) return "auto";
	const normalized = value.trim().toLowerCase();
	if (
		normalized === "auto" ||
		normalized === "upload" ||
		normalized === "configured" ||
		normalized === "connect"
	) {
		return normalized;
	}

	throw new InvalidArgumentError(
		'Invalid source choice. Use "auto", "upload", "configured", or "connect".',
	);
}

function resolveShouldUploadSource(
	target: DeploymentTarget,
	sourcePreference: SourcePreference,
): boolean {
	if (sourcePreference === "upload") return true;
	if (sourcePreference === "configured") {
		if (!target.hasConfiguredSource) {
			throw new InvalidArgumentError(
				'No configured Git/provider source exists for this app yet. Connect a Git provider first, or rerun with "--source upload" to deploy the current folder.',
			);
		}
		return false;
	}
	if (sourcePreference === "connect") {
		throw new InvalidArgumentError(
			'Connect a Git provider in Tarout first, then rerun with "--source configured" or "--source upload".',
		);
	}
	return target.shouldUploadSource;
}

async function openGitProviderSetup(): Promise<void> {
	const url = `${getApiUrl().replace(/\/+$/, "")}/dashboard/settings/git-providers`;

	if (isJsonMode()) {
		outputData({
			action: "connect_git_provider",
			url,
			next: 'After connecting GitHub or another Git provider, rerun "tarout deploy --source configured" or use "--source upload".',
		});
		return;
	}

	log("");
	log(`Opening Tarout Git provider setup: ${colors.cyan(url)}`);
	log(
		"Complete the GitHub or Git provider connection in the browser, then rerun deploy.",
	);
	log(
		`No GitHub account is required if you keep using ${colors.dim("--source upload")}.`,
	);
	await open(url);
}

/** True when the user explicitly asked for a DB/storage resource via flags. */
export function hasExplicitResourceRequest(options: DeployOptions): boolean {
	return Boolean(
		options.database ||
			options.storage ||
			options.reuseDatabase ||
			options.reuseStorage,
	);
}

/**
 * The DB kind to provision for a REUSED app: only what the flags explicitly
 * asked for. We deliberately do NOT fall back to project detection here — a
 * redeploy shouldn't silently spin up a database just because the source looks
 * like it uses one. (First-create still uses detection via resolveDatabaseChoice.)
 */
function explicitDatabaseKind(
	options: DeployOptions,
	inspection: ProjectInspection,
): DatabaseKind {
	if (options.skipDatabase) return "none";
	if (options.database) return normalizeDatabaseKind(options.database) ?? "none";
	if (options.reuseDatabase) {
		return inspection.database !== "none" ? inspection.database : "postgres";
	}
	return "none";
}

function explicitStorageRequested(options: DeployOptions): boolean {
	if (options.skipStorage) return false;
	return options.storage === true || Boolean(options.reuseStorage);
}

/**
 * `--database-size` in GB. Commands call this first, so a bad value or a size
 * for a database that will not be created stops before an app exists.
 */
export function resolveNewDatabaseSize(
	options: Pick<
		DeployOptions,
		"database" | "databaseSize" | "reuseDatabase" | "skipDatabase"
	>,
): number | undefined {
	const sizeGb = parseDatabaseSizeGb(options.databaseSize, "--database-size");
	if (sizeGb === undefined) return undefined;
	if (options.reuseDatabase) {
		throw new InvalidArgumentError(
			"--database-size is for a new database. To change an existing one, run `tarout db resize <db> --size <gb>`.",
		);
	}
	if (
		options.skipDatabase ||
		options.database?.trim().toLowerCase() === "none"
	) {
		throw new InvalidArgumentError(
			"--database-size needs a database, but this command was told not to create one.",
		);
	}
	return sizeGb;
}

export async function configureOptionalResources(
	client: any,
	profile: Profile,
	app: AppSummary,
	options: DeployOptions,
	inspection: ProjectInspection,
	opts?: { appReused?: boolean },
): Promise<void> {
	const appReused = opts?.appReused ?? false;
	const createdResources: string[] = [];

	// On a redeploy of an existing app act ONLY on explicit flags (and reuse the
	// existing resource rather than creating a duplicate). On first creation,
	// fall back to project detection as before.
	const database = appReused
		? explicitDatabaseKind(options, inspection)
		: await resolveDatabaseChoice(options, inspection);

	if (database !== "none") {
		const decision = await resolveDatabaseProvisioning(
			client,
			profile,
			app,
			database,
			options,
			{ preferExisting: appReused },
		);
		if (decision.action === "reuse") {
			await attachExistingDatabase(client, app, database, decision);
			if (options.databaseSize) {
				log(
					colors.warn(
						`${decision.name} already existed, so --database-size was not applied. Change it with: tarout db resize ${decision.name} --size ${options.databaseSize}`,
					),
				);
			}
			createdResources.push(
				`${formatDatabaseKind(database)} ${appReused ? "attached" : "reused"} — ${decision.name} (${decision.plan})`,
			);
		} else {
			await createAndAttachDatabase(client, profile, app, {
				kind: database,
				name: decision.name,
				plan: decision.plan,
				sizeGb: resolveNewDatabaseSize(options),
			});
			createdResources.push(
				`${formatDatabaseKind(database)} (${decision.plan})`,
			);
		}
	}

	const wantStorage = appReused
		? explicitStorageRequested(options)
		: await resolveStorageChoice(options, inspection);

	if (wantStorage) {
		try {
			const decision = await resolveStorageProvisioning(
				client,
				profile,
				app,
				options,
				{ preferExisting: appReused },
			);
			if (decision.action === "reuse") {
				await attachExistingStorage(client, app, decision);
				createdResources.push(
					`Storage ${appReused ? "attached" : "reused"} — ${decision.name} (${decision.plan})`,
				);
			} else {
				await createAndAttachStorage(client, app, {
					name: decision.name,
					plan: decision.plan,
				});
				createdResources.push(`Storage (${decision.plan})`);
			}
		} catch (err) {
			// File storage isn't on every plan (the Free tier has none). Rather than
			// abort the whole deploy, ask the user to continue without a bucket or
			// upgrade — storage is the optional part. Non-storage failures still throw.
			if (!isEntitlementError(err)) throw err;
			const outcome = await handleStorageEntitlementGate(
				client,
				err,
				profile,
				app,
				options,
			);
			if (outcome === "provisioned") {
				createdResources.push("Storage (provisioned after upgrade)");
			}
		}
	}

	if (createdResources.length > 0 && !isJsonMode()) {
		box("Provisioned Resources", createdResources);
		await warnAboutRuntimeOnlyVariables(client, app);
	}
}

/**
 * Say which of the app's variables the BUILD can see.
 *
 * Attaching a database or bucket injects DATABASE_URL, STORAGE_BUCKET and
 * friends — all runtime-only, because only public-prefixed keys are passed to
 * the builder. A build step that reads one of them (a Prisma config, a build
 * script validating its environment) gets nothing, and the resulting failure
 * reads as "the variable isn't set" when it very much is. Say so up front,
 * once, right after the variables appear.
 *
 * Best-effort: this is an explanatory note, so it must never fail a deploy.
 */
async function warnAboutRuntimeOnlyVariables(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	app: AppSummary,
): Promise<void> {
	try {
		const variables = await client.envVariable.list.query({
			applicationId: app.applicationId,
			includeValues: false,
		});
		const runtimeOnly = variables
			.filter((v: any) => v.buildTimeAvailable === false)
			.map((v: any) => v.key);
		if (runtimeOnly.length === 0) return;

		log("");
		log(
			colors.dim(
				`Runtime-only (injected at container start, not visible during the build): ${runtimeOnly.join(", ")}`,
			),
		);
		log(
			colors.dim(
				"If your build needs one of these, move that step to a release command instead.",
			),
		);
	} catch {
		// An explanatory note is not worth failing a deploy over.
	}
}

/**
 * A storage entitlement gate (e.g. the Free plan includes no object storage) is
 * NOT a hard deploy failure — file storage is the optional backend. Offer the
 * two real choices instead of aborting:
 *   - Continue without file storage (the deploy finishes; app runs DB-only).
 *   - Upgrade the plan, then provision + attach the bucket and continue.
 * Interactive shows an arrow-key picker; an agent (`--json`/`--yes`/no TTY) gets
 * a `needs_input` naming `--skip-storage` (continue) so its re-run completes.
 * Returns "skipped" (deploy continues without storage) or "provisioned".
 */
async function handleStorageEntitlementGate(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	err: unknown,
	profile: Profile,
	app: AppSummary,
	options: DeployOptions,
): Promise<"skipped" | "provisioned"> {
	if (!isJsonMode()) {
		log("");
		log(colors.warn("Your current plan doesn't include file storage."));
	}

	const CONTINUE = "__continue__";
	const UPGRADE = "__upgrade__";
	const CANCEL = "__cancel__";
	// `select` shows an arrow-key picker interactively, and emits a `needs_input`
	// (naming the flag) then exits in agent/--json mode — so the agent re-runs
	// with `--skip-storage` to continue, or upgrades and re-runs with `--storage`.
	const choice = await select<string>(
		"File storage isn't included in your plan. How do you want to proceed?",
		[
			{ name: "Continue without file storage", value: CONTINUE },
			{ name: "Upgrade your plan to add file storage", value: UPGRADE },
			{ name: "Cancel the deploy", value: CANCEL },
		],
		{
			field: "storage_gate",
			flag: "--skip-storage to continue without it, or --storage after upgrading",
			context: { resource: "storage", reason: "plan_excludes_storage" },
		},
	);

	if (choice === CANCEL) {
		throw new InvalidArgumentError("Deployment cancelled at the storage step.");
	}
	if (choice === CONTINUE) {
		log(
			colors.dim(
				"Continuing without file storage. Add it later with `tarout up --storage` once your plan includes it.",
			),
		);
		return "skipped";
	}

	// Upgrade, then provision storage on the new plan and continue the deploy.
	const upgraded = await promptUpgradeFromEntitlementError(
		client,
		err,
		options.plan,
	);
	if (!upgraded) {
		log(
			colors.dim("Upgrade not completed — continuing without file storage."),
		);
		return "skipped";
	}
	const decision = await resolveStorageProvisioning(client, profile, app, options);
	if (decision.action === "reuse") {
		await attachExistingStorage(client, app, decision);
	} else {
		await createAndAttachStorage(client, app, {
			name: decision.name,
			plan: decision.plan,
		});
	}
	return "provisioned";
}

/**
 * The provision-and-deploy phase of `tarout deploy`, split out so an entitlement
 * gate can be cleared inline and the deploy *resumed* without a manual re-run.
 * On a FORBIDDEN entitlement error we prompt the upgrade (interactive: arrow-key
 * plan picker + background payment polling via {@link clearDeployEntitlementGate});
 * once the new plan is active we loop and re-resolve the target on it — exactly
 * what re-running `tarout deploy` would do, but seamless. A second gate after a
 * fresh upgrade, or any non-interactive caller, is handed off via NEEDS_UPGRADE.
 */
async function deployResolvedTarget(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	profile: Profile,
	appIdentifier: string | undefined,
	options: DeployOptions,
	inspection: ProjectInspection,
	sourcePreference: SourcePreference,
): Promise<void> {
	// May be reassigned when the user clears an app-slot gate by choosing to
	// reuse an existing app instead of creating a new one.
	let currentAppIdentifier = appIdentifier;
	for (let attempt = 0; ; attempt++) {
		try {
			const target = await resolveDeploymentTarget(
				client,
				profile,
				currentAppIdentifier,
				options,
				sourcePreference,
			);
			const { app, createdApp } = target;
			const shouldUploadSource = resolveShouldUploadSource(
				target,
				sourcePreference,
			);

			// Provision on first creation (detection-driven), or on a redeploy when
			// the user explicitly asked for a resource — the latter reuses an
			// existing project resource instead of creating a duplicate.
			if (createdApp || hasExplicitResourceRequest(options)) {
				await configureOptionalResources(
					client,
					profile,
					app,
					options,
					inspection,
					{ appReused: !createdApp },
				);
			}

			// Prefer binding the GitHub remote over uploading a zip: a Git-sourced
			// app redeploys on every push, an uploaded one only ever redeploys when
			// someone reruns the CLI. Only attempted when the CLI was going to
			// upload anyway and the user didn't explicitly ask for `--source
			// upload`, so an explicit choice always wins.
			const connectedGit =
				shouldUploadSource && sourcePreference !== "upload"
					? await tryConnectGitHubSource(client, app, inspection, {
							offerInstall: true,
						})
					: false;

			if (shouldUploadSource && !connectedGit) {
				await uploadCurrentDirectorySource(
					client,
					app.applicationId,
					app.name,
				);
			}

			// A Git-sourced build clones the pushed branch, not this folder.
			const warnings =
				connectedGit || !shouldUploadSource
					? await gitDeployWarnings(client, app.applicationId, inspection)
					: [];
			emitDeployWarnings(warnings);

			const _deploySpinner = startSpinner(`Deploying ${app.name}...`);

			const result = await client.application.deployToCloud.mutate({
				applicationId: app.applicationId,
			});

			if (options.wait || options.watch) {
				await streamDeploymentWithLogs(
					client,
					result.deploymentId,
					app.name,
					app.applicationId,
					{ localRemote: inspection.git.githubRepo, warnings },
				);
				return;
			}

			succeedSpinner("Deployment started!");

			if (isJsonMode()) {
				outputData({
					deploymentId: result.deploymentId,
					status: "deploying",
					...(warnings.length > 0 ? { warnings } : {}),
				});
			} else {
				quietOutput(result.deploymentId);
				log("");
				log(`Deployment ID: ${colors.cyan(result.deploymentId)}`);
				log("");
				log("Deployment is running in the background.");
				log(
					`Check status: ${colors.dim(`tarout deploy:status ${app.applicationId.slice(0, 8)}`)}`,
				);
				log(
					`View logs: ${colors.dim(`tarout deploy:logs ${result.deploymentId}`)}`,
				);
				log("");
			}
			return;
		} catch (err) {
			if (!isEntitlementError(err)) throw err;

			// Clear a gate inline only ONCE — a second gate after a fresh upgrade is
			// handed off rather than looping on the payment page.
			if (attempt === 0) {
				// Returns once the plan is active (the prompt waits for payment) or
				// the user chose to reuse an existing app; exits the process for a
				// non-interactive caller or a user cancel.
				const resolution = await clearDeployEntitlementGate(
					client,
					err,
					options,
				);
				// Reuse switches the target to an existing app (precedence over
				// --new-app in resolveDeploymentTarget), so the next loop deploys to
				// it instead of re-hitting the slot gate.
				if (resolution.action === "reuse") {
					currentAppIdentifier = resolution.appIdentifier;
				}
				continue;
			}
			await emitNeedsUpgrade(client, err, options.plan, "tarout deploy");
			exit(ExitCode.PERMISSION_DENIED);
		}
	}
}

/**
 * How an interactive deploy-time gate was cleared: `retry` (a billing change
 * applied — re-resolve the target on the new plan) or `reuse` (the user chose an
 * existing app instead of paying for a new slot — switch the deploy to it).
 */
type GateResolution =
	| { action: "retry" }
	| { action: "reuse"; appIdentifier: string };

/**
 * Clear a deploy-time entitlement gate. Interactive TTY: print the failed-slot
 * context, then offer the remedies — for an app-slot gate with existing apps,
 * reusing one (no charge) is offered alongside add-slot / upgrade; the billing
 * engine opens the hosted checkout and polls until payment is confirmed — then
 * return so the caller resumes the deploy. Non-interactive (JSON / no TTY /
 * --yes) or a user cancel: emit the NEEDS_UPGRADE envelope and exit.
 */
async function clearDeployEntitlementGate(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	err: unknown,
	options: DeployOptions,
): Promise<GateResolution> {
	if (isJsonMode() || isNonInteractiveMode() || shouldSkipConfirmation()) {
		await emitNeedsUpgrade(client, err, options.plan, "tarout deploy");
		exit(ExitCode.PERMISSION_DENIED);
	}

	const message = err instanceof Error ? err.message : "Plan upgrade required";
	log("");
	log(colors.warn(message));

	// Free DB/storage slots are 1-per-project and granted only by the free plan,
	// so "buy an addon" is a dead end. Name what's holding the slot first.
	const failedKey =
		extractEntitlementKeyFromError(err) ??
		inferAppSlotKey(err, await getCurrentPlanKeySafely(client));
	if (failedKey === "db.free.slots" || failedKey === "storage.free.slots") {
		await explainFreeResourceSlotExhaustion(client, failedKey);
	}

	// App-slot gate → offer reusing an existing app (the no-charge path) next to
	// the billing remedies, so the user isn't forced to pay to proceed.
	if (failedKey?.startsWith("app.")) {
		const apps = await listAppsSafely(client);
		if (apps.length > 0) {
			const REMEDY = "__remedy__";
			const CANCEL = "__cancel__";
			const choice = await select<string>(
				"No app slots left on your plan — how do you want to proceed?",
				[
					...apps.slice(0, MAX_REUSE_OPTIONS).map((a) => ({
						name: `Reuse ${a.name} ${colors.dim(`(${a.id.slice(0, 8)})`)}`,
						value: a.id,
					})),
					{
						name:
							failedKey === "app.shared.slots"
								? "Upgrade to Pro for more capacity (Starter includes 5 apps)"
								: "Upgrade the plan for more capacity",
						value: REMEDY,
					},
					{ name: "Cancel", value: CANCEL },
				],
				{
					field: "app_slot_gate",
					flag: "pass the app id or name as the positional argument (tarout deploy <id|name>) to reuse an existing app, or tarout billing upgrade <plan> to add capacity",
					context: { apps: apps.map((a) => ({ id: a.id, name: a.name })) },
				},
			);
			if (choice === CANCEL) {
				await emitNeedsUpgrade(client, err, options.plan, "tarout deploy");
				exit(ExitCode.PERMISSION_DENIED);
			}
			if (choice !== REMEDY) {
				return { action: "reuse", appIdentifier: choice };
			}
			// REMEDY → fall through to the supported billing remedy below.
		}
	}

	const upgraded = await promptEntitlementRemedy(client, err, options.plan);
	if (!upgraded) {
		await emitNeedsUpgrade(client, err, options.plan, "tarout deploy");
		exit(ExitCode.PERMISSION_DENIED);
	}

	log("");
	log(colors.success("Plan updated — continuing the deployment..."));
	return { action: "retry" };
}

export async function resolveDatabaseChoice(
	options: DeployOptions,
	inspection: ProjectInspection,
): Promise<DatabaseKind> {
	if (options.skipDatabase) return "none";
	const explicitChoice = normalizeDatabaseKind(options.database);
	if (explicitChoice) return explicitChoice;
	if (isJsonMode() || isNonInteractiveMode() || shouldSkipConfirmation())
		return inspection.database;

	if (inspection.database !== "none") {
		log("");
		log(
			`Detected ${colors.cyan(formatDatabaseKind(inspection.database))} usage: ${inspection.databaseReasons.slice(0, 3).join("; ")}`,
		);
		const alternate = inspection.database === "postgres" ? "mysql" : "postgres";
		return select<DatabaseKind>("Provision a database?", [
			{
				name: `Yes, create ${formatDatabaseKind(inspection.database)} (detected)`,
				value: inspection.database,
			},
			{ name: "No database", value: "none" },
			{ name: `Create ${formatDatabaseKind(alternate)}`, value: alternate },
		]);
	}

	return select<DatabaseKind>("Provision a database?", [
		{ name: "No database", value: "none" },
		{ name: "Postgres", value: "postgres" },
		{ name: "MySQL", value: "mysql" },
	]);
}

export async function resolveStorageChoice(
	options: DeployOptions,
	inspection: ProjectInspection,
): Promise<boolean> {
	if (options.skipStorage) return false;
	if (options.storage === true) return true;
	if (isJsonMode() || isNonInteractiveMode() || shouldSkipConfirmation())
		return inspection.storage;

	if (inspection.storage) {
		log("");
		log(
			`Detected file storage usage: ${inspection.storageReasons.slice(0, 3).join("; ")}`,
		);
	}
	return confirm("Provision file storage for this app?", inspection.storage);
}

export type ResourceKind = "database" | "storage";

export interface ResourceTier {
	tier: ResourcePlan;
	canCreate: boolean;
	limit: number;
	available: number;
	monthlyHalalas: number;
	/** Databases only: the largest one that can be created now, in GB. */
	maxSizeGb?: number;
}

const RESOURCE_TIER_LABEL: Record<ResourcePlan, string> = {
	FREE: "Free",
	BASIC: "Basic",
	PLUS: "Plus",
	STARTER: "Starter",
	STANDARD: "Standard",
	PRO: "Pro",
};

// Pull the connected account's per-tier availability for databases or
// storage. `postgres.getEntitlements` covers both Postgres and MySQL (they
// share the db.* keys) and resolves the ACTIVE PROJECT's entitlements
// (falling back to the org rollup only when no project is active);
// `storage.getEntitlements` is still resolved at the org level server-side
// (pending the same per-project migration), so for storage this reflects the
// whole org rather than just the current project. Best-effort: a failed
// lookup yields [] and the caller falls back.
export async function loadResourceTiers(
	client: any,
	kind: ResourceKind,
): Promise<ResourceTier[]> {
	try {
		const ent =
			kind === "database"
				? await client.postgres.getEntitlements.query()
				: await client.storage.getEntitlements.query();
		const tiers = Array.isArray(ent?.tiers) ? ent.tiers : [];
		return tiers
			.map((t: any) => ({
				tier: String(t?.tier) as ResourcePlan,
				canCreate: Boolean(t?.canCreate),
				limit: Number(t?.limit ?? 0),
				available: Number(t?.available ?? 0),
				monthlyHalalas: Number(t?.monthlyHalalas ?? 0),
				...(typeof t?.maxSizeGb === "number" ? { maxSizeGb: t.maxSizeGb } : {}),
			}))
			.filter((t: ResourceTier) =>
				RESOURCE_TIER_ORDER[kind].includes(t.tier),
			);
	} catch {
		return [];
	}
}

/**
 * The tier a new resource should default to, derived from the account's
 * actual entitlements (see {@link loadResourceTiers} for the per-kind
 * project-vs-org caveat) — so a paid account never silently lands on FREE,
 * and the server is never asked for a tier it doesn't own (which is what
 * produced `db.starter.slots: 1/0` for an account that actually holds a
 * db.standard slot).
 *
 *  1. Cheapest tier with an OPEN slot right now (a paid account's FREE tier
 *     has a 0 limit, so it's never creatable and is skipped automatically).
 *  2. No open slot → the most capable tier the account actually OWNS
 *     (limit > 0), so the server gate + entitlement-remedy reflect its real
 *     plan instead of a tier it doesn't have.
 *  3. No entitlement at all (e.g. a paid account with no db/storage addon) →
 *     the entry paid tier, so the gate offers the cheapest addon to purchase.
 *
 * `preferPaid`: a paid plan can keep an open FREE slot next to an included
 * paid one (Starter: db.free + db.basic). Pick the included paid tier first,
 * so a new database doesn't land on FREE while the plan's slot sits unused.
 */
export function pickDefaultResourceTier(
	tiers: ResourceTier[],
	opts: { preferPaid?: boolean } = {},
): ResourcePlan {
	const creatable = tiers
		.filter((t) => t.canCreate)
		.sort((a, b) => a.monthlyHalalas - b.monthlyHalalas);
	if (opts.preferPaid) {
		const paid = creatable.find((t) => t.tier !== "FREE");
		if (paid) return paid.tier;
	}
	if (creatable.length > 0) return creatable[0]!.tier;

	const owned = tiers
		.filter((t) => t.limit > 0)
		.sort((a, b) => b.monthlyHalalas - a.monthlyHalalas);
	if (owned.length > 0) return owned[0]!.tier;

	return "STARTER";
}

async function resolveResourcePlan(
	client: any,
	kind: ResourceKind,
	value: string | undefined,
	message: string,
): Promise<ResourcePlan> {
	const explicitPlan = normalizeResourcePlan(value, kind);
	if (explicitPlan) return explicitPlan;

	const tiers = await loadResourceTiers(client, kind);
	const def = pickDefaultResourceTier(tiers);

	// Non-interactive (JSON, no TTY, or --yes): auto-pick the plan-aware default
	// instead of hardcoding FREE. This is what keeps paid projects off the free tier.
	if (isJsonMode() || isNonInteractiveMode() || shouldSkipConfirmation()) {
		return def;
	}

	// Interactive: list the tiers (default first / recommended) with price and
	// the project's real availability so the choice reflects its plan.
	const byTier = new Map(tiers.map((t) => [t.tier, t]));
	const order: ResourcePlan[] = [
		def,
		...RESOURCE_TIER_ORDER[kind].filter((t) => t !== def),
	];
	const choices = order.map((t) => {
		const info = byTier.get(t);
		const price =
			info && info.monthlyHalalas > 0
				? ` — ${(info.monthlyHalalas / 100).toFixed(0)} SAR/mo`
				: t === "FREE"
					? " — Free"
					: "";
		const avail = info
			? info.canCreate
				? ` ${colors.dim(`(${info.available} available)`)}`
				: ` ${colors.dim("(needs an addon/upgrade)")}`
			: "";
		const rec = t === def ? colors.dim("  recommended") : "";
		return {
			name: `${RESOURCE_TIER_LABEL[t]}${price}${avail}${rec}`,
			value: t,
		};
	});
	return select<ResourcePlan>(message, choices, {
		field: kind === "database" ? "database_plan" : "storage_plan",
		flag:
			kind === "database" ? "--database-plan <tier>" : "--storage-plan <tier>",
		context: {
			default: def,
			tiers: tiers.map((t) => ({ tier: t.tier, canCreate: t.canCreate })),
		},
	});
}

/** The DB tier a managed db addon grants once purchased. */
function dbTierForAddonKey(addonKey: string): ResourcePlan {
	if (addonKey === "db.pro") return "PRO";
	if (addonKey === "db.standard") return "STANDARD";
	if (addonKey === "db.plus") return "PLUS";
	if (addonKey === "db.basic") return "BASIC";
	return "STARTER";
}

export type DbPlanResolution =
	| { ok: true; plan: ResourcePlan }
	| { ok: false; result: BillingChangeResult }
	/**
	 * The project needs a paid managed-db add-on but we're in an agent context
	 * (JSON / non-interactive / --yes) where a checkout must not fire without
	 * explicit consent. The caller surfaces this as NEEDS_UPGRADE instead of
	 * silently charging.
	 */
	| { ok: false; needsConsent: true; addonKey: string; tier: ResourcePlan };

/**
 * Decide the tier for a NEW database, defaulting to the project's subscribed
 * tier and AUTO-BUYING the plan-matched managed db add-on when the project
 * has no open slot (Starter→`db.standard`, Pro→`db.pro`). Decision-only and
 * unit-testable: never calls `process.exit`; returns `{ok:false, result}`
 * when an auto-buy checkout didn't complete so the caller can surface it.
 *
 * Resolution order:
 *  1. An explicit tier wins — except explicit `FREE` on a paid project (the
 *     server rejects it), which is dropped so we resolve the project's real
 *     tier.
 *  2. Any creatable/owned slot is used as-is via {@link pickDefaultResourceTier}
 *     — this is what makes a Dedicated project use its BUNDLED `db.standard`
 *     slots (→ STANDARD) with NO purchase, and keeps a free project on FREE.
 *  3. A paid project with NO creatable slot buys the plan-matched add-on
 *     (Shared→`db.standard`), then creates on the granted tier.
 *
 * With `sizeGb`, only a tier with room for that size is picked, and an add-on
 * too small for it is never bought. Throws when space is left but not enough.
 */
export async function ensureDatabasePlan(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	requested: ResourcePlan | undefined,
	sizeGb?: number,
): Promise<DbPlanResolution> {
	const currentPlanKey = await getCurrentPlanKeySafely(client);
	const addonKey = dbAddonKeyForPlanFamily(currentPlanKey);
	const projectIsPaid = addonKey !== null;

	// Explicit tier wins, except explicit FREE on a paid project → drop and resolve.
	if (requested && !(requested === "FREE" && projectIsPaid)) {
		if (sizeGb !== undefined) assertSizeFitsTier(requested, sizeGb);
		return { ok: true, plan: requested };
	}

	const tiers = await loadResourceTiers(client, "database");
	const hasCreatable = tiers.some((t) => t.canCreate);
	if (sizeGb !== undefined && hasCreatable) {
		const paid = tiers.filter((t) => t.canCreate && t.tier !== "FREE");
		if (paid.length > 0) {
			const roomGb = (t: ResourceTier) =>
				t.maxSizeGb ?? DATABASE_TIER_SIZE_GB[t.tier] ?? 0;
			const fitting = paid.filter((t) => roomGb(t) >= sizeGb);
			if (fitting.length === 0) {
				// Freeing space only helps on a tier that can hold this size at all.
				const freeing = paid.some(
					(t) => (DATABASE_TIER_SIZE_GB[t.tier] ?? 0) >= sizeGb,
				)
					? "make another database smaller with `tarout db resize`, "
					: "";
				const buy = purchasableDbAddonKeys(currentPlanKey).find(
					(key) => (DATABASE_TIER_SIZE_GB[dbTierForAddonKey(key)] ?? 0) >= sizeGb,
				);
				throw new CliError(
					`There is no room for a ${sizeGb} GB database. The largest you can create now is ${Math.max(...paid.map(roomGb))} GB. Choose a smaller size, ${freeing}or add space with \`tarout billing addon:buy ${buy ?? "<addon>"}\`.`,
					ExitCode.PERMISSION_DENIED,
				);
			}
			return { ok: true, plan: pickDefaultResourceTier(fitting) };
		}
	}
	if (hasCreatable || !projectIsPaid) {
		// Creatable/owned slot (incl. Dedicated's bundled db.standard) or a free
		// project → existing tier picker default; no purchase.
		const plan = pickDefaultResourceTier(tiers, { preferPaid: projectIsPaid });
		if (sizeGb !== undefined) assertSizeFitsTier(plan, sizeGb);
		return { ok: true, plan };
	}

	// Paid project with no open DB slot → buy the plan-matched managed db add-on.
	// A size the default add-on cannot hold needs the largest one.
	const defaultTier = dbTierForAddonKey(addonKey);
	const buyKey =
		sizeGb !== undefined && sizeGb > (DATABASE_TIER_SIZE_GB[defaultTier] ?? 0)
			? "db.pro"
			: addonKey;
	const tier = dbTierForAddonKey(buyKey);

	// Agent context (JSON / non-interactive / --yes): a paid checkout is the
	// user's consent surface, so we must NOT auto-fire one here — that silently
	// bills the project a second time (e.g. right after they paid for the plan).
	// Hand off so the caller emits NEEDS_UPGRADE and the user approves first,
	// mirroring `clearDeployEntitlementGate` and the storage gate. Interactive
	// sessions fall through to the inline auto-buy + browser hand-off below.
	if (isJsonMode() || isNonInteractiveMode() || shouldSkipConfirmation()) {
		return { ok: false, needsConsent: true, addonKey: buyKey, tier };
	}

	log("");
	log(
		colors.dim(
			`Your plan has no free database space, so this adds ${buyKey}. Want a bigger tier? Cancel and run \`tarout billing addon:buy db.standard\` or \`db.pro\`. Complete payment in the browser to continue.`,
		),
	);
	const result = await performBillingChange(client, {
		kind: "addon",
		addonKey: buyKey,
		quantity: 1,
		wait: true,
		timeoutMs: 600_000,
		openBrowser: paymentBrowserOpener(),
		onCheckoutOpened: ({ orderId, paymentUrl }) => {
			if (!isJsonMode()) {
				log("");
				log("Open this URL to complete payment:");
				log(`  ${colors.cyan(paymentUrl)}`);
				log(`Order ID: ${colors.dim(orderId)}`);
			}
		},
	});
	if (result.status === "applied" || result.status === "paid") {
		return { ok: true, plan: tier };
	}
	return { ok: false, result };
}

/**
 * {@link ensureDatabasePlan} + surface-and-exit glue for the create call sites:
 * on an incomplete auto-buy it emits the billing result and exits with the
 * matching code (resumable for a pending checkout, error for a hard failure) so
 * we never create a database the project couldn't pay for.
 */
export async function resolveDatabasePlanOrExit(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	requested: ResourcePlan | undefined,
	sizeGb?: number,
): Promise<ResourcePlan> {
	const resolution = await ensureDatabasePlan(client, requested, sizeGb);
	if (resolution.ok) return resolution.plan;
	if ("needsConsent" in resolution) {
		await emitDatabaseAddonNeedsConsent(client, resolution.addonKey, sizeGb);
		exit(ExitCode.PERMISSION_DENIED);
	}
	exit(emitBillingResult(resolution.result, { label: "Database add-on" }));
}

/**
 * Agent-mode hand-off when a managed database needs a paid add-on the project
 * doesn't yet own. Emits the same NEEDS_UPGRADE envelope shape as
 * {@link emitNeedsUpgrade} (buy the add-on, or upgrade the plan) so the agent
 * presents the choice to the user instead of charging on its own.
 */
async function emitDatabaseAddonNeedsConsent(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	addonKey: string,
	sizeGb = 0,
): Promise<void> {
	const [catalog, currentPlanKey] = await Promise.all([
		fetchCatalogSafely(client) as Promise<Catalog | null>,
		getCurrentPlanKeySafely(client),
	]);
	const upgradePlan = upgradeTargetPlan({ currentPlanKey });
	const upgradePlanDef = (catalog?.plans ?? []).find(
		(p) => (p.planKey ?? p.key) === upgradePlan,
	);

	// Present EVERY database tier the project can buy (cheapest first, priced) so
	// the user chooses — never push a single expensive default. Falls back to the
	// resolved default addon when the tier menu can't be built.
	const dbTiers = databaseTierChoices(catalog, currentPlanKey).filter(
		(t) =>
			(DATABASE_TIER_SIZE_GB[dbTierForAddonKey(t.addonKey)] ?? 0) >= sizeGb,
	);
	const buyOptions: RemedyOption[] =
		dbTiers.length > 0
			? dbTiers.map(dbTierBuyOption)
			: [
					{
						action: "buy_addon",
						label: `Buy the ${addonKey} database add-on`,
						command: `tarout billing addon:buy ${addonKey} --wait`,
					},
				];
	const options: RemedyOption[] = [
		...buyOptions,
		{
			action: "upgrade_plan",
			label: `Upgrade to ${upgradePlanDef?.name ?? upgradePlan}`,
			command: `tarout billing upgrade ${upgradePlan} --wait`,
		},
	];
	// The cheapest tier is the primary suggestion (back-compat single fields).
	const cheapest = buyOptions[0];
	const cheapestKey = dbTiers[0]?.addonKey ?? addonKey;
	const optionLines = options
		.map((o, i) => `(${i + 1}) ${o.label}: \`${o.command}\``)
		.join("; ");
	outputError(
		"NEEDS_UPGRADE",
		"Your plan has no open database slot — pick a database tier to add, or upgrade your plan.",
		{
			remedyKind: "addon",
			suggestedPlan: cheapestKey,
			suggestedTarget: cheapestKey,
			nextCommand: cheapest?.command,
			options,
			hint: `Present ALL of these options to the user and let them choose — do not choose for them: ${optionLines}. The chosen command opens the payment page and waits until it's confirmed, then retry your deploy.`,
			permissionHint: AGENT_BILLING_PERMISSION_HINT,
		},
	);
}

async function createAndAttachDatabase(
	client: any,
	profile: Profile,
	app: AppSummary,
	input: {
		kind: "postgres" | "mysql";
		name: string;
		plan: ResourcePlan;
		sizeGb?: number;
	},
): Promise<void> {
	const appName = generateResourceSlug(app.name, input.kind);
	const label = input.kind === "postgres" ? "Postgres" : "MySQL";
	const _createSpinner = startSpinner(`Creating ${label} database...`);

	let databaseId: string | undefined;
	try {
		if (input.kind === "postgres") {
			const created = await client.postgres.create.mutate({
				name: input.name,
				appName,
				dockerImage: "postgres:17",
				organizationId: profile.organizationId,
				plan: input.plan,
				...(input.sizeGb === undefined ? {} : { storageGb: input.sizeGb }),
				region: DEFAULT_REGION,
			});
			databaseId = created?.postgresId;
		} else {
			const created = await client.mysql.create.mutate({
				name: input.name,
				appName,
				dockerImage: "mysql:9.1",
				organizationId: profile.organizationId,
				plan: input.plan,
				region: DEFAULT_REGION,
			});
			databaseId = created?.mysqlId;
		}
		succeedSpinner(`${label} database created.`);
	} catch (err) {
		failSpinner(`Failed to create ${label} database.`);
		throw err;
	}

	// create now returns the id directly; fall back to a name lookup only for
	// older servers that don't.
	if (!databaseId) {
		databaseId = await findDatabaseIdByAppName(client, input.kind, appName);
	}
	const _attachSpinner = startSpinner(`Attaching ${label} to ${app.name}...`);
	try {
		if (input.kind === "postgres") {
			await client.postgres.attachToApplication.mutate({
				postgresId: databaseId,
				applicationId: app.applicationId,
			});
		} else {
			await client.mysql.attachToApplication.mutate({
				mysqlId: databaseId,
				applicationId: app.applicationId,
			});
		}
		succeedSpinner(`${label} credentials attached.`);
	} catch (err) {
		failSpinner(`Failed to attach ${label} credentials.`);
		throw err;
	}
}

async function findDatabaseIdByAppName(
	client: any,
	kind: "postgres" | "mysql",
	appName: string,
): Promise<string> {
	const databases =
		kind === "postgres"
			? await client.postgres.allByOrganization.query()
			: await client.mysql.allByOrganization.query();
	const database = databases.find((item: any) => item.appName === appName);
	const id = kind === "postgres" ? database?.postgresId : database?.mysqlId;

	if (!id) {
		throw new Error(
			`Created ${kind === "postgres" ? "Postgres" : "MySQL"} database, but could not resolve its ID for attachment.`,
		);
	}

	return id;
}

async function createAndAttachStorage(
	client: any,
	app: AppSummary,
	input: { name: string; plan: ResourcePlan },
): Promise<void> {
	const _createSpinner = startSpinner("Creating storage bucket...");
	let bucketId: string;

	try {
		const bucket = await client.storage.create.mutate({
			name: input.name,
			publicAccess: false,
			plan: input.plan,
		});
		bucketId = bucket.bucketId;
		succeedSpinner("Storage bucket created.");
	} catch (err) {
		failSpinner("Failed to create storage bucket.");
		throw err;
	}

	const _attachSpinner = startSpinner(`Attaching storage to ${app.name}...`);
	try {
		await client.storage.attachToApplication.mutate({
			bucketId,
			applicationId: app.applicationId,
		});
		succeedSpinner("Storage credentials attached.");
	} catch (err) {
		failSpinner("Failed to attach storage credentials.");
		throw err;
	}
}

// --- Reuse-or-create resolution -----------------------------------------

type ProvisionDecision<TReuseFields> =
	| ({ action: "reuse"; plan: ResourcePlan; name: string } & TReuseFields)
	| { action: "create"; plan: ResourcePlan; name: string };

interface DatabaseCandidate {
	id: string;
	name: string;
	appName?: string | null;
	plan: ResourcePlan;
	region?: string | null;
	projectId?: string | null;
	applicationStatus?: string | null;
	isReadOnly?: boolean | null;
	createdAt?: string | Date | null;
}

interface StorageCandidate {
	bucketId: string;
	name: string;
	plan: ResourcePlan;
	region?: string | null;
	projectId?: string | null;
	applicationStatus?: string | null;
	isUploadBlocked?: boolean | null;
	createdAt?: string | Date | null;
}

type DatabaseDecision = ProvisionDecision<{
	databaseId: string;
	upgraded: boolean;
}>;
type StorageDecision = ProvisionDecision<{
	bucketId: string;
	upgraded: boolean;
}>;

async function resolveDatabaseProvisioning(
	client: any,
	profile: Profile,
	app: AppSummary,
	kind: "postgres" | "mysql",
	options: DeployOptions,
	opts?: { preferExisting?: boolean },
): Promise<DatabaseDecision> {
	const candidates = await listDatabaseCandidates(client, kind, profile);
	const requestedPlan = normalizeResourcePlan(options.databasePlan, "database");
	const planExplicit = Boolean(options.databasePlan);

	if (options.reuseDatabase) {
		const picked = resolveExplicitDatabaseRef(
			candidates,
			options.reuseDatabase,
			kind,
		);
		return finalizeDatabaseReuse(
			client,
			picked,
			kind,
			requestedPlan,
			planExplicit,
		);
	}

	if (candidates.length === 0) {
		return buildDatabaseCreateDecision(
			client,
			app,
			kind,
			requestedPlan,
			resolveNewDatabaseSize(options),
		);
	}

	// Redeploy of an EXISTING app: a project DB already exists, so attach it
	// rather than creating a duplicate (billable) one. This is what makes an
	// explicit `--database` honored on a redeploy without spawning a new DB each
	// time. First-create flows (preferExisting=false) keep creating.
	if (opts?.preferExisting) {
		const picked = mostRecentDatabaseCandidate(candidates);
		return finalizeDatabaseReuse(
			client,
			picked,
			kind,
			requestedPlan,
			planExplicit,
		);
	}

	if (isJsonMode() || shouldSkipConfirmation()) {
		return buildDatabaseCreateDecision(
			client,
			app,
			kind,
			requestedPlan,
			resolveNewDatabaseSize(options),
		);
	}

	const label = formatDatabaseKind(kind);
	const choices = [
		{ name: `Create a new ${label} database`, value: "__create__" },
		...candidates.map((c) => ({
			name: formatDatabaseCandidateLine(c),
			value: c.id,
		})),
	];
	log("");
	log(
		`Found ${candidates.length} existing ${label} database${candidates.length === 1 ? "" : "s"} in this project.`,
	);
	const picked = await select<string>(
		`Reuse an existing ${label} database or create a new one?`,
		choices,
		{
			field: kind === "postgres" ? "reuse_postgres" : "reuse_mysql",
			flag:
				kind === "postgres"
					? "--reuse-database <id|name|auto>"
					: "--reuse-database <id|name|auto>",
			context: { kind },
		},
	);

	if (picked === "__create__") {
		const plan = await resolveDatabasePlanOrExit(
			client,
			requestedPlan,
			resolveNewDatabaseSize(options),
		);
		return {
			action: "create",
			plan,
			name: formatResourceName(app.name, label),
		};
	}

	const candidate = candidates.find((c) => c.id === picked);
	if (!candidate) {
		// Defensive: select returned an id not in our list.
		throw new Error(
			`Unable to resolve picked ${label} database (id=${picked}).`,
		);
	}
	return finalizeDatabaseReuse(
		client,
		candidate,
		kind,
		requestedPlan,
		planExplicit,
	);
}

async function resolveStorageProvisioning(
	client: any,
	profile: Profile,
	app: AppSummary,
	options: DeployOptions,
	opts?: { preferExisting?: boolean },
): Promise<StorageDecision> {
	const candidates = await listStorageCandidates(client, profile);
	const requestedPlan = normalizeResourcePlan(options.storagePlan, "storage");
	const planExplicit = Boolean(options.storagePlan);

	if (options.reuseStorage) {
		const picked = resolveExplicitStorageRef(candidates, options.reuseStorage);
		return finalizeStorageReuse(client, picked, requestedPlan, planExplicit);
	}

	if (candidates.length === 0) {
		return buildStorageCreateDecision(client, app, requestedPlan);
	}

	// Redeploy of an EXISTING app → attach the existing bucket instead of
	// creating a duplicate (see resolveDatabaseProvisioning).
	if (opts?.preferExisting) {
		const picked = mostRecentStorageCandidate(candidates);
		return finalizeStorageReuse(client, picked, requestedPlan, planExplicit);
	}

	if (isJsonMode() || shouldSkipConfirmation()) {
		return buildStorageCreateDecision(client, app, requestedPlan);
	}

	const choices = [
		{ name: "Create a new storage bucket", value: "__create__" },
		...candidates.map((c) => ({
			name: formatStorageCandidateLine(c),
			value: c.bucketId,
		})),
	];
	log("");
	log(
		`Found ${candidates.length} existing storage bucket${candidates.length === 1 ? "" : "s"} in this project.`,
	);
	const picked = await select<string>(
		"Reuse an existing storage bucket or create a new one?",
		choices,
		{
			field: "reuse_storage",
			flag: "--reuse-storage <id|name|auto>",
		},
	);

	if (picked === "__create__") {
		const plan =
			requestedPlan ??
			(await resolveResourcePlan(
				client,
				"storage",
				undefined,
				"Storage plan:",
			));
		return {
			action: "create",
			plan,
			name: formatResourceName(app.name, "files", 50),
		};
	}

	const candidate = candidates.find((c) => c.bucketId === picked);
	if (!candidate) {
		throw new Error(`Unable to resolve picked storage bucket (id=${picked}).`);
	}
	return finalizeStorageReuse(client, candidate, requestedPlan, planExplicit);
}

/** Newest-first by createdAt (epoch), so a redeploy reuses the latest resource. */
function byCreatedAtDesc(
	a: { createdAt?: string | Date | null },
	b: { createdAt?: string | Date | null },
): number {
	const at = a.createdAt ? new Date(a.createdAt).getTime() : 0;
	const bt = b.createdAt ? new Date(b.createdAt).getTime() : 0;
	return bt - at;
}

function mostRecentDatabaseCandidate(
	candidates: DatabaseCandidate[],
): DatabaseCandidate {
	return [...candidates].sort(byCreatedAtDesc)[0] ?? candidates[0]!;
}

function mostRecentStorageCandidate(
	candidates: StorageCandidate[],
): StorageCandidate {
	return [...candidates].sort(byCreatedAtDesc)[0] ?? candidates[0]!;
}

async function listDatabaseCandidates(
	client: any,
	kind: "postgres" | "mysql",
	profile: Profile,
): Promise<DatabaseCandidate[]> {
	const rows: any[] =
		kind === "postgres"
			? await client.postgres.allByOrganization.query()
			: await client.mysql.allByOrganization.query();

	return (rows ?? [])
		.filter((r) => {
			// Require projectId match. If the server is older and doesn't return
			// projectId, exclude the row — safer than risking a cross-project
			// attach that the server would reject anyway.
			if (!r?.projectId || !profile.projectId) return false;
			return r.projectId === profile.projectId;
		})
		.map<DatabaseCandidate>((r) => ({
			id: kind === "postgres" ? r.postgresId : r.mysqlId,
			name: r.name,
			appName: r.appName,
			plan: (r.plan as ResourcePlan) ?? "FREE",
			region: r.region ?? null,
			projectId: r.projectId ?? null,
			applicationStatus: r.applicationStatus ?? null,
			isReadOnly: r.isReadOnly ?? null,
			createdAt: r.createdAt ?? null,
		}))
		.filter((c) => Boolean(c.id));
}

async function listStorageCandidates(
	client: any,
	profile: Profile,
): Promise<StorageCandidate[]> {
	const rows: any[] = await client.storage.allByOrganization.query();
	return (rows ?? [])
		.filter((r) => {
			if (!r?.projectId || !profile.projectId) return false;
			return r.projectId === profile.projectId;
		})
		.map<StorageCandidate>((r) => ({
			bucketId: r.bucketId,
			name: r.name,
			plan: (r.plan as ResourcePlan) ?? "FREE",
			region: r.region ?? null,
			projectId: r.projectId ?? null,
			applicationStatus: r.applicationStatus ?? null,
			isUploadBlocked: r.isUploadBlocked ?? null,
			createdAt: r.createdAt ?? null,
		}))
		.filter((c) => Boolean(c.bucketId));
}

function resolveExplicitDatabaseRef(
	candidates: DatabaseCandidate[],
	ref: string,
	kind: "postgres" | "mysql",
): DatabaseCandidate {
	const label = formatDatabaseKind(kind);
	const normalized = ref.trim();

	if (normalized.toLowerCase() === "auto") {
		if (candidates.length === 0) {
			throw new InvalidArgumentError(
				`--reuse-database=auto: no existing ${label} databases in this project.`,
			);
		}
		if (candidates.length > 1) {
			const sample = candidates
				.slice(0, 5)
				.map((c) => `${c.name} (${c.id})`)
				.join(", ");
			throw new InvalidArgumentError(
				`--reuse-database=auto needs exactly one match, found ${candidates.length}. Candidates: ${sample}. Pick one by id or name.`,
			);
		}
		return candidates[0]!;
	}

	const lower = normalized.toLowerCase();
	const match =
		candidates.find((c) => c.id === normalized) ??
		candidates.find((c) => c.name.toLowerCase() === lower) ??
		candidates.find((c) => (c.appName ?? "").toLowerCase() === lower);

	if (!match) {
		const known = candidates.map((c) => `${c.name} (${c.id.slice(0, 8)})`);
		const suggestions = findSimilar(
			normalized,
			candidates.flatMap((c) => [c.name, c.id]),
		);
		throw new NotFoundError(
			`${label} database`,
			normalized,
			suggestions.length > 0
				? suggestions
				: known.length > 0
					? known.slice(0, 5)
					: [
							`No ${label} databases found in this project. Drop --reuse-database to create a new one.`,
						],
		);
	}
	return match;
}

function resolveExplicitStorageRef(
	candidates: StorageCandidate[],
	ref: string,
): StorageCandidate {
	const normalized = ref.trim();

	if (normalized.toLowerCase() === "auto") {
		if (candidates.length === 0) {
			throw new InvalidArgumentError(
				"--reuse-storage=auto: no existing storage buckets in this project.",
			);
		}
		if (candidates.length > 1) {
			const sample = candidates
				.slice(0, 5)
				.map((c) => `${c.name} (${c.bucketId})`)
				.join(", ");
			throw new InvalidArgumentError(
				`--reuse-storage=auto needs exactly one match, found ${candidates.length}. Candidates: ${sample}. Pick one by id or name.`,
			);
		}
		return candidates[0]!;
	}

	const lower = normalized.toLowerCase();
	const match =
		candidates.find((c) => c.bucketId === normalized) ??
		candidates.find((c) => c.name.toLowerCase() === lower);

	if (!match) {
		const known = candidates.map(
			(c) => `${c.name} (${c.bucketId.slice(0, 8)})`,
		);
		const suggestions = findSimilar(
			normalized,
			candidates.flatMap((c) => [c.name, c.bucketId]),
		);
		throw new NotFoundError(
			"Storage bucket",
			normalized,
			suggestions.length > 0
				? suggestions
				: known.length > 0
					? known.slice(0, 5)
					: [
							"No storage buckets found in this project. Drop --reuse-storage to create a new one.",
						],
		);
	}
	return match;
}

/**
 * Surface a reuse-plan decision that did NOT result in an automatic upgrade.
 * Replaces the old silent `return false` so an agent (JSON) — or a `--yes`
 * scripted run — always learns the reused resource stayed on its current plan
 * and gets the exact command to upgrade it. Plan upgrades are billing-mutating
 * (and may require a checkout), so they are never performed unprompted.
 */
function emitReuseNotice(payload: {
	event: string;
	humanMessage: string;
	humanHint?: string;
	details: Record<string, unknown>;
}): void {
	if (isJsonMode()) {
		outputJsonLine({ type: "event", event: payload.event, ...payload.details });
		return;
	}
	log(colors.warn(payload.humanMessage));
	if (payload.humanHint) log(colors.dim(`  ${payload.humanHint}`));
}

export async function finalizeDatabaseReuse(
	client: any,
	candidate: DatabaseCandidate,
	kind: "postgres" | "mysql",
	requestedPlan: ResourcePlan | undefined,
	planExplicit: boolean,
): Promise<DatabaseDecision> {
	let plan = candidate.plan;
	let upgraded = false;

	if (planExplicit && requestedPlan) {
		const cmp = compareResourcePlan(requestedPlan, candidate.plan);
		const upgradeCommand = `tarout db upgrade ${candidate.name} --plan ${requestedPlan.toLowerCase()}`;
		if (cmp > 0) {
			if (isJsonMode() || shouldSkipConfirmation()) {
				emitReuseNotice({
					event: "reuse_plan_unchanged",
					humanMessage: `${formatDatabaseKind(kind)} ${candidate.name} stays on ${candidate.plan}; requested ${requestedPlan} was not applied automatically.`,
					humanHint: `Upgrade explicitly with: ${upgradeCommand}`,
					details: {
						resourceType: "database",
						name: candidate.name,
						currentPlan: candidate.plan,
						requestedPlan,
						nextCommand: upgradeCommand,
						hint: "Database plan upgrades are billing-mutating and may require checkout; run the command above to upgrade.",
					},
				});
			} else {
				const ok = await confirmUpgrade(
					`${formatDatabaseKind(kind)} ${candidate.name} is on ${candidate.plan}. Upgrade to ${requestedPlan} before attaching?`,
					true,
					kind === "postgres" ? "upgrade_postgres" : "upgrade_mysql",
				);
				if (ok) {
					await runDatabaseUpgrade(client, kind, candidate.id, requestedPlan);
					plan = requestedPlan;
					upgraded = true;
				}
			}
		} else if (cmp < 0) {
			emitReuseNotice({
				event: "reuse_plan_lower",
				humanMessage: `Requested ${requestedPlan} is lower than existing ${candidate.plan}; attaching at current plan.`,
				details: {
					resourceType: "database",
					name: candidate.name,
					currentPlan: candidate.plan,
					requestedPlan,
				},
			});
		}
	}

	return {
		action: "reuse",
		databaseId: candidate.id,
		plan,
		name: candidate.name,
		upgraded,
	};
}

export async function finalizeStorageReuse(
	client: any,
	candidate: StorageCandidate,
	requestedPlan: ResourcePlan | undefined,
	planExplicit: boolean,
): Promise<StorageDecision> {
	let plan = candidate.plan;
	let upgraded = false;

	if (planExplicit && requestedPlan) {
		const cmp = compareResourcePlan(requestedPlan, candidate.plan);
		const upgradeCommand = `tarout storage upgrade ${candidate.name} --plan ${requestedPlan.toLowerCase()}`;
		if (cmp > 0) {
			const isPaidUpgradeable =
				requestedPlan === "STARTER" ||
				requestedPlan === "STANDARD" ||
				requestedPlan === "PRO";
			if (
				candidate.plan === "FREE" &&
				isPaidUpgradeable &&
				!isJsonMode() &&
				!shouldSkipConfirmation()
			) {
				const ok = await confirmUpgrade(
					`Storage bucket ${candidate.name} is on FREE. Upgrade to ${requestedPlan} before attaching?`,
					true,
					"upgrade_storage",
				);
				if (ok) {
					await runStorageUpgrade(client, candidate.bucketId, requestedPlan);
					plan = requestedPlan;
					upgraded = true;
				}
			} else {
				// Agent/--yes mode, or a paid→paid bump: never silent — tell the
				// caller it stayed put and how to upgrade.
				emitReuseNotice({
					event: "reuse_plan_unchanged",
					humanMessage: `Storage bucket ${candidate.name} stays on ${candidate.plan}; requested ${requestedPlan} was not applied automatically.`,
					humanHint: `Upgrade explicitly with: ${upgradeCommand}`,
					details: {
						resourceType: "storage",
						name: candidate.name,
						currentPlan: candidate.plan,
						requestedPlan,
						nextCommand: upgradeCommand,
						hint: "Storage plan upgrades are billing-mutating; run the command above to upgrade.",
					},
				});
			}
		} else if (cmp < 0) {
			emitReuseNotice({
				event: "reuse_plan_lower",
				humanMessage: `Requested ${requestedPlan} is lower than existing ${candidate.plan}; attaching at current plan.`,
				details: {
					resourceType: "storage",
					name: candidate.name,
					currentPlan: candidate.plan,
					requestedPlan,
				},
			});
		}
	}

	return {
		action: "reuse",
		bucketId: candidate.bucketId,
		plan,
		name: candidate.name,
		upgraded,
	};
}

async function confirmUpgrade(
	message: string,
	defaultValue: boolean,
	field: string,
): Promise<boolean> {
	// Only reached in interactive mode — agent/--yes paths emit a notice
	// instead (see finalizeDatabaseReuse / finalizeStorageReuse).
	return confirm(message, defaultValue, {
		field,
		flag: "--yes (default attaches at current plan; pass --database-plan/--storage-plan with --yes to force an upgrade)",
	});
}

async function runDatabaseUpgrade(
	client: any,
	kind: "postgres" | "mysql",
	id: string,
	targetPlan: ResourcePlan,
): Promise<void> {
	if (targetPlan === "FREE") return; // Server rejects downgrade-to-FREE anyway.
	const label = formatDatabaseKind(kind);
	const _spinner = startSpinner(`Upgrading ${label} to ${targetPlan}...`);
	try {
		if (kind === "postgres") {
			await client.postgres.upgrade.mutate({
				postgresId: id,
				targetPlan,
			});
		} else {
			await client.mysql.upgrade.mutate({
				mysqlId: id,
				targetPlan,
			});
		}
		succeedSpinner(`${label} upgraded to ${targetPlan}.`);
	} catch (err) {
		failSpinner(`Failed to upgrade ${label}.`);
		throw err;
	}
}

async function runStorageUpgrade(
	client: any,
	bucketId: string,
	targetPlan: ResourcePlan,
): Promise<void> {
	if (targetPlan === "FREE") return;
	const _spinner = startSpinner(`Upgrading storage to ${targetPlan}...`);
	try {
		await client.storage.upgrade.mutate({
			bucketId,
			targetPlan,
		});
		succeedSpinner(`Storage upgraded to ${targetPlan}.`);
	} catch (err) {
		failSpinner("Failed to upgrade storage.");
		throw err;
	}
}

async function attachExistingDatabase(
	client: any,
	app: AppSummary,
	kind: "postgres" | "mysql",
	decision: Extract<DatabaseDecision, { action: "reuse" }>,
): Promise<void> {
	const label = formatDatabaseKind(kind);
	const _spinner = startSpinner(`Attaching ${label} to ${app.name}...`);
	try {
		if (kind === "postgres") {
			await client.postgres.attachToApplication.mutate({
				postgresId: decision.databaseId,
				applicationId: app.applicationId,
			});
		} else {
			await client.mysql.attachToApplication.mutate({
				mysqlId: decision.databaseId,
				applicationId: app.applicationId,
			});
		}
		succeedSpinner(`${label} credentials attached.`);
	} catch (err) {
		failSpinner(`Failed to attach ${label} credentials.`);
		throw err;
	}
}

async function attachExistingStorage(
	client: any,
	app: AppSummary,
	decision: Extract<StorageDecision, { action: "reuse" }>,
): Promise<void> {
	const _spinner = startSpinner(`Attaching storage to ${app.name}...`);
	try {
		await client.storage.attachToApplication.mutate({
			bucketId: decision.bucketId,
			applicationId: app.applicationId,
		});
		succeedSpinner("Storage credentials attached.");
	} catch (err) {
		failSpinner("Failed to attach storage credentials.");
		throw err;
	}
}

async function buildDatabaseCreateDecision(
	client: any,
	app: AppSummary,
	kind: "postgres" | "mysql",
	requestedPlan: ResourcePlan | undefined,
	sizeGb?: number,
): Promise<Extract<DatabaseDecision, { action: "create" }>> {
	const plan = await resolveDatabasePlanOrExit(client, requestedPlan, sizeGb);
	return {
		action: "create",
		plan,
		name: formatResourceName(app.name, formatDatabaseKind(kind)),
	};
}

async function buildStorageCreateDecision(
	client: any,
	app: AppSummary,
	requestedPlan: ResourcePlan | undefined,
): Promise<Extract<StorageDecision, { action: "create" }>> {
	const plan =
		requestedPlan ??
		(await resolveResourcePlan(client, "storage", undefined, "Storage plan:"));
	return {
		action: "create",
		plan,
		name: formatResourceName(app.name, "files", 50),
	};
}

function formatDatabaseCandidateLine(c: DatabaseCandidate): string {
	const parts: string[] = [c.name];
	const badges: string[] = [c.plan];
	if (c.region) badges.push(c.region);
	const ageBadge = describeAge(c.createdAt);
	if (ageBadge) badges.push(ageBadge);
	const status = describeApplicationStatus(c.applicationStatus);
	if (status) badges.push(status);
	if (c.isReadOnly) badges.push("read-only");
	parts.push(`(${badges.join(" · ")})`);
	parts.push(colors.dim(`[${c.id.slice(0, 8)}]`));
	return parts.join(" ");
}

function formatStorageCandidateLine(c: StorageCandidate): string {
	const parts: string[] = [c.name];
	const badges: string[] = [c.plan];
	if (c.region) badges.push(c.region);
	const ageBadge = describeAge(c.createdAt);
	if (ageBadge) badges.push(ageBadge);
	const status = describeApplicationStatus(c.applicationStatus);
	if (status) badges.push(status);
	if (c.isUploadBlocked) badges.push("upload blocked");
	parts.push(`(${badges.join(" · ")})`);
	parts.push(colors.dim(`[${c.bucketId.slice(0, 8)}]`));
	return parts.join(" ");
}

function describeAge(value: string | Date | null | undefined): string | null {
	if (!value) return null;
	const date = value instanceof Date ? value : new Date(value);
	const time = date.getTime();
	if (!Number.isFinite(time)) return null;
	const days = Math.max(0, Math.floor((Date.now() - time) / 86_400_000));
	if (days === 0) return "today";
	if (days === 1) return "1d ago";
	if (days < 30) return `${days}d ago`;
	if (days < 365) return `${Math.floor(days / 30)}mo ago`;
	return `${Math.floor(days / 365)}y ago`;
}

function describeApplicationStatus(
	status: string | null | undefined,
): string | null {
	if (!status) return null;
	const normalized = status.toLowerCase();
	if (normalized === "running" || normalized === "done") return null;
	return normalized;
}

const RESOURCE_PLAN_RANK: Record<ResourcePlan, number> = {
	FREE: 0,
	BASIC: 1,
	PLUS: 2,
	STARTER: 3,
	STANDARD: 4,
	PRO: 5,
};

function compareResourcePlan(a: ResourcePlan, b: ResourcePlan): number {
	return RESOURCE_PLAN_RANK[a] - RESOURCE_PLAN_RANK[b];
}

function normalizeDatabaseKind(
	value: string | undefined,
): DatabaseKind | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "none" || normalized === "no") return "none";
	if (
		normalized === "postgres" ||
		normalized === "postgresql" ||
		normalized === "pg"
	) {
		return "postgres";
	}
	if (normalized === "mysql") return "mysql";

	throw new InvalidArgumentError(
		'Invalid database choice. Use "none", "postgres", or "mysql".',
	);
}

function normalizeResourcePlan(
	value: string | undefined,
	kind: ResourceKind,
): ResourcePlan | undefined {
	if (!value) return undefined;
	const normalized = value.trim().toUpperCase() as ResourcePlan;
	const allowed = RESOURCE_TIER_ORDER[kind];
	if (allowed.includes(normalized)) return normalized;

	throw new InvalidArgumentError(
		`Invalid ${kind} plan. Use ${allowed.map((t) => `"${t.toLowerCase()}"`).join(", ")}.`,
	);
}

function formatResourceName(
	name: string,
	suffix: string,
	maxLength = 80,
): string {
	const value = `${name} ${suffix}`.trim();
	if (value.length <= maxLength) return value;

	const suffixWithSpace = ` ${suffix}`;
	const baseLength = Math.max(1, maxLength - suffixWithSpace.length);
	return `${name.slice(0, baseLength).trim()}${suffixWithSpace}`;
}

function generateResourceSlug(appName: string, suffix: string): string {
	return toAppNameSlug(
		`${appName}-${suffix}-${Date.now().toString(36).slice(-6)}`,
	);
}

async function getApplicationDetails(client: any, applicationId: string) {
	return client.application.one.query({ applicationId });
}

function shouldUseLocalSource(
	app: any,
	context: { explicitApp?: boolean; linkedProject?: boolean },
): boolean {
	if (app?.sourceType === "drop") return true;
	if (!hasConfiguredSource(app)) return true;

	// Explicit app deployments should respect the app's configured source.
	if (context.explicitApp) return false;

	// Linked non-drop projects usually represent dashboard/git deployments.
	if (context.linkedProject) return false;

	return false;
}

async function promptForLocalSourceIfNeeded(app: any): Promise<boolean> {
	if (app?.sourceType === "drop" || !hasConfiguredSource(app)) return true;

	if (shouldSkipConfirmation()) return false;

	const message = `${app.name} already has a ${app.sourceType} source configured.`;
	if (!isJsonMode()) {
		log("");
		log(
			`${colors.bold(app.name)} already has a ${colors.cyan(app.sourceType)} source configured.`,
		);
	}
	return promptOrEmit<boolean>(
		{
			field: "source",
			kind: "confirm",
			question: `${message} Use the current directory as the deployment source instead?`,
			default: false,
			flag: "--source upload",
			context: {
				step: "source_override",
				appName: app.name,
				existingSourceType: app.sourceType,
			},
		},
		() =>
			confirm(
				"Use the current directory as the deployment source instead?",
				false,
			),
	);
}

function hasConfiguredSource(app: any): boolean {
	switch (app?.sourceType) {
		case "drop":
			return Boolean(app.dropSourceObjectName);
		case "github":
			return Boolean(
				(app.owner && app.repository) ||
					app.github?.repository ||
					app.github?.owner,
			);
		case "gitlab":
			return Boolean(app.gitlabRepository || app.gitlab?.gitlabRepository);
		case "bitbucket":
			return Boolean(
				app.bitbucketRepository || app.bitbucket?.bitbucketRepository,
			);
		case "gitea":
			return Boolean(app.giteaRepository || app.gitea?.giteaRepository);
		case "git":
			return Boolean(app.customGitUrl || app.gitUrl);
		case "dockerfileUpload":
			return Boolean(app.dockerfileContent);
		case "dockerhub":
			return Boolean(app.dockerHubImage);
		default:
			return false;
	}
}

/**
 * Whether an app redeploys from a connected repository rather than from an
 * uploaded folder.
 *
 * Listed positively from the platform's `sourceType` enum (`git`, `github`,
 * `gitea`, `drop`, `gitlab`, `bitbucket`, `dockerfileUpload`, `dockerhub`) so a
 * value this CLI has never heard of is treated as "not Git" and nothing is
 * blocked on a guess. `bitbucket` and `gitea` are retired for new connections
 * but still exist on older apps, and those apps still deploy on push - so they
 * belong here.
 */
export function isGitSourced(sourceType: string | null | undefined): boolean {
	if (!sourceType) return false;
	return ["git", "github", "gitlab", "bitbucket", "gitea"].includes(
		sourceType.trim().toLowerCase(),
	);
}

/** Repository fields an application carries once a git source is really connected. */
export interface AppGitSourceDetail {
	sourceType?: string | null;
	repository?: string | null;
	customGitUrl?: string | null;
	gitlabRepository?: string | null;
	gitlabProjectId?: number | string | null;
	bitbucketRepository?: string | null;
	giteaRepository?: string | null;
}

function present(value: unknown): boolean {
	return value !== null && value !== undefined && String(value).trim() !== "";
}

/**
 * True only when `app` has a real repository behind its git sourceType. The
 * platform creates every app with `sourceType: github` before any source is
 * chosen, so the type alone says nothing about push-to-deploy.
 */
export function hasConnectedGitRepository(app: AppGitSourceDetail): boolean {
	if (!isGitSourced(app.sourceType)) return false;
	return [
		app.repository,
		app.customGitUrl,
		app.gitlabRepository,
		app.gitlabProjectId,
		app.bitbucketRepository,
		app.giteaRepository,
	].some(present);
}

/**
 * Whether `tarout up` must refuse to replace an app's source with an upload.
 * Only an app the caller REUSED can have push-to-deploy worth protecting; an
 * app created in this same run has no source yet, and refusing it broke every
 * first `tarout up` (2026-09-23). An explicit `--source upload` always wins.
 */
export function shouldRefuseUploadOverGitSource(input: {
	explicitSource: boolean;
	reused: boolean;
	app: AppGitSourceDetail;
}): boolean {
	if (input.explicitSource || !input.reused) return false;
	return hasConnectedGitRepository(input.app);
}

const TRANSIENT_NETWORK_CODES = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"EPIPE",
	"ENOTFOUND",
	"EAI_AGAIN",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
]);

/**
 * A failure of the transport rather than an answer from the API: fetch
 * rejected, the socket dropped, or an edge/proxy returned an HTML error page
 * where JSON was expected. Worth retrying while polling a deploy the server
 * keeps running regardless.
 */
export function isTransientNetworkError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const cause = (error as { cause?: { code?: string } }).cause;
	if (cause?.code && TRANSIENT_NETWORK_CODES.has(cause.code)) return true;
	const message = error.message ?? "";
	return (
		message === "fetch failed" ||
		/Unexpected token '<'/.test(message) ||
		/\b(502|503|504)\b/.test(message) ||
		/socket hang up|network error|other side closed/i.test(message)
	);
}

/** How long a terminal deploy waits for the GitHub connection to finish. */
const GITHUB_CONNECT_WAIT_MS = 10 * 60 * 1000;

export interface GitHubConnectOptions {
	/**
	 * When no GitHub connection can read the repo, offer to open Tarout's GitHub
	 * setup page and wait for it, then bind. Only a person at a terminal is
	 * asked: agents and scripts are never blocked on a browser flow mid-deploy
	 * (their tool call would time out under the build), so their deploy uploads
	 * and the final result names the connect command instead.
	 */
	offerInstall?: boolean;
	/** Test seams. */
	interactive?: boolean;
	wait?: typeof waitForRepoAccess;
}

function canAskToConnectGitHub(): boolean {
	return (
		!isJsonMode() &&
		!isNonInteractiveMode() &&
		!shouldSkipConfirmation() &&
		Boolean(process.stdin.isTTY) &&
		canLaunchBrowser() &&
		!browserLaunchSuppressed()
	);
}

/**
 * Bind this project's GitHub remote to `app` so pushes auto-deploy, instead of
 * uploading a source zip.
 *
 * Returns true only when the app is now Git-sourced. Every miss (no remote, a
 * non-GitHub remote, a detached HEAD, no GitHub connection that can read the
 * repo, or a failed mutation) returns false so the caller falls back to the
 * upload path, and says so: an app that quietly stays on upload keeps serving
 * whatever was last uploaded while every push goes nowhere.
 */
export async function tryConnectGitHubSource(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	app: AppSummary,
	inspection: ProjectInspection,
	opts: GitHubConnectOptions = {},
): Promise<boolean> {
	const repo = inspection.git.githubRepo;
	const branch = inspection.git.branch;
	if (!repo || !branch) return false;

	let lookup: RepoAccessLookup;
	try {
		lookup = await findRepoAccess(client, repo);
	} catch {
		return false;
	}

	let access = lookup.access;
	if (
		!access &&
		opts.offerInstall &&
		(opts.interactive ?? canAskToConnectGitHub())
	) {
		access = await askToConnectGitHub(
			client,
			repo,
			lookup.providers,
			opts.wait ?? waitForRepoAccess,
		);
	}
	if (!access) {
		emitGitHubConnectHint(repo, branch, app, lookup.providers);
		return false;
	}

	return bindGitHubRepo(client, app, access, branch);
}

/**
 * Point `app` at a GitHub repository the org can read. Callers prove access
 * first (see findRepoAccess): the mutation itself does not check, and it
 * clears the app's uploaded source.
 */
export async function bindGitHubRepo(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	app: AppSummary,
	access: RepoAccess,
	branch: string,
): Promise<boolean> {
	const repository = `${access.owner}/${access.repository}`;
	const _spinner = startSpinner(`Connecting ${repository} (${branch})...`);
	try {
		await client.application.saveGithubProvider.mutate({
			applicationId: app.applicationId,
			repository: access.repository,
			owner: access.owner,
			branch,
			buildPath: "/",
			githubId: access.githubId,
			watchPaths: [],
			enableSubmodules: false,
		});
	} catch {
		failSpinner("Couldn't connect the GitHub repository, uploading instead.");
		return false;
	}

	succeedSpinner(`Connected ${repository} (${branch}).`);
	if (isJsonMode()) {
		outputJsonLine({
			type: "event",
			event: "github_connected",
			repository,
			branch,
		});
	} else {
		log(
			`Pushes to ${colors.cyan(branch)} now redeploy automatically. Work that is not pushed is not deployed.`,
		);
	}
	return true;
}

async function askToConnectGitHub(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	repo: { owner: string; repository: string },
	providers: number,
	wait: typeof waitForRepoAccess,
): Promise<RepoAccess | undefined> {
	const name = `${repo.owner}/${repo.repository}`;
	log("");
	log(
		providers === 0
			? `This folder tracks ${colors.cyan(name)}, but your organization has not connected GitHub, so pushes would not deploy.`
			: `This folder tracks ${colors.cyan(name)}, but your GitHub connection does not include that repository, so pushes would not deploy.`,
	);
	const yes = await confirm("Connect GitHub now so every push deploys?", true);
	if (!yes) return undefined;

	const access = await wait(client, repo, {
		timeoutMs: GITHUB_CONNECT_WAIT_MS,
		onWaiting: () => {
			startSpinner(
				providers === 0
					? "Waiting for GitHub. Finish connecting it in the browser..."
					: `Waiting for GitHub. Grant access to ${name} in the browser...`,
			);
		},
	});
	if (access) {
		succeedSpinner(`GitHub can read ${name}.`);
	} else {
		failSpinner("GitHub was not connected in time, uploading this folder instead.");
	}
	return access;
}

/** Said on every miss: the deploy is about to upload a folder that has a GitHub home. */
function emitGitHubConnectHint(
	repo: { owner: string; repository: string },
	branch: string,
	app: AppSummary,
	providers: number,
): void {
	const name = `${repo.owner}/${repo.repository}`;
	const next = `tarout providers github connect --wait --app ${app.applicationId}`;
	const reason = providers === 0 ? "no_github_connection" : "repo_not_accessible";
	if (isJsonMode()) {
		outputJsonLine({
			type: "event",
			event: "github_connect_available",
			repository: name,
			branch,
			reason,
			url: gitHubSetupUrl(),
			next,
		});
		return;
	}
	log("");
	log(
		colors.warn(
			reason === "no_github_connection"
				? `${name} is not connected to Tarout, so this deploy uploads this folder and pushes will not deploy.`
				: `Your GitHub connection cannot read ${name}, so this deploy uploads this folder and pushes will not deploy.`,
		),
	);
	log(`  Put it on push-to-deploy: ${colors.dim(next)}`);
	log("");
}

/**
 * What a deploy that builds from GitHub will leave out of this folder. Only
 * computed when the app builds the repository this folder tracks; for any
 * other app the local working copy says nothing about the build.
 */
export async function gitDeployWarnings(
	// biome-ignore lint/suspicious/noExplicitAny: untyped tRPC proxy client.
	client: any,
	applicationId: string,
	inspection: ProjectInspection,
	cwd: string = process.cwd(),
): Promise<string[]> {
	const local = inspection.git.githubRepo;
	if (!local) return [];
	let detail: {
		sourceType?: string | null;
		owner?: string | null;
		repository?: string | null;
		branch?: string | null;
	};
	try {
		detail = await client.application.one.query({ applicationId });
	} catch {
		return [];
	}
	if (
		detail?.sourceType !== "github" ||
		!detail.owner ||
		!detail.repository ||
		!detail.branch
	) {
		return [];
	}
	const builds = `${detail.owner}/${detail.repository}`.toLowerCase();
	if (builds !== `${local.owner}/${local.repository}`.toLowerCase()) return [];
	const state = await readLocalGitState(
		cwd,
		detail.branch,
		inspection.git.branch,
		local,
	);
	return unshippedWorkWarnings(state, detail.branch);
}

export function emitDeployWarnings(warnings: string[]): void {
	if (warnings.length === 0) return;
	if (isJsonMode()) {
		outputJsonLine({ type: "event", event: "unshipped_changes", warnings });
		return;
	}
	log("");
	for (const warning of warnings) log(colors.warn(`! ${warning}`));
	log("");
}

export async function uploadCurrentDirectorySource(
	client: any,
	applicationId: string,
	appName: string,
	sourceDirectory = process.cwd(),
): Promise<void> {
	const archivePath = await createSourceArchive(sourceDirectory);
	const archiveDir = dirname(archivePath);

	try {
		const { size } = statSync(archivePath);
		const fileName = `${toAppNameSlug(appName)}.zip`;

		const _uploadUrlSpinner = startSpinner("Preparing source upload...");
		const upload = await client.application.getDropUploadUrl.mutate({
			applicationId,
			fileName,
			fileSize: size,
			contentType: DROP_UPLOAD_CONTENT_TYPE,
		});
		succeedSpinner();

		const _uploadSpinner = startSpinner(
			`Uploading source archive (${formatBytes(size)})...`,
		);
		const response = await fetch(upload.uploadUrl, {
			method: "PUT",
			body: createReadStream(archivePath) as any,
			headers: {
				"Content-Length": String(size),
			},
			duplex: "half",
		} as any);

		if (!response.ok) {
			const body = await response.text().catch(() => "");
			throw new Error(`Upload failed (${response.status}): ${body}`);
		}
		succeedSpinner("Source uploaded!");

		const _completeSpinner = startSpinner("Finalizing source...");
		await client.application.completeDropUpload.mutate({
			applicationId,
			objectName: upload.objectName,
			fileName,
			fileSize: size,
			dropBuildPath: "/",
		});
		succeedSpinner("Source ready for deployment.");
	} finally {
		rmSync(archiveDir, { recursive: true, force: true });
	}
}

export async function createSourceArchive(
	sourceDirectory = process.cwd(),
): Promise<string> {
	// Last chokepoint before a whole directory is zipped and uploaded, so every
	// caller (`tarout up`, `tarout deploy`, the MCP `deploy` tool) is covered by
	// the same rule: never archive $HOME, a filesystem root, or a credential dir.
	const unsafe = unsafeDeployDirectory(sourceDirectory);
	if (unsafe) throw new InvalidArgumentError(unsafe);

	const tempDir = mkdtempSync(join(tmpdir(), "tarout-source-"));
	const archivePath = join(tempDir, "source.zip");

	const excludes = [
		".git/*",
		"*/.git/*",
		".tarout/*",
		"*/.tarout/*",
		".next/*",
		"*/.next/*",
		"dist/*",
		"*/dist/*",
		"build/*",
		"*/build/*",
		"coverage/*",
		"*/coverage/*",
		"node_modules/*",
		"*/node_modules/*",
		".env",
		".env.*",
		"*/.env",
		"*/.env.*",
		"*.log",
	];

	const _spinner = startSpinner("Packaging current directory...");
	try {
		await execFileAsync("zip", ["-qry", archivePath, ".", "-x", ...excludes], {
			cwd: sourceDirectory,
			maxBuffer: 1024 * 1024,
		});
		succeedSpinner("Source packaged.");
		return archivePath;
	} catch (err) {
		failSpinner("Failed to package source.");
		rmSync(tempDir, { recursive: true, force: true });

		if (
			err instanceof Error &&
			("code" in err ? (err as { code?: string }).code === "ENOENT" : false)
		) {
			throw new InvalidArgumentError(
				"The 'zip' command is required to upload a local directory. Install zip or connect a Git source in the Tarout dashboard.",
			);
		}

		throw err;
	}
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function registerDeployCommands(program: Command) {
	// Deploy command
	program
		.command("deploy")
		.argument("[app]", "Application ID or name")
		.option("--app <app>", "Same as the [app] argument (matches `tarout up`)")
		.description("Deploy an application")
		.option("--api-url <url>", "Custom API URL", "https://tarout.sa")
		.option(
			"--plan <plan>",
			"App hosting plan: free, shared, or dedicated (defaults to this project's tier)",
		)
		.option(
			"--source <source>",
			"Deployment source: auto, upload, configured, or connect",
		)
		.option(
			"--database <type>",
			"Provision a database: none, postgres, or mysql",
		)
		.option(
			"--database-plan <plan>",
			"Database plan: free, basic, plus, starter, standard, or pro (defaults to this project's entitled tier)",
		)
		.option(
			"--database-size <gb>",
			"Size of a newly created database in whole GB (defaults to all the space still free in its tier)",
		)
		.option("--skip-database", "Deploy without provisioning a database")
		.option("--storage", "Provision file storage and attach it to the app")
		.option(
			"--storage-plan <plan>",
			"Storage plan: free, starter, standard, or pro (defaults to this project's entitled tier)",
		)
		.option("--skip-storage", "Deploy without provisioning file storage")
		.option(
			"--reuse-database <ref>",
			"Reuse an existing database in this project: <id>, <name>, or 'auto' (exactly one match)",
		)
		.option(
			"--reuse-storage <ref>",
			"Reuse an existing storage bucket in this project: <id>, <name>, or 'auto' (exactly one match)",
		)
		.option(
			"--new-app",
			"Create a new app instead of being prompted to reuse an existing one",
		)
		.option(
			"--name <name>",
			"Name for a newly created app (defaults to the directory name)",
		)
		.option("--token <token>", "API token to use for this deployment")
		.option("-r, --region <region>", "Deployment region", DEFAULT_REGION)
		.option("--description <text>", "Description for a newly created app")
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
		.option("-w, --wait", "Wait for deployment to complete and stream logs")
		.option("--watch", "Alias for --wait")
		.option(
			"--no-agent-setup",
			"Don't auto-write the agent permission allowlist (CLAUDE.md / .claude/settings.local.json) on first run",
		)
		.action(async (appIdentifier, options: DeployOptions) => {
			try {
				appIdentifier ??= (options as DeployOptions & { app?: string }).app;
				resolveNewDatabaseSize(options);

				// Onboarding step 0: in agent mode, grant the agent permission to run
				// tarout commands (idempotent) before deploying.
				ensureAgentSetup(process.cwd(), options.agentSetup === false);

				const inspection = inspectCurrentProject();
				printProjectInspection(inspection);

				const profile = await ensureAuthenticatedForDeploy(options);
				await confirmRegion(options.region);

				const client = getApiClient();
				const sourcePreference = await resolveSourcePreference(
					options,
					inspection,
				);
				if (sourcePreference === "connect") {
					await openGitProviderSetup();
					return;
				}

				// Provision + deploy. A tier/entitlement gate is cleared inline (an
				// interactive upgrade picker that waits for payment confirmation) and
				// the deploy resumes on the new plan — no manual re-run.
				await deployResolvedTarget(
					client,
					profile,
					appIdentifier,
					options,
					inspection,
					sourcePreference,
				);
			} catch (err) {
				handleError(err);
			}
		});

	// Deploy status command
	program
		.command("deploy:status")
		.argument("<app>", "Application ID or name")
		.description("Check deployment status")
		.action(async (appIdentifier) => {
			try {
				if (!isLoggedIn()) throw new AuthError();

				const client = getApiClient();

				// Find the application
				const _spinner = startSpinner("Fetching status...");
				const apps: AppSummary[] =
					await client.application.allByOrganization.query();
				const appSummary = findApp(apps, appIdentifier);

				if (!appSummary) {
					failSpinner();
					const suggestions = findSimilar(
						appIdentifier,
						apps.map((a) => a.name),
					);
					throw new NotFoundError("Application", appIdentifier, suggestions);
				}

				const app = await client.application.one.query({
					applicationId: appSummary.applicationId,
				});

				const cloudStatus = await client.application.getDeploymentStatus.query({
					applicationId: appSummary.applicationId,
				});

				succeedSpinner();

				if (isJsonMode()) {
					outputData({
						applicationId: app.applicationId,
						name: app.name,
						status: app.applicationStatus,
						url:
							formatAppUrl(app.appSubdomain) ??
							formatAppUrl(app.domain?.[0]?.host),
						cloudStatus,
					});
					return;
				}

				log("");
				log(`${colors.bold(app.name)}`);
				log("");
				log(`Status: ${getStatusBadge(app.applicationStatus)}`);

				const appUrl =
					formatAppUrl(app.appSubdomain) ?? formatAppUrl(app.domain?.[0]?.host);
				if (appUrl) {
					log(`URL: ${colors.cyan(appUrl)}`);
				}

				// getDeploymentStatus returns { status, publicUrl, createdAt,
				// deployed } (or null); it has no provider/region/updatedAt.
				if (cloudStatus) {
					log(
						`Deployed: ${cloudStatus.deployed ? "yes" : colors.dim("not deployed yet")}`,
					);
				}
				if (app.region) log(`Region: ${app.region}`);
				try {
					const [latest] = (await client.deployment.all.query({
						applicationId: appSummary.applicationId,
					})) as DeploymentSummary[];
					if (latest) {
						log(
							`Last deployment: ${getStatusBadge(latest.status)} ${colors.dim(`${formatDate(latest.createdAt)} (${latest.deploymentId})`)}`,
						);
					}
				} catch {
					// Optional detail; the status above already answered.
				}

				log("");
			} catch (err) {
				handleError(err);
			}
		});

	// Deploy cancel command
	program
		.command("deploy:cancel")
		.argument("<app>", "Application ID or name")
		.description("Cancel a running deployment")
		.action(async (appIdentifier) => {
			try {
				if (!isLoggedIn()) throw new AuthError();

				const client = getApiClient();

				// Find the application
				const _spinner = startSpinner("Cancelling deployment...");
				const apps: AppSummary[] =
					await client.application.allByOrganization.query();
				const app = findApp(apps, appIdentifier);

				if (!app) {
					failSpinner();
					const suggestions = findSimilar(
						appIdentifier,
						apps.map((a) => a.name),
					);
					throw new NotFoundError("Application", appIdentifier, suggestions);
				}

				await client.application.cancelDeployment.mutate({
					applicationId: app.applicationId,
				});

				succeedSpinner("Deployment cancelled");

				if (isJsonMode()) {
					outputData({ cancelled: true, applicationId: app.applicationId });
				}
			} catch (err) {
				handleError(err);
			}
		});

	// Deploy list command
	program
		.command("deploy:list")
		.argument("<app>", "Application ID or name")
		.description("List recent deployments")
		.option("-n, --limit <number>", "Number of deployments to show", "10")
		.action(async (appIdentifier, options) => {
			try {
				if (!isLoggedIn()) throw new AuthError();

				const client = getApiClient();

				// Find the application
				const _spinner = startSpinner("Fetching deployments...");
				const apps: AppSummary[] =
					await client.application.allByOrganization.query();
				const appSummary = findApp(apps, appIdentifier);

				if (!appSummary) {
					failSpinner();
					const suggestions = findSimilar(
						appIdentifier,
						apps.map((a) => a.name),
					);
					throw new NotFoundError("Application", appIdentifier, suggestions);
				}

				// Get deployments
				const deployments: DeploymentSummary[] =
					await client.deployment.all.query({
						applicationId: appSummary.applicationId,
					});

				succeedSpinner();

				const limitedDeployments = deployments.slice(
					0,
					Number.parseInt(options.limit, 10),
				);

				if (isJsonMode()) {
					outputData(limitedDeployments);
					return;
				}

				if (limitedDeployments.length === 0) {
					log("");
					log("No deployments found.");
					log("");
					log(
						`Deploy with: ${colors.dim(`tarout deploy ${appSummary.applicationId.slice(0, 8)}`)}`,
					);
					return;
				}

				log("");
				table(
					["ID", "STATUS", "TITLE", "CREATED"],
					// Full ids: deploy:logs and deployment.one match exactly.
					limitedDeployments.map((d: any) => [
						colors.cyan(d.deploymentId),
						getStatusBadge(d.status),
						d.title || colors.dim("-"),
						formatDate(d.createdAt),
					]),
				);
				log("");
				log(
					colors.dim(
						`${limitedDeployments.length} deployment${limitedDeployments.length === 1 ? "" : "s"}`,
					),
				);
			} catch (err) {
				handleError(err);
			}
		});

	// Deploy logs command - view logs for a specific deployment
	program
		.command("deploy:logs")
		.argument("<deployment-id>", "Deployment ID")
		.description("View deployment logs")
		.option(
			"-f, --follow",
			"Stream logs in real-time (for running deployments)",
		)
		.option("--no-stream", "Fetch logs via HTTP instead of WebSocket")
		.action(async (deploymentId, options) => {
			try {
				if (!isLoggedIn()) throw new AuthError();

				const client = getApiClient();

				// Get deployment details
				const _spinner = startSpinner("Fetching deployment...");
				let deployment: any;
				try {
					deployment = await client.deployment.one.query({ deploymentId });
				} catch {
					// Deployment not found. The lookup is exact, so a short id
					// copied from an older `deploy:list` never matches.
					failSpinner();
					throw new NotFoundError("Deployment", deploymentId, [
						"Pass the full deployment id: tarout deploy:list <app>",
					]);
				}

				succeedSpinner();

				const isRunning = deployment.status === "running";

				// Determine whether to stream or fetch
				const shouldStream =
					options.follow || (isRunning && options.stream !== false);

				if (shouldStream && deployment.logPath) {
					// Stream logs via WebSocket
					log("");
					log(
						colors.dim(
							`Streaming logs for deployment ${colors.cyan(deployment.deploymentId.slice(0, 8))}...`,
						),
					);
					log(colors.dim("Press Ctrl+C to stop"));
					log("");

					const logLines: string[] = [];
					const errors: string[] = [];
					let finalStatus = deployment.status;

					const { cleanup, done } = streamDeploymentLogs(
						deployment.deploymentId,
						{
							onData: (line) => {
								logLines.push(line);
								if (isErrorLine(line)) {
									errors.push(line);
								}
								if (!isJsonMode()) {
									printLogLine(line);
								}
							},
							onError: (error) => {
								if (!isJsonMode()) {
									log(colors.error(`WebSocket error: ${error.message}`));
								}
							},
						},
					);

					// Handle Ctrl+C gracefully
					process.on("SIGINT", () => {
						cleanup();
						if (!isJsonMode()) {
							log("");
							log(colors.dim("Log streaming stopped"));
						}
						process.exit(0);
					});

					// Wait for stream to end (deployment complete or error)
					await done;

					// Get final deployment status
					const finalDeployment = await client.deployment.one.query({
						deploymentId,
					});
					finalStatus = finalDeployment.status;

					// Output JSON result if in JSON mode
					if (isJsonMode()) {
						const analysis =
							finalStatus === "error"
								? analyzeDeploymentError(logLines, finalDeployment.errorMessage)
								: undefined;

						outputData({
							deploymentId: deployment.deploymentId,
							status: finalStatus,
							logs: logLines,
							errors: errors.length > 0 ? errors : undefined,
							errorAnalysis: analysis,
							application: deployment.application,
						});
					} else {
						log("");
						log(
							`Final status: ${getStatusBadge(finalStatus)} ${finalStatus === "error" && finalDeployment.errorMessage ? `- ${finalDeployment.errorMessage}` : ""}`,
						);
					}
				} else {
					// Fetch logs via HTTP
					const logsResult = await client.deployment.getDeploymentLogs.query({
						deploymentId,
						offset: 0,
						limit: 5000,
					});

					if (isJsonMode()) {
						const errors = logsResult.lines.filter(isErrorLine);
						const analysis =
							deployment.status === "error"
								? analyzeDeploymentError(
										logsResult.lines,
										deployment.errorMessage,
									)
								: undefined;

						outputData({
							deploymentId: deployment.deploymentId,
							status: deployment.status,
							logs: logsResult.lines,
							totalLines: logsResult.totalLines,
							errors: errors.length > 0 ? errors : undefined,
							errorAnalysis: analysis,
							application: deployment.application,
						});
						return;
					}

					if (logsResult.lines.length === 0) {
						log("");
						log("No logs available for this deployment.");
						return;
					}

					log("");
					log(
						colors.dim(
							`Logs for deployment ${colors.cyan(deployment.deploymentId.slice(0, 8))} (${logsResult.totalLines} lines):`,
						),
					);
					log("");

					for (const line of logsResult.lines) {
						printLogLine(line);
					}

					if (logsResult.hasMore) {
						log("");
						log(
							colors.dim(
								`Showing ${logsResult.lines.length} of ${logsResult.totalLines} lines`,
							),
						);
					}

					log("");
					log(`Status: ${getStatusBadge(deployment.status)}`);
				}
			} catch (err) {
				handleError(err);
			}
		});

	// Deploy rollback command - rollback to a previous deployment
	program
		.command("deploy:rollback")
		.argument("<app>", "Application ID or name")
		.description("Rollback to a previous deployment")
		.option("--to <deployment-id>", "Specific deployment ID to rollback to")
		.option("--previous", "Rollback to the immediately previous deployment")
		.option("-w, --wait", "Wait for rollback to complete")
		.action(async (appIdentifier, options) => {
			try {
				if (!isLoggedIn()) throw new AuthError();

				const client = getApiClient();

				// Find the application
				const _spinner = startSpinner("Finding application...");
				const apps: AppSummary[] =
					await client.application.allByOrganization.query();
				const appSummary = findApp(apps, appIdentifier);

				if (!appSummary) {
					failSpinner();
					const suggestions = findSimilar(
						appIdentifier,
						apps.map((a) => a.name),
					);
					throw new NotFoundError("Application", appIdentifier, suggestions);
				}

				// Get deployments
				const deployments: DeploymentSummary[] =
					await client.deployment.all.query({
						applicationId: appSummary.applicationId,
					});

				succeedSpinner();

				// Filter to only successful deployments
				const successfulDeployments = deployments.filter(
					(d) => d.status === "done",
				);

				if (successfulDeployments.length === 0) {
					log("");
					log("No successful deployments found to rollback to.");
					return;
				}

				let targetDeploymentId: string;

				if (options.to) {
					// Use specific deployment ID (a unique prefix is accepted)
					targetDeploymentId = resolveDeploymentRef(
						successfulDeployments,
						options.to,
						"successful deployment",
					);
				} else if (options.previous) {
					// Use the second most recent successful deployment (first is current)
					if (successfulDeployments.length < 2) {
						log("");
						log("No previous deployment to rollback to.");
						log("There must be at least 2 successful deployments.");
						return;
					}

					targetDeploymentId = successfulDeployments[1].deploymentId;
				} else {
					// Interactive selection
					log("");
					log(
						`Select a deployment to rollback to for ${colors.cyan(appSummary.name)}:`,
					);
					log("");

					const choices = successfulDeployments
						.slice(0, 10)
						.map((d, index) => ({
							name: `${colors.cyan(d.deploymentId.slice(0, 8))} - ${d.title || "Deployment"} (${formatDate(d.createdAt)})${index === 0 ? colors.dim(" [current]") : ""}`,
							value: d.deploymentId,
						}));

					const { select } = await import("../utils/prompts.js");
					targetDeploymentId = await select("Select deployment:", choices, {
						field: "deployment",
						flag: "--to",
					});
				}

				// Confirm rollback
				if (shouldConfirmRollback()) {
					const targetDeployment = successfulDeployments.find(
						(d) => d.deploymentId === targetDeploymentId,
					);

					log("");
					log(`Rolling back ${colors.cyan(appSummary.name)} to:`);
					log(`  Deployment: ${colors.cyan(targetDeploymentId.slice(0, 8))}`);
					log(`  Title: ${targetDeployment?.title || "Deployment"}`);
					log(
						`  Created: ${
							targetDeployment
								? formatDate(targetDeployment.createdAt)
								: colors.dim("unknown")
						}`,
					);
					log("");

					const { confirm } = await import("../utils/prompts.js");
					const confirmed = await confirm(
						"Are you sure you want to rollback?",
						false,
						{
							field: "confirm_rollback",
							flag: "--yes",
							context: {
								deploymentId: targetDeploymentId,
								app: appSummary.name,
							},
						},
					);

					if (!confirmed) {
						log("Cancelled.");
						return;
					}
				}

				// Perform rollback
				const _rollbackSpinner = startSpinner("Initiating rollback...");

				const result = await client.deployment.rollback.mutate({
					applicationId: appSummary.applicationId,
					targetDeploymentId,
				});

				if (options.wait) {
					// Stream logs and wait for completion
					await streamDeploymentWithLogs(
						client,
						result.deploymentId,
						appSummary.name,
						appSummary.applicationId,
					);
					return;
				}

				succeedSpinner("Rollback initiated!");

				if (isJsonMode()) {
					outputData({
						deploymentId: result.deploymentId,
						rollbackFrom: targetDeploymentId,
						status: "running",
					});
				} else {
					quietOutput(result.deploymentId);
					log("");
					log(`Deployment ID: ${colors.cyan(result.deploymentId)}`);
					log(`Rolling back to: ${colors.dim(targetDeploymentId)}`);
					log("");
					log("Rollback is running in the background.");
					log(
						`Check status: ${colors.dim(`tarout deploy:status ${appSummary.applicationId.slice(0, 8)}`)}`,
					);
					log(
						`View logs: ${colors.dim(`tarout deploy:logs ${result.deploymentId}`)}`,
					);
					log("");
				}
			} catch (err) {
				handleError(err);
			}
		});

	// Retry a failed deployment WITHOUT rebuilding.
	//
	// A deployment can build a good image and then fail afterwards — the host
	// can't pull it, a registry token went stale, the target server hiccuped.
	// Deploying again from scratch in that situation re-resolves the commit,
	// re-runs preflight and re-enters the builder to arrive at the identical
	// image. This skips to the part that actually failed.
	program
		.command("deploy:retry")
		.argument("<app>", "Application ID or name")
		.description(
			"Retry a failed deployment using the image it already built (no rebuild)",
		)
		.option(
			"--deployment <id>",
			"Failed deployment to retry (defaults to the most recent failure)",
		)
		.option("-w, --wait", "Wait for the retry to complete")
		.action(async (appIdentifier, options) => {
			try {
				if (!isLoggedIn()) throw new AuthError();

				const client = getApiClient();

				const _spinner = startSpinner("Finding application...");
				const apps: AppSummary[] =
					await client.application.allByOrganization.query();
				const appSummary = findApp(apps, appIdentifier);
				if (!appSummary) {
					failSpinner();
					const suggestions = findSimilar(
						appIdentifier,
						apps.map((a) => a.name),
					);
					throw new NotFoundError("Application", appIdentifier, suggestions);
				}

				const deployments: DeploymentSummary[] =
					await client.deployment.all.query({
						applicationId: appSummary.applicationId,
					});
				succeedSpinner();

				let targetDeploymentId: string | undefined = options.deployment
					? resolveDeploymentRef(deployments, options.deployment, "deployment")
					: undefined;
				if (!targetDeploymentId) {
					// Most recent failure. `deployment.all` is newest-first, and the
					// server rejects anything that isn't actually failed, so a wrong
					// guess here fails loudly rather than redeploying the wrong thing.
					const lastFailed = deployments.find((d) => d.status === "error");
					if (!lastFailed) {
						throw new NotFoundError(
							"Failed deployment",
							appSummary.name,
							[],
						);
					}
					targetDeploymentId = lastFailed.deploymentId;
				}

				const _retrySpinner = startSpinner("Retrying deployment...");
				const result = await client.deployment.retry.mutate({
					applicationId: appSummary.applicationId,
					deploymentId: targetDeploymentId,
				});

				if (options.wait) {
					await streamDeploymentWithLogs(
						client,
						result.deploymentId,
						appSummary.name,
						appSummary.applicationId,
					);
					return;
				}

				succeedSpinner("Retry started — reusing the existing image.");

				if (isJsonMode()) {
					outputData({
						deploymentId: result.deploymentId,
						retryOf: targetDeploymentId,
						reusedImage: true,
						status: "running",
					});
				} else {
					quietOutput(result.deploymentId);
					log("");
					log(`Deployment ID: ${colors.cyan(result.deploymentId)}`);
					log(
						`Reusing the image from: ${colors.dim(targetDeploymentId)}`,
					);
					log("");
					log("No rebuild needed — only the deploy step runs again.");
					log(
						`Check status: ${colors.dim(`tarout deploy:status ${appSummary.applicationId.slice(0, 8)}`)}`,
					);
					log("");
				}
			} catch (err) {
				handleError(err);
			}
		});

	// NOTE: `deploy:list-by-type` was removed. It duplicated `deploy:list`, and
	// its source-type filter (git/upload/docker) was never a server capability —
	// `deployment.allByType` filters by resource KIND (application /
	// previewDeployment / backup), not deploy source. Use `deploy:list`.
}

// Register logs command separately
export function registerLogsCommand(program: Command) {
	program
		.command("logs")
		.argument("<app>", "Application ID or name")
		.description("View application logs")
		.option(
			"-l, --level <level>",
			"Log level (ALL, ERROR, WARN, INFO, DEBUG)",
			"ALL",
		)
		.option(
			"-f, --follow",
			"Follow logs continuously (polls; Ctrl+C to stop)",
		)
		.option("-n, --limit <number>", "Number of logs to show", "100")
		.option("--since <duration>", "Show logs since: 1h, 6h, 24h, 7d, all")
		.action(async (appIdentifier, options) => {
			try {
				if (!isLoggedIn()) throw new AuthError();

				const timeRange = options.since || "all";
				if (!["1h", "6h", "24h", "7d", "all"].includes(timeRange)) {
					throw new InvalidArgumentError(
						"--since must be one of: 1h, 6h, 24h, 7d, all.",
					);
				}

				const lineLimit = Number.parseInt(options.limit || "100");
				if (
					!Number.isInteger(lineLimit) ||
					lineLimit < 10 ||
					lineLimit > 5000
				) {
					throw new InvalidArgumentError(
						"--limit must be an integer between 10 and 5000.",
					);
				}

				const level = String(options.level || "ALL").toUpperCase();
				if (
					![
						"ALL",
						"ERROR",
						"WARN",
						"INFO",
						"DEBUG",
						"TRACE",
						"UNKNOWN",
					].includes(level)
				) {
					throw new InvalidArgumentError(
						"--level must be one of: ALL, ERROR, WARN, INFO, DEBUG, TRACE, UNKNOWN.",
					);
				}

				const client = getApiClient();
				const _spinner = startSpinner("Fetching application logs...");
				const apps = await client.application.allByOrganization.query();
				const appList = Array.isArray(apps)
					? apps
					: (apps as any)?.applications || [];
				const app = findApp(appList, appIdentifier);
				if (!app) {
					failSpinner();
					throw new NotFoundError("Application", appIdentifier);
				}

				const logQuery: RuntimeLogQuery = {
					applicationId: app.applicationId,
					lines: lineLimit,
					level: level as RuntimeLogQuery["level"],
					timeRange: timeRange as RuntimeLogQuery["timeRange"],
				};

				if (options.follow) {
					// --follow never returns on its own; it exits via SIGINT.
					succeedSpinner();
					await followApplicationLogs(client, logQuery, app.name);
					return;
				}

				const result =
					await client.application.getApplicationLogs.query(logQuery);
				succeedSpinner();

				if (isJsonMode()) {
					outputData(result);
					return;
				}

				const logs = result?.logs || [];
				if (!logs.length) {
					log(`\nNo logs found for ${colors.cyan(app.name)}.\n`);
					return;
				}
				log("");
				for (const entry of logs) {
					const timestamp = entry.timestamp
						? `${colors.dim(new Date(entry.timestamp).toLocaleTimeString())} `
						: "";
					log(
						`${timestamp}${entry.level || "UNKNOWN"} ${entry.message || entry.raw || ""}`,
					);
				}
				log("");
			} catch (err) {
				handleError(err);
			}
		});
}

// Helper functions
/**
 * Resolve a deployment id, or a unique prefix of one, against `deployments`.
 * Deployment ids are exact-match on the server, and the CLI used to print
 * 8-character prefixes, so accept a prefix but refuse one that is ambiguous
 * rather than acting on whichever row happened to come first.
 */
export function resolveDeploymentRef(
	deployments: Array<{ deploymentId: string }>,
	ref: string,
	label = "deployment",
): string {
	const wanted = ref.trim();
	const exact = deployments.find((d) => d.deploymentId === wanted);
	if (exact) return exact.deploymentId;
	const matches = wanted
		? deployments.filter((d) => d.deploymentId.startsWith(wanted))
		: [];
	if (matches.length === 1) return matches[0].deploymentId;
	if (matches.length > 1) {
		throw new InvalidArgumentError(
			`"${ref}" matches ${matches.length} deployments (${matches
				.slice(0, 5)
				.map((d) => d.deploymentId)
				.join(", ")}). Pass more characters or the full id.`,
		);
	}
	throw new NotFoundError(label.charAt(0).toUpperCase() + label.slice(1), ref, [
		"List deployment ids with: tarout deploy:list <app>",
	]);
}

export function findApp(apps: AppSummary[], identifier: string) {
	const lowerIdentifier = identifier.toLowerCase();

	return apps.find(
		(app) =>
			app.applicationId === identifier ||
			app.applicationId.startsWith(identifier) ||
			app.name.toLowerCase() === lowerIdentifier ||
			app.appName?.toLowerCase() === lowerIdentifier,
	);
}

function formatDate(date: Date | string): string {
	const d = new Date(date);
	return d.toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Input accepted by `application.getApplicationLogs`. */
interface RuntimeLogQuery {
	applicationId: string;
	lines: number;
	level: "ALL" | "ERROR" | "WARN" | "INFO" | "DEBUG" | "TRACE" | "UNKNOWN";
	timeRange: "1h" | "6h" | "24h" | "7d" | "all";
}

/** One entry as returned by `application.getApplicationLogs`. */
interface RuntimeLogEntry {
	timestamp?: string | null;
	level?: string | null;
	message?: string | null;
	raw?: string | null;
}

/**
 * Poll interval for `tarout logs --follow`.
 *
 * Runtime (container) logs have NO streaming source: unlike build logs — which
 * ride the /listen-deployment WebSocket — the platform only exposes the
 * `application.getApplicationLogs` query, which asks Coolify for a `docker logs`
 * snapshot. The dashboard's own follow toggle polls that same query (every 2s),
 * so the CLI polls too. 3s matches the deploy-wait poll interval used elsewhere
 * in this file and keeps one long-lived tail from hammering Coolify.
 * Hardcoded on purpose: no env var (hard project rule).
 */
const RUNTIME_LOG_POLL_INTERVAL_MS = 3000;

/**
 * Consecutive poll failures tolerated before giving up. A tail is long-lived,
 * so a single transient network/gateway blip must not kill it — but a genuinely
 * broken connection should still surface instead of spinning forever.
 */
const RUNTIME_LOG_MAX_CONSECUTIVE_ERRORS = 3;

/**
 * Stable identity per log line, so `--follow` can print only what is new.
 *
 * The procedure returns a rolling window of the last N container lines with no
 * cursor and no ids, so consecutive polls overlap heavily. Identical lines can
 * legitimately repeat inside a single window (same timestamp resolution, same
 * message), so the key carries an occurrence index — the 2nd "listening on
 * :3000" in a window is a different line from the 1st. Ordering is never
 * assumed: keys are matched by value, not by position.
 */
function runtimeLogKeys(entries: RuntimeLogEntry[]): string[] {
	const counts = new Map<string, number>();
	return entries.map((entry) => {
		const base = `${entry.timestamp ?? ""}|${entry.level ?? ""}|${
			entry.message ?? entry.raw ?? ""
		}`;
		const seen = counts.get(base) ?? 0;
		counts.set(base, seen + 1);
		return `${base}#${seen}`;
	});
}

function emitRuntimeLogEntry(entry: RuntimeLogEntry): void {
	if (isJsonMode()) {
		// JSON Lines: one object per line, written as it arrives. A follow
		// stream never ends, so buffering into the usual single `outputData`
		// envelope would hand an agent nothing at all.
		outputJsonLine({ type: "log", ...entry });
		return;
	}
	const timestamp = entry.timestamp
		? `${colors.dim(new Date(entry.timestamp).toLocaleTimeString())} `
		: "";
	log(
		`${timestamp}${entry.level || "UNKNOWN"} ${entry.message || entry.raw || ""}`,
	);
}

/**
 * `tarout logs --follow`: poll runtime logs and print only new lines.
 * Runs until Ctrl+C (or an unrecoverable API failure).
 */
async function followApplicationLogs(
	client: any,
	logQuery: RuntimeLogQuery,
	appName: string,
): Promise<void> {
	if (!isJsonMode()) {
		log("");
		log(
			colors.dim(
				`Following logs for ${colors.cyan(appName)} (polling every ${
					RUNTIME_LOG_POLL_INTERVAL_MS / 1000
				}s)`,
			),
		);
		log(colors.dim("Press Ctrl+C to stop"));
		log("");
	}

	// Ctrl+C ends the tail like `tail -f` does: exit 0, no stack trace. Same
	// idiom as the deploy:logs WebSocket stream above.
	process.on("SIGINT", () => {
		if (!isJsonMode()) {
			log("");
			log(colors.dim("Log following stopped"));
		}
		process.exit(0);
	});

	// Keys seen in the previous poll's window; null until the first successful
	// poll, which prints the whole snapshot (again, like `tail -f`).
	let seenKeys: Set<string> | null = null;
	let consecutiveErrors = 0;

	for (;;) {
		let entries: RuntimeLogEntry[];
		try {
			const result =
				await client.application.getApplicationLogs.query(logQuery);
			entries = result?.logs || [];
			consecutiveErrors = 0;
		} catch (err) {
			consecutiveErrors++;
			if (consecutiveErrors >= RUNTIME_LOG_MAX_CONSECUTIVE_ERRORS) throw err;
			await sleep(RUNTIME_LOG_POLL_INTERVAL_MS);
			continue;
		}

		if (entries.length > 0) {
			const keys = runtimeLogKeys(entries);
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i];
				const key = keys[i];
				if (!entry || key === undefined) continue;
				if (seenKeys === null || !seenKeys.has(key)) {
					emitRuntimeLogEntry(entry);
				}
			}
			// Replace rather than grow: the window is capped at `lines`, so
			// anything absent from this poll has already scrolled out of the
			// container's buffer and cannot reappear. Keeps memory flat on a
			// tail that runs for hours.
			seenKeys = new Set(keys);
		}
		// An empty result is deliberately NOT treated as "the log was cleared":
		// getApplicationLogs swallows Coolify errors and returns `logs: []`, so
		// resetting seenKeys here would reprint the entire window on recovery.

		await sleep(RUNTIME_LOG_POLL_INTERVAL_MS);
	}
}

/**
 * Stream deployment logs and wait for completion.
 * Used by `deploy --wait` to show real-time logs.
 */
/**
 * Human-friendly label for the server-side deployment `phase` (queued →
 * provider_triggered/provider_preparing → cloud_build → succeeded/failed). Falls
 * back to the coarse status when the server is older and doesn't send a phase.
 */
function deploymentPhaseLabel(
	phase: string | undefined,
	status: string,
): string {
	switch (phase) {
		case "queued":
			return "Queued — waiting for a build slot";
		case "provider_triggered":
		case "provider_preparing":
			return "Preparing build";
		case "cloud_build":
			return "Building image";
		case "succeeded":
			return "Activating container";
		case "failed":
			return "Failed";
		default:
			return status === "running" ? "Deploying" : status;
	}
}

function formatDeploySource(source: DeploySourceSummary): string {
	if (source.pushToDeploy && source.repository) {
		return `GitHub ${colors.cyan(source.repository)} (${source.branch ?? "default branch"}), pushes deploy automatically`;
	}
	if (source.type === "drop") return "uploaded folder (pushes do not deploy)";
	return source.type ?? "unknown";
}

export interface DeployResultContext {
	/** The GitHub repo this folder tracks, to say when the app is not using it. */
	localRemote?: GitHubRepoRef;
	/** Things this deploy leaves out, repeated in the final result. */
	warnings?: string[];
}

export async function streamDeploymentWithLogs(
	client: any,
	deploymentId: string,
	appName: string,
	applicationId: string,
	context: DeployResultContext = {},
): Promise<void> {
	// Get deployment details to get logPath
	stopSpinner();

	let deployment: any;
	try {
		deployment = await client.deployment.one.query({ deploymentId });
	} catch {
		throw new NotFoundError("Deployment", deploymentId);
	}

	const logLines: string[] = [];
	const errors: string[] = [];
	const startTime = Date.now();
	let wsConnected = false;
	let lastStatus = deployment.status;
	// Forward-progress signal so an agent (or a human on a WS-blocked network)
	// can tell "waiting in queue" from "actively building" from "hung" — the
	// coarse 5-value status can't. `phase` stays "queued" while the job waits for
	// a worker and only advances once real work starts.
	let lastPhase: string | undefined = deployment.phase;
	let lastHeartbeatAt = Date.now();
	const HEARTBEAT_MS = 15000;

	// In environments where the WebSocket log stream can't connect (hosted MCP,
	// sandboxes/CI that block raw WS), `logLines` stays empty even though the
	// HTTP status poll works. Backfill the build logs over HTTP at terminal status
	// so the one-shot agent command always carries them (esp. for diagnosing a
	// failed deploy). No-op once any logs were already streamed.
	const backfillLogsIfEmpty = async () => {
		if (logLines.length > 0) return;
		try {
			const res = await client.deployment.getDeploymentLogs.query({
				deploymentId,
				offset: 0,
				limit: 5000,
			});
			if (Array.isArray(res?.lines)) {
				for (const line of res.lines) {
					logLines.push(line);
					if (isErrorLine(line)) errors.push(line);
				}
			}
		} catch {
			// Best-effort: if the HTTP log fetch also fails, emit whatever we have.
		}
	};

	if (!isJsonMode()) {
		log("");
		log(
			`${colors.bold(appName)} - Deployment ${colors.cyan(deploymentId.slice(0, 8))}`,
		);
		log(colors.dim("─".repeat(50)));
		log("");
	}

	// Start streaming logs if logPath is available
	let cleanup: (() => void) | null = null;

	if (deployment.logPath) {
		const stream = streamDeploymentLogs(deployment.deploymentId, {
			onData: (line) => {
				logLines.push(line);
				if (isErrorLine(line)) {
					errors.push(line);
				}
				if (!isJsonMode()) {
					printLogLine(line);
				}
			},
			onOpen: () => {
				wsConnected = true;
			},
			onError: () => {
				// WebSocket errors are not fatal - we'll fall back to polling
				if (!isJsonMode() && wsConnected) {
					log(colors.dim("[WebSocket reconnecting...]"));
				}
			},
		});
		cleanup = stream.cleanup;
	}

	// Poll for deployment status. The client wait window is aligned closer to the
	// server's build budget so a slow-but-healthy deploy doesn't surface as a
	// false timeout (the server keeps running it regardless of this cap).
	const maxWaitMs = 1_200_000; // 20 minutes
	const pollIntervalMs = 3000;
	const MAX_CONSECUTIVE_POLL_FAILURES = 40; // x 3s interval = ~2 minutes
	let consecutivePollFailures = 0;

	try {
		while (Date.now() - startTime < maxWaitMs) {
			await sleep(pollIntervalMs);

			// Get updated deployment status. The server keeps running the deploy
			// no matter what happens to this client, so a network blip while
			// polling must not end the wait: retry transport failures for up to
			// ~2 minutes before giving up (seen at 100 concurrent deploys).
			let updatedDeployment: Awaited<
				ReturnType<typeof client.deployment.one.query>
			>;
			try {
				updatedDeployment = await client.deployment.one.query({
					deploymentId,
				});
				consecutivePollFailures = 0;
			} catch (error) {
				if (
					isTransientNetworkError(error) &&
					++consecutivePollFailures <= MAX_CONSECUTIVE_POLL_FAILURES
				) {
					continue;
				}
				throw error;
			}
			lastStatus = updatedDeployment.status;

			// Emit a forward-progress signal on phase change or every HEARTBEAT_MS,
			// so a long build never looks hung. In JSON mode this is a structured
			// NDJSON event an agent can react to; interactively it's a dim line,
			// shown only when the live WS log stream isn't already narrating.
			if (
				lastStatus !== "done" &&
				lastStatus !== "error" &&
				lastStatus !== "cancelled"
			) {
				const phase = updatedDeployment.phase as string | undefined;
				const phaseChanged = phase !== undefined && phase !== lastPhase;
				const heartbeatDue = Date.now() - lastHeartbeatAt >= HEARTBEAT_MS;
				if (phaseChanged || heartbeatDue) {
					lastPhase = phase ?? lastPhase;
					lastHeartbeatAt = Date.now();
					const elapsedSec = Math.round((Date.now() - startTime) / 1000);
					if (isJsonMode()) {
						outputJsonLine({
							type: "event",
							event: "deploy_progress",
							deploymentId,
							phase: phase ?? null,
							status: lastStatus,
							elapsedSec,
						});
					} else if (!wsConnected) {
						log(
							colors.dim(
								`… ${deploymentPhaseLabel(phase, lastStatus)} — ${elapsedSec}s`,
							),
						);
					}
				}
			}

			if (lastStatus === "done") {
				// Give WebSocket a moment to flush remaining logs
				await sleep(500);
				cleanup?.();
				await backfillLogsIfEmpty();

				// Get final application info for URL
				const finalApp = await client.application.one.query({ applicationId });
				const duration = Math.round((Date.now() - startTime) / 1000);

				const deployUrl =
					formatAppUrl(finalApp.appSubdomain) ??
					formatAppUrl(finalApp.domain?.[0]?.host);
				const source = describeDeploySource(
					{ ...finalApp, applicationId },
					context.localRemote,
				);
				const warnings = context.warnings ?? [];

				if (isJsonMode()) {
					outputData({
						deploymentId,
						status: "done",
						url: deployUrl,
						duration,
						source,
						...(warnings.length > 0 ? { warnings } : {}),
						logs: logLines,
					});
				} else {
					log("");
					log(colors.dim("─".repeat(50)));
					log(colors.success("✓ Deployment successful!"));
					log("");
					log(`URL: ${colors.cyan(deployUrl || "Pending...")}`);
					log(`Duration: ${colors.dim(`${duration}s`)}`);
					log(`Source: ${formatDeploySource(source)}`);
					for (const warning of warnings) log(colors.warn(`! ${warning}`));
					if (source.next) {
						log("");
						log(
							colors.warn(
								`Pushes to ${source.githubRemote} do not deploy this app. Put it on push-to-deploy:`,
							),
						);
						log(`  ${colors.dim(source.next)}`);
					}
					log("");
				}
				return;
			}

			if (lastStatus === "error" || lastStatus === "cancelled") {
				cleanup?.();
				await backfillLogsIfEmpty();

				const errorAnalysis = analyzeDeploymentError(
					logLines,
					updatedDeployment.errorMessage,
				);
				const duration = Math.round((Date.now() - startTime) / 1000);

				// One category test decides BOTH the envelope code and the exit
				// code. They used to be computed separately, with `docker_build`
				// present in the exit-code list and absent from the envelope list —
				// so a Docker failure reported DEPLOYMENT_FAILED while exiting 12
				// (BUILD_FAILED), and a caller that trusted one disagreed with a
				// caller that trusted the other.
				const isBuildFailure =
					errorAnalysis.category === "build_script" ||
					errorAnalysis.category === "npm_install" ||
					errorAnalysis.category === "typescript" ||
					errorAnalysis.category === "docker_build";

				if (isJsonMode()) {
					outputError(
						isBuildFailure ? "BUILD_FAILED" : "DEPLOYMENT_FAILED",
						updatedDeployment.errorMessage || "Deployment failed",
						{
							deploymentId,
							duration,
							logs: logLines,
							errors: errors.length > 0 ? errors : undefined,
							errorAnalysis,
						},
					);
					// Exit here rather than throwing. Throwing would unwind into
					// handleError, which emits a SECOND envelope — and a lossier one,
					// since CliError.details is undefined for these errors, so
					// `errorAnalysis`, `logs` and `deploymentId` all vanish from it.
					// An agent parsing stdout as one JSON document then fails outright,
					// and one taking last-line-wins silently loses the suggested fixes
					// its own instructions tell it to read. Same shape `tarout build`
					// already uses.
					exit(
						isBuildFailure
							? ExitCode.BUILD_FAILED
							: ExitCode.DEPLOYMENT_FAILED,
					);
				} else {
					log("");
					log(colors.dim("─".repeat(50)));
					log(colors.error("✗ Deployment failed"));
					log("");

					if (updatedDeployment.errorMessage) {
						log(`Error: ${colors.error(updatedDeployment.errorMessage)}`);
					}

					if (errorAnalysis.category !== "unknown") {
						log("");
						log(colors.bold("Error Analysis:"));
						log(`  Category: ${errorAnalysis.category}`);
						log(`  Type: ${errorAnalysis.type}`);
						log("");
						log(colors.bold("Possible Causes:"));
						for (const cause of errorAnalysis.possibleCauses.slice(0, 3)) {
							log(`  • ${cause}`);
						}
						log("");
						log(colors.bold("Suggested Fixes:"));
						for (const fix of errorAnalysis.suggestedFixes.slice(0, 3)) {
							log(`  • ${fix}`);
						}
					}
					log("");
				}

				// Human path only — JSON mode already emitted its envelope and
				// exited above. handleError renders these for a terminal reader.
				if (isBuildFailure) {
					throw new BuildFailedError(
						updatedDeployment.errorMessage || "Build failed",
						deploymentId,
						errorAnalysis,
					);
				}
				throw new DeploymentFailedError(
					updatedDeployment.errorMessage || "Deployment failed",
					deploymentId,
					errorAnalysis,
				);
			}
		}

		// Client wait window elapsed. The deploy is NOT failed — the server keeps
		// running it — so the payload says so explicitly (last phase + a resume
		// command) instead of a bare "timed out", which reads as failure.
		cleanup?.();
		await backfillLogsIfEmpty();
		const duration = Math.round((Date.now() - startTime) / 1000);
		const resumeCommand = `tarout deploy:status ${applicationId.slice(0, 8)}`;

		if (isJsonMode()) {
			outputError("DEPLOYMENT_TIMEOUT", "Deployment still running", {
				deploymentId,
				duration,
				stillRunning: true,
				phase: lastPhase ?? null,
				lastStatus,
				resumeCommand,
				logs: logLines,
				errors: errors.length > 0 ? errors : undefined,
			});
			// Exit rather than throw — see the failure branch above. This envelope
			// is the interesting one (it carries `stillRunning` and the resume
			// command); the one handleError would print instead says only that the
			// deployment timed out, which reads as failure.
			exit(ExitCode.DEPLOYMENT_TIMEOUT);
		} else {
			log("");
			log(colors.dim("─".repeat(50)));
			log(colors.warn("⚠ Still deploying after 20 minutes"));
			log("");
			log(
				`The deployment is still running server-side${lastPhase ? ` (phase: ${lastPhase})` : ""}. Resume with: ${colors.dim(resumeCommand)}`,
			);
			log("");
		}

		throw new DeploymentTimeoutError(
			"Deployment still running after 20 minutes",
			deploymentId,
		);
	} finally {
		// Ensure cleanup is called
		cleanup?.();
	}
}

/**
 * Check if a log line contains an error indicator.
 */
function isErrorLine(line: string): boolean {
	const errorPatterns = [
		/error/i,
		/ERR!/i,
		/failed/i,
		/fatal/i,
		/exception/i,
		/ENOENT/i,
		/EACCES/i,
		/EPERM/i,
	];
	return errorPatterns.some((pattern) => pattern.test(line));
}

/**
 * Print a log line with appropriate formatting.
 */
function printLogLine(line: string): void {
	// Detect log level from content
	if (isErrorLine(line)) {
		console.log(colors.error(line));
	} else if (/warn/i.test(line)) {
		console.log(colors.warn(line));
	} else if (/step|stage|building|installing|deploying/i.test(line)) {
		console.log(colors.info(line));
	} else {
		console.log(line);
	}
}
