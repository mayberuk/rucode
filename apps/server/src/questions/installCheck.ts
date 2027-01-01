import type { ReadyToTryReport } from "@t3tools/contracts/coordinator";
import type { InstalledCopy } from "@t3tools/contracts/questionInbox";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { type DispatchReadiness, makeDispatchReadiness } from "../pluginCards/runs/readiness.ts";
import { resolveClaudeConfigDirPath } from "../provider/Drivers/ClaudeSkills.ts";

const InstalledPlugins = Schema.fromJsonString(
  Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Array(Schema.Unknown)) }),
);
const decodePluginCopy = Schema.decodeUnknownOption(
  Schema.Struct({ scope: Schema.String, version: Schema.String }),
);

const sameName = (left: string, right: string) =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

/** A version that is not a number, such as a commit, has no order: only the same one counts. */
const isNamedOrNewer = (found: string, named: string) =>
  parseSemver(found) === null || parseSemver(named) === null
    ? // Claude writes "unknown" for a plugin without a version.
      found === named && found !== "unknown"
    : compareSemverVersions(found, named) >= 0;

/** The version of every copy of the Claude plugin that this server's threads can load. */
const pluginVersions = Effect.fn("InstallCheck.pluginVersions")(function* (plugin: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configDir = yield* resolveClaudeConfigDirPath(
    { homePath: "" },
    yield* HostProcess.Environment,
  );
  const installed = yield* fs
    .readFileString(path.join(configDir, "plugins", "installed_plugins.json"))
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(InstalledPlugins)),
      Effect.orElseSucceed(() => ({ plugins: {} })),
    );
  const copies = Object.entries(installed.plugins).flatMap(([key, records]) =>
    sameName(key.split("@")[0]!, plugin)
      ? records.flatMap((record) => Option.toArray(decodePluginCopy(record)))
      : [],
  );
  // A project's own copy can stay old in a checkout nobody uses, so it counts only on its own.
  const everywhere = copies.filter(({ scope }) => scope === "user" || scope === "managed");
  return (everywhere.length > 0 ? everywhere : copies).map(({ version }) => version);
});

/** Starts dp each time. */
const dispatchNow = Effect.flatMap(
  makeDispatchReadiness({ ttl: 0 }),
  (readiness) => readiness.refresh,
);

const versionsHere = Effect.fn("InstallCheck.versionsHere")(function* (
  item: string,
  serverVersion: string,
  readDispatch: typeof dispatchNow | DispatchReadiness["current"] = dispatchNow,
) {
  if (sameName(item, "rucode")) return [serverVersion];
  if (!sameName(item, "dispatch")) return yield* pluginVersions(item);
  const { dp } = yield* readDispatch;
  return dp.version === null ? [] : [dp.version];
});

export const bareVersion = (version: string) => version.replace(/^v/, "");

/** The one version of `item` installed with this server, or null when it cannot tell. */
export const installedVersion = Effect.fn("InstallCheck.installedVersion")(function* (
  item: string,
  readDispatch?: DispatchReadiness["current"],
) {
  const { serverVersion } = yield* (yield* ServerEnvironment).getDescriptor;
  const versions = new Set(
    (yield* versionsHere(item, serverVersion, readDispatch)).map(bareVersion),
  );
  const [version] = versions;
  return versions.size === 1 && version !== "unknown" ? (version ?? null) : null;
});

/**
 * Marks each copy whose installed version is the named one or newer. What this server can read
 * itself it never takes from the thread's `readBack`.
 */
export const checkInstalled = Effect.fn("InstallCheck.checkInstalled")(function* (
  installedOn: ReadyToTryReport["installedOn"],
) {
  const { host, label, serverVersion } = yield* (yield* ServerEnvironment).getDescriptor;
  const hereNames = [label, host?.machineLabel, yield* HostProcess.Hostname].filter(
    (name) => name !== undefined,
  );
  return yield* Effect.forEach(installedOn, ({ place, item, version, readBack }) =>
    Effect.gen(function* () {
      const copy = { place, item, version: version ?? null };
      if (version === undefined) return { ...copy, checked: false } satisfies InstalledCopy;
      const found = hereNames.some((name) => sameName(name, place))
        ? yield* versionsHere(item, serverVersion)
        : readBack === undefined
          ? []
          : [readBack];
      return {
        ...copy,
        checked: found.length > 0 && found.every((each) => isNamedOrNewer(each, version)),
      } satisfies InstalledCopy;
    }),
  );
});
