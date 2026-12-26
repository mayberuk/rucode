// oxlint-disable effecttsgo/node-builtin-import -- Vite plugins run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";
import { transformWithOxc, type Plugin } from "vite-plus";

const WORKER_SOURCE = new URL("../service-worker/sw.ts", import.meta.url);

// What the app needs to open on its home page or on a thread, which _chat renders, and to show code
// in messages. The worker saves these before it takes over; other files are saved once the app has
// loaded them.
const OFFLINE_ENTRIES = [
  "/index.html",
  "/src/main.tsx",
  "/src/routes/_chat.tsx?tsr-split=component",
  "/src/routes/_chat.index.tsx?tsr-split=component",
  "/@pierre/diffs/dist/highlighter/backends/highlights.js",
  "/@pierre/highlights/dist/themes/loader.js",
  "/@pierre/highlights/dist/themes/pierre-dark.js",
  "/@pierre/highlights/dist/themes/pierre-light.js",
];

/** Emits /sw.js, the service worker that opens this build when the server can't be reached. */
export function offlineAppPlugin(): Plugin {
  return {
    name: "t3code:offline-app",
    apply: "build",
    enforce: "post",
    async generateBundle(_options, bundle) {
      const files = new Set<string>();
      const addChunk = (fileName: string) => {
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk" || files.has(fileName)) return;
        files.add(fileName);
        for (const css of chunk.viteMetadata?.importedCss ?? []) files.add(css);
        for (const imported of chunk.imports) addChunk(imported);
      };
      const entryFiles = OFFLINE_ENTRIES.map((entry) => {
        const chunk = Object.values(bundle).find(
          (file) => file.type === "chunk" && file.facadeModuleId?.endsWith(entry),
        );
        if (chunk === undefined)
          return this.error(`No chunk for ${entry}, which OFFLINE_ENTRIES names.`);
        addChunk(chunk.fileName);
        return chunk.fileName;
      });
      const page = bundle["index.html"];
      if (page?.type !== "asset") return this.error("No index.html to open offline.");

      const code = await NodeFSP.readFile(WORKER_SOURCE, "utf8");
      const saved = Array.from(files, (file) => `/${file}`).toSorted();
      const id = NodeCrypto.createHash("sha256")
        .update(JSON.stringify([saved, page.source.toString(), code]))
        .digest("hex")
        .slice(0, 16);
      const worker = await transformWithOxc(code, WORKER_SOURCE.pathname, {
        sourcemap: false,
        define: {
          OFFLINE_BUILD: JSON.stringify({
            id,
            entry: `/${entryFiles[0]}`,
            files: saved,
            serverPaths: DEV_PROXIED_PATH_PREFIXES,
          }),
        },
      });
      this.emitFile({ type: "asset", fileName: "sw.js", source: worker.code });
    },
  };
}
