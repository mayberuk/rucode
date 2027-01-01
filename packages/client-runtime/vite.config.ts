import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { configDefaults } from "vite-plus/test/config";

import { testWorkerLimit } from "../shared/src/testing/workerLimit.ts";

// These mock a module other files import, so the code under test may already hold the real one.
const ISOLATED_TESTS = ["src/state/accounts.test.ts", "src/state/dispatchInstruction.test.ts"];

export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
          untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
        },
      },
    },
  },
  test: {
    ...testWorkerLimit(),
    environment: "node",
    setupFiles: [
      "../shared/src/testing/i18n.ts",
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
    projects: [
      {
        extends: true,
        test: {
          name: "client-runtime",
          isolate: false,
          include: ["src/**/*.test.ts", "stories/**/*.story.ts", "benchmarks/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...ISOLATED_TESTS],
        },
      },
      { extends: true, test: { name: "client-runtime:isolated", include: ISOLATED_TESTS } },
    ],
  },
});
