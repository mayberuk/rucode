import { ChiefError, type ChiefComingUp, type ChiefMemory } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { ChiefRecords } from "./services.ts";

const storeFailure = () =>
  new ChiefError({ reason: "store-failed", detail: "Could not access Chief's records." });

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const random = yield* SecureRandom.SecureRandom;

  const put = Effect.fn("ChiefRecords.put")(function* <
    K extends "chief-done" | "chief-coming-up" | "chief-memory",
  >(kind: K, body: CoordinatorStore.CoordinatorRecordBody<K>) {
    yield* store
      .putRecord({
        kind,
        id: body.id,
        status: null,
        threadId: null,
        createdAt: body.at,
        updatedAt: yield* now,
        body,
      })
      .pipe(Effect.mapError(storeFailure));
    return body;
  });

  const list = <K extends "chief-done" | "chief-coming-up" | "chief-memory">(
    kind: K,
    limit: number,
  ) =>
    now.pipe(
      Effect.flatMap((at) =>
        store.listRecords({
          kind,
          limit,
          ...(kind === "chief-coming-up" ? { oldestFirst: true, remindersDueBy: at } : {}),
        }),
      ),
      Effect.map((rows) => rows.map((row) => row.body)),
      Effect.mapError(storeFailure),
    );

  const putComingUp = (entry: ChiefComingUp) => put("chief-coming-up", entry);

  return ChiefRecords.of({
    done: {
      append: (entry) => put("chief-done", entry),
      undo: Effect.fn("ChiefRecords.undo")(function* (id) {
        const result = yield* store
          .inTransaction(
            Effect.gen(function* () {
              const row = yield* store.getRecord("chief-done", id);
              if (Option.isNone(row) || row.value.body.undo !== "available") return null;
              const body = { ...row.value.body, undo: "done" as const };
              yield* store.putRecord({ ...row.value, body, updatedAt: yield* now });
              return body;
            }),
          )
          .pipe(Effect.mapError(storeFailure));
        if (result === null) {
          return yield* new ChiefError({ reason: "cannot-undo", detail: "Undo is unavailable." });
        }
        return result;
      }),
      list: list("chief-done", 100),
    },
    comingUp: {
      put: putComingUp,
      remind: Effect.fn("ChiefRecords.remind")(function* (input) {
        return yield* putComingUp({
          ...input,
          id: yield* random.uuidV4(),
          kind: "reminder",
          cardId: null,
        });
      }),
      finish: (ids) =>
        store
          .inTransaction(
            Effect.gen(function* () {
              const found: Array<ChiefComingUp> = [];
              for (const id of new Set(ids)) {
                const row = Option.getOrNull(yield* store.getRecord("chief-coming-up", id));
                if (row?.body.kind !== "reminder") continue;
                yield* store.removeRecord("chief-coming-up", id);
                found.push(row.body);
              }
              return found;
            }),
          )
          .pipe(Effect.mapError(storeFailure)),
      remove: (id) => store.removeRecord("chief-coming-up", id).pipe(Effect.mapError(storeFailure)),
      list: list("chief-coming-up", 100),
    },
    memories: {
      put: Effect.fn("ChiefRecords.remember")(function* ({ text, workspaceId, always = false }) {
        const memory: ChiefMemory = {
          id: yield* random.uuidV4(),
          at: yield* now,
          text,
          workspaceId,
          always,
        };
        return yield* put("chief-memory", memory);
      }),
      forget: (id) => store.removeRecord("chief-memory", id).pipe(Effect.mapError(storeFailure)),
      list: list("chief-memory", 200),
    },
  });
});

export const layer = Layer.effect(ChiefRecords, make);
