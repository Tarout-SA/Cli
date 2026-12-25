import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Vitest owns every spec except __test__/bun, which holds bun:test-native
		// specs (they rely on bun's `mock.module` to stub the `open` package by
		// resolved path — a bun feature Vitest can't replicate cleanly). Those run
		// under `bun test`; see bunfig.toml. `bun run test` runs both.
		include: ["__test__/**/*.test.ts"],
		exclude: ["**/node_modules/**", "**/dist/**", "__test__/bun/**"],
		setupFiles: ["./__test__/setup-browser-safety.ts"],
		// Half the cores, at most 4, so the suite does not peg the machine while
		// other agent sessions are working on it.
		pool: "forks",
		maxWorkers: Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2))),
		// Unit tests must never launch external applications. Browser-specific
		// behavior lives under __test__/bun, where the `open` package is mocked.
		env: { TAROUT_NO_BROWSER: "1" },
	},
});
