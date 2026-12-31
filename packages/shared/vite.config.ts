import { defineConfig, mergeConfig } from "vite-plus";

import base from "../../vite.package.config.ts";

export default mergeConfig(base, defineConfig({ test: { isolate: false } }));
