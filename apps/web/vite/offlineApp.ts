// oxlint-disable effecttsgo/node-builtin-import -- Vite plugins run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";

import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";
import { transformWithOxc, type Plugin } from "vite-plus";
import { build } from "vite/rolldown";

const WORKER_SOURCE = new URL("../service-worker/sw.ts", import.meta.url);

// The home page and chats, which _chat renders, with the default themes for code in messages.
const OFFLINE_ENTRIES = [
  "/index.html",
  "/src/main.tsx",
  "/src/routes/_chat.tsx?tsr-split=component",
  "/src/routes/_chat.index.tsx?tsr-split=component",
  "/@pierre/highlights/dist/themes/pierre-dark.js",
  "/@pierre/highlights/dist/themes/pierre-light.js",
];

// Other pages, languages and the desktop app's sign-in. The worker saves those a browser loads.
const LEFT_OUT = /[?&]tsr-split=|\/i18n\/translations\/|\/ElectronManagedAuthShell\./;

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
      // A chat with a part that can't load shows an error instead of the chat, so save every part
      // these load on demand, such as panels, math and the code highlighter.
      const loaded = Array.from(files);
      for (const fileName of loaded) {
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") continue;
        for (const lazy of chunk.dynamicImports) {
          const target = bundle[lazy];
          if (target?.type === "chunk" && !LEFT_OUT.test(target.facadeModuleId ?? ""))
            addChunk(lazy);
        }
      }
      const page = bundle["index.html"];
      if (page?.type !== "asset") return this.error("No index.html to open offline.");

      const {
        output: [workerChunk],
      } = await build({
        input: NodeURL.fileURLToPath(WORKER_SOURCE),
        output: { format: "iife" },
        write: false,
      });
      for (const source of workerChunk.moduleIds) this.addWatchFile(source);
      const { code } = workerChunk;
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
