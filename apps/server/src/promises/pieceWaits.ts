import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorError } from "@t3tools/contracts/coordinator";
import type { LoginReading, PieceWaitParameters, PieceWaits } from "@t3tools/contracts/promises";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { storeFailed } from "../coordinator/CoordinatorGrant.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { waitRefusal } from "./judge.ts";
import { clip } from "./readers.ts";
import * as WorkReading from "./WorkReading.ts";

type Wait = PieceWaits["waits"][number];
type Target = Pick<PieceWaitParameters, "initiative" | "part">;

export const pieceWaitId = ({ initiative, part }: Target) => JSON.stringify([initiative, part]);

export function waitEndsAt(wait: Wait): string {
  return [wait.nextCheckAt, wait.endedAt].reduce<string>(
    (end, at) => (at !== undefined && Date.parse(at) < Date.parse(end) ? at : end),
    wait.until,
  );
}

const refuse = (detail: string) => new CoordinatorError({ reason: "grant_refused", detail });
const nameOf = ({ initiative, part }: Target) => `${initiative}/${part}`;

function pieceReading(reading: LoginReading | null, target: Target) {
  const piece = reading?.initiatives
    .find(({ slug }) => slug === target.initiative)
    ?.pieces.find(({ part }) => part === target.part);
  const identityFailed =
    reading === null ||
    reading.failed.some(({ source }) =>
      ["login", "initiatives", `initiative:${target.initiative}`].includes(source),
    );
  const repo = piece?.repo;
  const failed =
    identityFailed ||
    reading.failed.some(
      ({ source }) =>
        source === "feed" ||
        source === "pull-requests" ||
        source === "waits" ||
        (repo != null &&
          (source === `branches:${repo}` || source === `branches:${repo.split("/").at(-1)}`)),
    );
  return { piece, identityFailed, failed };
}

const readTarget = Effect.fn("PieceWaits.readTarget")(function* (target: Target) {
  const reader = yield* Effect.serviceOption(WorkReading.WorkReading);
  const reading = Option.isNone(reader)
    ? null
    : yield* reader.value.read.pipe(
        Effect.catchDefect((defect) =>
          Effect.logError("Could not read the work for a piece wait", { defect }).pipe(
            Effect.as(null),
          ),
        ),
      );
  const { piece, identityFailed, failed } = pieceReading(reading, target);
  if (piece === undefined && !identityFailed) {
    return yield* refuse(`This login has no piece ${nameOf(target)}.`);
  }
  return { piece, failed };
});

const getStore = Effect.serviceOption(CoordinatorStore.CoordinatorStore).pipe(
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.fail(
          new CoordinatorError({
            reason: "store_failed",
            detail: "The wait store is unavailable.",
          }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);

const inTransaction = <A>(
  store: CoordinatorStore.CoordinatorStore["Service"],
  effect: Effect.Effect<A, CoordinatorStore.CoordinatorStoreError | CoordinatorError>,
) =>
  store
    .inTransaction(effect)
    .pipe(
      Effect.mapError((error) => (error._tag === "CoordinatorError" ? error : storeFailed(error))),
    );

const readingNotice = (failed: boolean) =>
  failed ? " Could not read the work completely. The wait limit was not reset." : "";

function waitDescription({ reason, need, person }: Wait) {
  const missing = need?.trim() ? `, needs ${clip(need.replace(/\s+/gu, " ").trim(), 900)}` : "";
  const who = person?.trim() ? `, for ${person.replace(/\s+/gu, " ").trim()}` : "";
  return `${reason}${missing}${who}`;
}

export const setWait = Effect.fn("PieceWaits.setWait")(function* (
  caller: ThreadId,
  { action: _, initiative, part, ...input }: Extract<PieceWaitParameters, { action: "set" }>,
) {
  const target = { initiative, part };
  const { piece, failed } = yield* readTarget(target);
  const store = yield* getStore;
  const id = pieceWaitId(target);
  return yield* inTransaction(
    store,
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      const old = Option.getOrUndefined(yield* store.getRecord("piece-wait", id));
      const first = old?.body.firstSetAt;
      const recorded = piece?.recorded;
      const firstSetAt =
        first === undefined ||
        (!failed && recorded != null && Date.parse(recorded.at) > Date.parse(first))
          ? at
          : first;
      const wait = { ...input, setAt: at, setBy: caller };
      const refusal = waitRefusal(wait, Date.parse(firstSetAt), {
        part,
        title: piece?.title ?? part,
      });
      if (refusal !== null) return yield* refuse(refusal + readingNotice(failed));
      const until = waitEndsAt(wait);
      if (!(Date.parse(until) > DateTime.toEpochMillis(now))) {
        return yield* refuse("Give an end time after now for this wait." + readingNotice(failed));
      }

      yield* store.putRecord({
        kind: "piece-wait",
        id,
        status: null,
        threadId: null,
        createdAt: old?.createdAt ?? at,
        updatedAt: at,
        body: {
          ...target,
          firstSetAt,
          waits: [...(old?.body.waits ?? []).slice(-49), wait],
        },
      });
      return {
        say: `Recorded a wait for ${nameOf(target)} (${waitDescription(wait)}) until ${until}.${readingNotice(failed)}`,
      };
    }),
  );
});

export const endWait = Effect.fn("PieceWaits.endWait")(function* (
  target: Extract<PieceWaitParameters, { action: "end" }>,
) {
  const { failed } = yield* readTarget(target);
  const store = yield* getStore;
  return yield* inTransaction(
    store,
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const at = DateTime.formatIso(now);
      const old = Option.getOrUndefined(yield* store.getRecord("piece-wait", pieceWaitId(target)));
      const last = old?.body.waits.at(-1);
      if (
        old === undefined ||
        last === undefined ||
        Date.parse(waitEndsAt(last)) <= DateTime.toEpochMillis(now)
      ) {
        return yield* refuse(
          `There is no active wait for ${nameOf(target)}.` + readingNotice(failed),
        );
      }
      yield* store.putRecord({
        ...old,
        updatedAt: at,
        body: { ...old.body, waits: [...old.body.waits.slice(0, -1), { ...last, endedAt: at }] },
      });
      return { say: `Ended the wait for ${nameOf(target)}.${readingNotice(failed)}` };
    }),
  );
});
