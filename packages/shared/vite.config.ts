import { defineConfig, mergeConfig } from "vite-plus";

import base from "../../vite.package.config.ts";

// Test files share a module graph, so one that mocks a module calls `vi.resetModules()` first.
export default mergeConfig(base, defineConfig({ test: { isolate: false } }));
