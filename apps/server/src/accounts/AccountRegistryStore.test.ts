import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as AccountRegistryStore from "./AccountRegistryStore.ts";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "accounts-store-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const empty = {
  version: 1,
  machineScope: "any",
  accounts: {},
  bindings: {},
  pending: {},
  poolNames: {},
};

it.effect("starts empty on a missing file and reopens a saved scope", () =>
  Effect.gen(function* () {
    const store = yield* AccountRegistryStore.open();
    expect(store.initial).toEqual(empty);
    yield* store.write({ ...store.initial, machineScope: "personal" });
    expect((yield* AccountRegistryStore.open()).initial).toEqual({
      ...empty,
      machineScope: "personal",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  {
    name: "newer version",
    contents: JSON.stringify({ ...empty, version: 2, machineScope: "work" }),
  },
  { name: "invalid JSON", contents: "{" },
  { name: "invalid fields", contents: JSON.stringify({ ...empty, bindings: null }) },
  {
    name: "an invalid pending instance id",
    contents: JSON.stringify({
      ...empty,
      pending: { "bad id": { provider: "codex", createdAt: "2026-12-20T00:00:00Z" } },
    }),
  },
])("refuses to overwrite a registry with $name", ({ contents }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const directory = path.join(stateDir, "accounts");
    const file = path.join(directory, "registry.json");
    yield* fs.makeDirectory(directory, { recursive: true });
    const running = yield* AccountRegistryStore.open();
    yield* fs.writeFileString(file, contents);
    const store = yield* AccountRegistryStore.open();
    expect(store.initial).toEqual(empty);
    expect(
      (yield* Effect.flip(store.write({ ...store.initial, machineScope: "personal" }))).reason,
    ).toBe("probeFailed");
    expect(
      (yield* Effect.flip(running.write({ ...running.initial, machineScope: "personal" }))).reason,
    ).toBe("probeFailed");
    expect(yield* fs.readFileString(file)).toBe(contents);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a save whose directory sync fails after the rename", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const flaky = FileSystem.FileSystem.of({
      ...fs,
      open: (path, options) =>
        options?.flag === "r"
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "open",
                description: "I/O error",
              }),
            )
          : fs.open(path, options),
    });
    const store = yield* AccountRegistryStore.open().pipe(
      Effect.provideService(FileSystem.FileSystem, flaky),
    );
    yield* store.write({ ...store.initial, machineScope: "personal" });
    yield* store.write({ ...store.initial, machineScope: "work" });
    expect((yield* AccountRegistryStore.open()).initial.machineScope).toBe("work");
  }).pipe(Effect.provide(layer)),
);

it.effect("restores the exact saved bytes and guards the next write against those bytes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const file = path.join(stateDir, "accounts", "registry.json");
    const store = yield* AccountRegistryStore.open();
    const saved = `\uFEFF${JSON.stringify(empty, null, 2)}\r\n`;
    yield* store.write({ ...store.initial, machineScope: "work" });
    expect(yield* store.restore(saved)).toEqual({ registry: empty, kept: 0 });
    expect([...(yield* fs.readFile(file))]).toEqual([...new TextEncoder().encode(saved)]);
    yield* store.write({ ...store.initial, machineScope: "personal" });
    expect((yield* AccountRegistryStore.open()).initial).toEqual({
      ...empty,
      machineScope: "personal",
    });
    expect((yield* Effect.flip(store.restore("{"))).reason).toBe("probeFailed");
    yield* fs.writeFileString(file, "external");
    expect((yield* Effect.flip(store.restore(saved))).reason).toBe("probeFailed");
    expect(yield* fs.readFileString(file)).toBe("external");
  }).pipe(Effect.provide(layer)),
);
