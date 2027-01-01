import { defineConfig, mergeConfig } from "vite-plus";

import base from "../../vite.package.config.ts";

// Files share a module graph: a mock of a module another file loads needs `vi.resetModules()` first.
export default mergeConfig(base, defineConfig({ test: { isolate: false } }));
