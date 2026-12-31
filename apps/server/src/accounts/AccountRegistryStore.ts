import {
  AccountKey,
  AccountLabel,
  AccountPoolKey,
  AccountProvider,
  AccountRegistryEntry,
  AccountRegistryError,
  AccountSignInOrigin,
  MachineAccountScope,
} from "@t3tools/contracts/accounts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

const Registry = Schema.Struct({
  version: Schema.Literal(1),
  machineScope: MachineAccountScope,
  accounts: Schema.Record(AccountKey, AccountRegistryEntry),
  bindings: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      accountKey: AccountKey,
      origin: AccountSignInOrigin,
      boundaryOverride: Schema.Boolean,
      boundAt: Schema.DateTimeUtc,
    }),
  ),
  pending: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({ provider: AccountProvider, createdAt: Schema.DateTimeUtc }),
  ),
  poolNames: Schema.Record(
    AccountPoolKey,
    Schema.Struct({ name: Schema.NullOr(AccountLabel), updatedAt: Schema.DateTimeUtc }),
  ),
});
export type Registry = typeof Registry.Type;
const file = Schema.fromJsonString(Schema.toCodecJson(Registry));
const decode = (contents: string) => Schema.decodeEffect(file)(contents.replace(/^\uFEFF/, ""));
const encode = Schema.encodeEffect(file);
const empty: Registry = {
  version: 1,
  machineScope: "any",
  accounts: {},
  bindings: {},
  pending: {},
  poolNames: {},
};

export const open = Effect.fn("AccountRegistryStore.open")(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const filePath = path.join(stateDir, "accounts", "registry.json");
  const lock = yield* Semaphore.make(1);
  const readContents = (name: string) =>
    fs
      .readFile(name)
      .pipe(Effect.map((bytes) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)));
  const read = readContents(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );
  const loaded = yield* Effect.gen(function* () {
    const contents = yield* read;
    const initial = contents === null ? empty : yield* decode(contents);
    return { initial, contents };
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("Account registry is unreadable or unsupported. Writes are disabled.").pipe(
        Effect.as(null),
      ),
    ),
  );
  let lastContents = loaded?.contents;
  let current = loaded?.initial ?? empty;
  const readOnly = new AccountRegistryError({
    reason: "probeFailed",
    message: "The account registry is read-only.",
  });
  const writable = Effect.gen(function* () {
    if (lastContents === undefined) return yield* readOnly;
    if ((yield* read.pipe(Effect.mapError(() => readOnly))) !== lastContents) {
      yield* Effect.logWarning("Account registry changed externally. Refusing to overwrite it.");
      return yield* readOnly;
    }
  });
  const persist = Effect.fn("AccountRegistryStore.persist")(function* (
    registry: Registry,
    contents: string,
  ) {
    yield* writable;
    yield* writeFileStringAtomically({ filePath, contents, beforeRename: writable }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      // The rename can land before a later step, such as the directory sync, fails.
      Effect.catch((error) =>
        read.pipe(
          Effect.orElseSucceed(() => null),
          Effect.flatMap((current) => (current === contents ? Effect.void : Effect.fail(error))),
        ),
      ),
      Effect.tapError((error) =>
        Effect.logWarning("Account registry could not be saved.", { error }),
      ),
      Effect.mapError(
        () =>
          new AccountRegistryError({
            reason: "probeFailed",
            message: "Could not save the account registry.",
          }),
      ),
    );
    lastContents = contents;
    current = registry;
  });
  const write = Effect.fn("AccountRegistryStore.write")(function* (registry: Registry) {
    const contents = yield* encode(registry).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Account registry could not be encoded.", { error }),
      ),
      Effect.mapError(
        () =>
          new AccountRegistryError({
            reason: "probeFailed",
            message: "Invalid account registry.",
          }),
      ),
    );
    yield* persist(registry, contents);
  }, lock.withPermit);

  const backup = Effect.fn("AccountRegistryStore.backup")(function* (target: string) {
    yield* writable;
    const contents = lastContents ?? (yield* encode(empty).pipe(Effect.mapError(() => readOnly)));
    yield* writeFileStringAtomically({ filePath: target, contents, beforeRename: writable }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError(() => readOnly),
    );
  }, lock.withPermit);

  const restore = Effect.fn("AccountRegistryStore.restore")(function* <E = never>(
    contents: string,
    beforeRestore: Effect.Effect<void, E> = Effect.void,
  ) {
    yield* writable;
    const saved = yield* decode(contents).pipe(Effect.mapError(() => readOnly));
    const accounts = { ...saved.accounts };
    const bindings = { ...saved.bindings };
    const pending = { ...saved.pending };
    let kept = 0;
    for (const id of Record.keys(current.bindings)) {
      const binding = current.bindings[id]!;
      if (saved.bindings[id]?.accountKey === binding.accountKey) continue;
      const entry = current.accounts[binding.accountKey];
      if (!entry) return yield* readOnly;
      bindings[id] = binding;
      accounts[entry.key] ??= entry;
      delete pending[id];
      kept++;
    }
    for (const id of Record.keys(current.pending)) {
      const signIn = current.pending[id]!;
      if (Equal.equals(saved.pending[id], signIn)) continue;
      pending[id] = signIn;
      delete bindings[id];
      kept++;
    }
    const registry = kept ? { ...saved, accounts, bindings, pending } : saved;
    const restored = kept
      ? yield* encode(registry).pipe(Effect.mapError(() => readOnly))
      : contents;
    yield* beforeRestore;
    yield* persist(registry, restored);
    return { registry, kept };
  }, lock.withPermit);
  return { initial: current, writable, write, backup, readContents, restore };
});
