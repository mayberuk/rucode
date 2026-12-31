import {
  ChiefError,
  type ChiefComingUp,
  type ChiefMemory,
  type ChiefOpenDetailsResult,
} from "@t3tools/contracts/chief";
import { renderMail, renderMails } from "@t3tools/shared/chief/mail";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { mailOf } from "./chiefMail.ts";
import { ChiefRecords } from "./services.ts";

const OPEN_DETAILS_CHARS = 60_000;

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
    mail: {
      openDetails: Effect.fn("ChiefRecords.openDetails")(function* (ids) {
        const details: Array<ChiefOpenDetailsResult["details"][number]> = [];
        const missing: Array<string> = [];
        const leftOut: Array<string> = [];
        let room = OPEN_DETAILS_CHARS;
        for (const id of new Set(ids)) {
          const found = Option.getOrNull(yield* store.getRecord("chief-detail", id));
          if (found === null) {
            missing.push(id);
            continue;
          }
          const { title, text } = found.body;
          if (details.length > 0 && text.length > room) {
            leftOut.push(id);
            continue;
          }
          room -= text.length;
          details.push({ id, title, text });
        }
        return {
          details,
          ...(missing.length === 0 ? {} : { missing }),
          ...(leftOut.length === 0 ? {} : { leftOut }),
        };
      }, Effect.mapError(storeFailure)),
      read: Effect.fn("ChiefRecords.readMail")(function* (input) {
        const gone = new ChiefError({
          reason: "not-found",
          detail: "This message is no longer kept.",
        });
        if ("detailId" in input) {
          const detail = yield* Effect.gen(function* () {
            const found = Option.getOrNull(yield* store.getRecord("chief-detail", input.detailId));
            const message =
              found && Option.getOrNull(yield* store.getRecord("chief-held", found.body.messageId));
            // Until Chief has the message, only its sender's server shows it.
            return message?.status === "held" ? null : found;
          }).pipe(Effect.mapError(storeFailure));
          return detail === null ? yield* gone : { text: detail.body.text };
        }
        const { rows, stoppedIds } = yield* Effect.gen(function* () {
          const ride = Option.getOrNull(yield* store.getRecord("chief-ride", input.runId))?.body;
          return {
            rows: yield* Effect.forEach(ride?.messageIds ?? [], (id) =>
              store.getRecord("chief-held", id),
            ),
            stoppedIds: ride?.stoppedIds ?? [],
          };
        }).pipe(Effect.mapError(storeFailure));
        const mails = rows
          .flatMap(Option.toArray)
          .map(({ body }) => renderMail(mailOf(body, stoppedIds.includes(body.messageId), null)));
        return mails.length === 0 ? yield* gone : { text: renderMails(mails) };
      }),
    },
  });
});

export const layer = Layer.effect(ChiefRecords, make);
