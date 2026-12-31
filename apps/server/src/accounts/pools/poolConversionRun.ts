import { AccountPoolError, PoolConversionNotice } from "@t3tools/contracts/accountPools";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as AccountRegistryStore from "../AccountRegistryStore.ts";
import { convertToPools, type PoolConversionInput } from "./poolConversion.ts";

const Journal = Schema.Struct({
  step: Schema.Literals(["backedUp", "converting", "done", "undoing", "undone"]),
  backup: Schema.String.check(Schema.isPattern(/^registry-[\dTZ.-]+-[a-f0-9-]+\.json$/)),
  notice: PoolConversionNotice,
});
type Journal = typeof Journal.Type;
const file = Schema.fromJsonString(Schema.toCodecJson(Journal));
const unavailable = new AccountPoolError({
  reason: "bookReadOnly",
  message: "Could not save or restore the account pool conversion.",
});
const nothingToUndo = new AccountPoolError({
  reason: "nothingToUndo",
  message: "There is no conversion to undo.",
});

export const open = Effect.fn("PoolConversionRun.open")(function* () {
  const store = yield* AccountRegistryStore.open();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const dir = path.join(stateDir, "accounts");
  const pools = path.join(dir, "pools.json");
  const filePath = path.join(dir, "pool-conversion.json");
  const read = fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
    Effect.mapError(() => unavailable),
  );
  let contents: string | null = null;
  let journal: Journal | null = null;
  const save = Effect.fn("PoolConversionRun.save")(function* (next: Journal) {
    const encoded = yield* Schema.encodeEffect(file)(next).pipe(Effect.mapError(() => unavailable));
    yield* writeFileStringAtomically({
      filePath,
      contents: encoded,
      beforeRename: Effect.gen(function* () {
        if ((yield* read) !== contents) return yield* unavailable;
      }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch(() =>
        Effect.gen(function* () {
          if ((yield* read) !== encoded) return yield* unavailable;
        }),
      ),
    );
    contents = encoded;
    journal = next;
    return next.notice;
  });

  const begin = Effect.fn("PoolConversionRun.begin")(function* (input: PoolConversionInput) {
    const date = DateTime.formatIso(DateTime.makeUnsafe(input.now)).replaceAll(":", "-");
    const backup = `registry-${date}-${SecureRandom.uuidV4Unsafe()}.json`;
    yield* store.backup(path.join(dir, backup)).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Account backup failed", { reason: error.reason }),
      ),
      Effect.mapError(
        () =>
          new AccountPoolError({
            reason: "bookReadOnly",
            message: "Could not back up the account registry. Your account groups are unchanged.",
          }),
      ),
    );
    yield* save({
      step: "backedUp",
      backup,
      notice: { at: input.now, notes: [], setupHomes: [], dismissed: false, canUndo: false },
    });
    const { book, report, setupHomes } = convertToPools(input);
    // Recovery after the book rename must not recalculate the notice from later settings.
    yield* save({
      step: "converting",
      backup,
      notice: { at: report.at, notes: report.notes, setupHomes, dismissed: false, canUndo: true },
    });
    return book;
  });
  const finish = Effect.fn("PoolConversionRun.finish")(function* () {
    if (journal?.step !== "converting") return yield* unavailable;
    return yield* save({ ...journal, step: "done" });
  });
  const saveNotice = Effect.fn("PoolConversionRun.saveNotice")(function* (
    step: "done" | "undone",
    notice: PoolConversionNotice,
  ) {
    if (!journal || journal.step === "undoing") return yield* unavailable;
    return yield* save({ ...journal, step, notice });
  });
  const undo = Effect.fn("PoolConversionRun.undo")(function* (
    restored: (registry: AccountRegistryStore.Registry) => Effect.Effect<void>,
  ) {
    if (!journal || (journal.step !== "done" && journal.step !== "undoing"))
      return yield* nothingToUndo;
    const saved = yield* store
      .readContents(path.join(dir, journal.backup))
      .pipe(
        Effect.mapError((error) =>
          error.reason._tag === "NotFound" ? nothingToUndo : unavailable,
        ),
      );
    const intent =
      journal.step === "done"
        ? save({ ...journal, step: "undoing" }).pipe(Effect.asVoid)
        : Effect.void;
    const { registry, kept } = yield* store
      .restore(saved, intent)
      .pipe(Effect.mapError(() => unavailable));
    yield* restored(registry);
    yield* fs.remove(pools, { force: true }).pipe(Effect.mapError(() => unavailable));
    const notes = kept ? [`Kept ${kept} new sign-in${kept === 1 ? "" : "s"}.`] : [];
    notes.push("Restart RuCode to restore Claude setup.");
    return yield* save({
      ...journal,
      step: "undone",
      notice: { ...journal.notice, notes, dismissed: false, canUndo: false },
    });
  });

  let initial = store.initial;
  const recoveryNotice = yield* Effect.gen(function* () {
    contents = yield* read;
    if (contents === null) return null;
    journal = yield* Schema.decodeEffect(file)(contents).pipe(Effect.mapError(() => unavailable));
    if (journal.step === "undoing") {
      yield* undo((registry) =>
        Effect.sync(() => {
          initial = registry;
        }),
      );
    } else if (
      journal.step === "converting" &&
      (yield* fs.exists(pools).pipe(Effect.mapError(() => unavailable)))
    ) {
      yield* finish();
    }
    if (
      journal.notice.canUndo &&
      !(yield* fs.exists(path.join(dir, journal.backup)).pipe(Effect.orElseSucceed(() => false)))
    ) {
      journal = { ...journal, notice: { ...journal.notice, canUndo: false } };
    }
    return null;
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* Effect.logWarning("Account pool recovery failed. Writes are disabled.", {
          reason: error.reason,
        });
        return {
          at: yield* Clock.currentTimeMillis,
          dismissed: false,
          canUndo: false,
          setupHomes: journal?.notice.setupHomes ?? [],
          notes: [
            error.reason === "nothingToUndo"
              ? "Could not finish Undo because the account backup is missing."
              : error.message,
          ],
        };
      }),
    ),
  );
  return {
    initial,
    store,
    recoveryNotice,
    journal: () => journal,
    begin,
    finish,
    undo,
    saveNotice,
  };
});

export class Storage extends Context.Service<Storage, Effect.Success<ReturnType<typeof open>>>()(
  "t3/accounts/pools/poolConversionRun/Storage",
) {}

export const layer = Layer.effect(Storage, open());
