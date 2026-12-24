import {
  AccountKey,
  AccountLabel,
  AccountPoolKey,
  AccountProvider,
  AccountRegistryEntry,
  AccountRegistryError,
  AccountSignInOrigin,
  MachineAccountScope,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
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
const decode = Schema.decodeEffect(file);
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
  const read = fs.readFileString(filePath).pipe(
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
  const write = Effect.fn("AccountRegistryStore.write")(function* (registry: Registry) {
    yield* writable;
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
    yield* writeFileStringAtomically({ filePath, contents }).pipe(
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
  }, lock.withPermit);
  return { initial: loaded?.initial ?? empty, writable, write };
});
