// oxlint-disable effecttsgo/node-builtin-import -- vitest loads setup files outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll } from "vite-plus/test";

// A real home leaks the developer's global git config and ignore file, `~/.local/bin` vendor CLIs and
// config files into tests, and is shared by every file that runs in parallel.
// The browser binaries are a read-only download cache, not state a test may change.
process.env.PLAYWRIGHT_BROWSERS_PATH ??= NodePath.join(
  process.env.XDG_CACHE_HOME || NodePath.join(NodeOS.homedir(), ".cache"),
  "ms-playwright",
);

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
  delete process.env[name];
}

afterAll(() => {
  NodeFS.rmSync(home, { recursive: true, force: true });
});
