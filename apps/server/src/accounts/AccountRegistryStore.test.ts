import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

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
