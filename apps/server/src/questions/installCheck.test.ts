import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ReadyToTryReport } from "@t3tools/contracts/coordinator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { checkInstalled } from "./installCheck.ts";

const fakeDp = `${import.meta.dirname}/../pluginCards/runs/fixtures/fake-dp.sh`;

const running = packageJson.version;
const nextMajor = `${Number(running.split(".")[0]) + 1}.0.0`;

type Claim = ReadyToTryReport["installedOn"][number];

const plugins = {
  "acme-tools@acme": [{ scope: "user", version: "2.4.0", installPath: "/x" }],
  "acme-lint@acme": [
    { scope: "project", version: "1.0.0", installPath: "/x" },
    { scope: "user", version: "1.2.0", installPath: "/x" },
  ],
  "acme-docs@acme": [
    { scope: "project", version: "1.0.0", installPath: "/x" },
    { scope: "project", version: "1.2.0", installPath: "/x" },
  ],
  "acme-dev@acme": [{ scope: "user", version: "unknown", installPath: "/x" }],
  "acme-commit@acme": [{ scope: "user", version: "4f2a9c1", installPath: "/x" }],
  "dispatch@acme": [{ scope: "user", version: "9.9.9", installPath: "/x" }],
};

/** Checks claims on a server named "Devbox" on the host "box-7", which runs RuCode `running`. */
const check = Effect.fnUntraced(function* (
  claims: ReadonlyArray<Claim>,
  machine: { readonly dp?: string; readonly plugins?: string } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-install-check-" });
  yield* fs.makeDirectory(`${home}/.claude/plugins`, { recursive: true });
  yield* fs.writeFileString(
    `${home}/.claude/plugins/installed_plugins.json`,
    machine.plugins ?? JSON.stringify({ version: 2, plugins }),
  );
  if (machine.dp !== undefined) {
    yield* fs.copyFile(fakeDp, `${home}/dp`);
    yield* fs.chmod(`${home}/dp`, 0o755);
    yield* fs.writeFileString(`${home}/1.out`, JSON.stringify({ version: machine.dp }));
    yield* fs.writeFileString(`${home}/next`, "1\n");
  }
  return yield* checkInstalled(claims).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Hostname, "box-7"),
    Effect.provideService(HostProcess.Environment, {
      PATH: machine.dp === undefined ? home : `${home}:/usr/bin:/bin`,
      FAKE_DP_DIR: home,
    }),
  );
});

const layerTest = Layer.mergeAll(
  ProcessRunner.layer,
  ServerEnvironment.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerSettings.layerTest({ environmentName: "Devbox" })),
    Layer.provide(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-install-check-" }),
    ),
  ),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

it.layer(layerTest)("checkInstalled", (it) => {
  it.effect.each<readonly [string, Claim, boolean]>([
    ["the named version", { place: "Devbox", item: "rucode", version: running }, true],
    ["a newer version", { place: "Devbox", item: "rucode", version: "0.0.1" }, true],
    ["an older version", { place: "Devbox", item: "rucode", version: nextMajor }, false],
    ["other letter case", { place: "DEVBOX", item: "RuCode", version: `v${running}` }, true],
    ["the host name", { place: "Box-7", item: "rucode", version: running }, true],
    ["no named version", { place: "Devbox", item: "rucode" }, false],
    [
      "an older version the thread says it read as the named one",
      { place: "Devbox", item: "rucode", version: nextMajor, readBack: nextMajor },
      false,
    ],
    [
      "the named version the thread says it read as an older one",
      { place: "Devbox", item: "rucode", version: running, readBack: "0.0.1" },
      true,
    ],
    ["a plugin", { place: "Devbox", item: "acme-tools", version: "2.4.0" }, true],
    ["an older plugin", { place: "Devbox", item: "acme-tools", version: "2.4.1" }, false],
    ["a pre-release name", { place: "Devbox", item: "acme-tools", version: "2.4.0-beta.1" }, true],
    [
      "a plugin that is missing",
      { place: "Devbox", item: "acme-gone", version: "1.0.0", readBack: "1.0.0" },
      false,
    ],
    [
      "a plugin with an old copy in one project",
      { place: "Devbox", item: "acme-lint", version: "1.2.0" },
      true,
    ],
    [
      "a plugin with an old copy among project copies only",
      { place: "Devbox", item: "acme-docs", version: "1.2.0" },
      false,
    ],
    [
      "a plugin without a version",
      { place: "Devbox", item: "acme-dev", version: "unknown" },
      false,
    ],
    ["the same commit", { place: "Devbox", item: "acme-commit", version: "4f2a9c1" }, true],
    ["another commit", { place: "Devbox", item: "acme-commit", version: "0b1d2e3" }, false],
    [
      "a place out of reach that was read back",
      { place: "Build server", item: "rucode", version: "0.9.0", readBack: "0.9.1" },
      true,
    ],
    [
      "a place out of reach that read back an older version",
      { place: "Build server", item: "rucode", version: "0.9.0", readBack: "0.8.9" },
      false,
    ],
    [
      "a place out of reach that was only named",
      { place: "Build server", item: "rucode", version: "0.1.0" },
      false,
    ],
    [
      "a place out of reach that read back without naming a version",
      { place: "Build server", item: "rucode", readBack: "0.9.1" },
      false,
    ],
  ])("%s", ([, claim, checked]) =>
    Effect.gen(function* () {
      const { place, item, version = null } = claim;
      expect(yield* check([claim])).toEqual([{ place, item, version, checked }]);
    }),
  );

  it.effect.each<readonly [string, string | undefined, string, boolean]>([
    ["the version dp reports", "2.5.0", "2.5.0", true],
    ["an older dp", "2.4.9", "2.5.0", false],
    ["a dp too old for RuCode's cards", "0.80.0", "0.80.0", true],
    ["no dp", undefined, "2.5.0", false],
  ])("reads dispatch from dp, not from the plugin: %s", ([, dp, version, checked]) =>
    Effect.gen(function* () {
      const claim = { place: "Devbox", item: "dispatch", version, readBack: version };
      expect(yield* check([claim], dp === undefined ? {} : { dp })).toEqual([
        { place: "Devbox", item: "dispatch", version, checked },
      ]);
    }),
  );

  it.effect("checks each copy on its own and keeps their order", () =>
    Effect.gen(function* () {
      const checked = yield* check([
        { place: "Devbox", item: "acme-tools", version: "9.0.0" },
        { place: "Devbox", item: "rucode", version: running },
        { place: "Laptop", item: "rucode", version: running },
      ]);
      expect(checked).toEqual([
        { place: "Devbox", item: "acme-tools", version: "9.0.0", checked: false },
        { place: "Devbox", item: "rucode", version: running, checked: true },
        { place: "Laptop", item: "rucode", version: running, checked: false },
      ]);
    }),
  );

  it.effect("leaves a plugin unchecked when the plugin list cannot be read", () =>
    Effect.gen(function* () {
      const claim = { place: "Devbox", item: "acme-tools", version: "2.4.0" };
      expect(yield* check([claim], { plugins: "{ broken" })).toEqual([
        { ...claim, checked: false },
      ]);
    }),
  );
});
