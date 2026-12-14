// @effect-diagnostics nodeBuiltinImport:off
import {
  CoordinatorError,
  StandingOrderId,
  WatchId,
  type CoordinatorWatch,
  type IsoDateTime,
  type StandingOrder,
  type ThreadId,
  type TurnContext,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { nowIso, storeFailed, type GrantCaller } from "./CoordinatorGrant.ts";
import { STANDING_ORDER_SEED } from "./grantSeed.ts";

export interface StandingOrderInput {
  readonly id?: StandingOrderId;
  readonly text: string;
  readonly scope: StandingOrder["scope"];
}

export interface WatchInput {
  readonly label: string;
  readonly condition: string;
  readonly dueAt: IsoDateTime;
  readonly threadId?: ThreadId;
}

export class StandingOrders extends Context.Service<
  StandingOrders,
  {
    /** Active orders, newest first. */
    readonly list: Effect.Effect<ReadonlyArray<StandingOrder>, CoordinatorError>;
    /** Editing keeps the order's creator and date; an unknown id fails `not_found`. */
    readonly upsert: (
      caller: GrantCaller,
      input: StandingOrderInput,
    ) => Effect.Effect<StandingOrder, CoordinatorError>;
    readonly retire: (id: StandingOrderId) => Effect.Effect<void, CoordinatorError>;
    /** Watches that are neither removed nor fired, soonest due first. */
    readonly watches: Effect.Effect<ReadonlyArray<CoordinatorWatch>, CoordinatorError>;
    readonly watch: (input: WatchInput) => Effect.Effect<CoordinatorWatch, CoordinatorError>;
    readonly removeWatch: (id: WatchId) => Effect.Effect<void, CoordinatorError>;
    readonly markWatchFired: (id: WatchId) => Effect.Effect<void, CoordinatorError>;
    /** Null unless the thread has an overseer. */
    readonly turnContextFor: (
      threadId: ThreadId,
      overseer: { readonly threadId: ThreadId; readonly title: string } | null,
    ) => Effect.Effect<TurnContext | null, CoordinatorError>;
  }
>()("t3/coordinator/StandingOrders") {}

/** Codex truncates a context entry near 4000 bytes. */
const TURN_CONTEXT_MAX_BYTES = 3500;
const TITLE_MAX = 120;
const LISTING_LIMIT = 500;
const bytes = (text: string) => new TextEncoder().encode(text).length;

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;

  const seed = Effect.gen(function* () {
    const existing = yield* store.listRecords({ kind: "standing-order", limit: 1 });
    if (existing.length > 0) return;
    const now = yield* nowIso;
    for (const order of STANDING_ORDER_SEED) {
      yield* store.putRecord({
        kind: "standing-order",
        id: order.id,
        status: "active",
        threadId: null,
        createdAt: now,
        updatedAt: now,
        body: {
          ...order,
          scope: { kind: "all-overseen" },
          createdAt: now,
          createdBy: "person",
          retiredAt: null,
        },
      });
    }
  });
  yield* store.inTransaction(seed).pipe(Effect.mapError(storeFailed));

  const list = store
    .listRecords({ kind: "standing-order", status: "active", limit: LISTING_LIMIT })
    .pipe(
      Effect.map((records) => records.map((record) => record.body)),
      Effect.mapError(storeFailed),
    );

  const upsert = Effect.fn("StandingOrders.upsert")(function* (
    caller: GrantCaller,
    input: StandingOrderInput,
  ) {
    const now = yield* nowIso;
    const id = input.id ?? StandingOrderId.make(`order_${NodeCrypto.randomUUID()}`);
    const existing = yield* store
      .getRecord("standing-order", id)
      .pipe(Effect.mapError(storeFailed));
    if (input.id !== undefined && Option.isNone(existing)) {
      return yield* new CoordinatorError({
        reason: "not_found",
        detail: `no standing order ${id}`,
      });
    }
    const body: StandingOrder = Option.match(existing, {
      onNone: () => ({
        id,
        text: input.text,
        scope: input.scope,
        createdAt: now,
        createdBy: caller.kind === "person" ? ("person" as const) : ("coordinator" as const),
        retiredAt: null,
      }),
      onSome: ({ body: current }) => ({
        ...current,
        text: input.text,
        scope: input.scope,
        retiredAt: null,
      }),
    });
    yield* store
      .putRecord({
        kind: "standing-order",
        id,
        status: "active",
        threadId: null,
        createdAt: body.createdAt,
        updatedAt: now,
        body,
      })
      .pipe(Effect.mapError(storeFailed));
    return body;
  });

  const retire = Effect.fn("StandingOrders.retire")(function* (id: StandingOrderId) {
    const existing = yield* store
      .getRecord("standing-order", id)
      .pipe(Effect.mapError(storeFailed));
    if (Option.isNone(existing)) {
      return yield* new CoordinatorError({
        reason: "not_found",
        detail: `no standing order ${id}`,
      });
    }
    if (existing.value.body.retiredAt !== null) return;
    const now = yield* nowIso;
    yield* store
      .putRecord({
        ...existing.value,
        status: "retired",
        updatedAt: now,
        body: { ...existing.value.body, retiredAt: now },
      })
      .pipe(Effect.mapError(storeFailed));
  });

  const watches = store.listRecords({ kind: "watch", status: "active", limit: LISTING_LIMIT }).pipe(
    Effect.map((records) =>
      records
        .map((record) => record.body)
        .toSorted((a, b) => (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : 0)),
    ),
    Effect.mapError(storeFailed),
  );

  const watch = Effect.fn("StandingOrders.watch")(function* (input: WatchInput) {
    const now = yield* nowIso;
    const body: CoordinatorWatch = {
      id: WatchId.make(`watch_${NodeCrypto.randomUUID()}`),
      label: input.label,
      condition: input.condition,
      dueAt: input.dueAt,
      threadId: input.threadId ?? null,
      createdAt: now,
      removedAt: null,
      firedAt: null,
    };
    yield* store
      .putRecord({
        kind: "watch",
        id: body.id,
        status: "active",
        threadId: body.threadId,
        createdAt: now,
        updatedAt: now,
        body,
      })
      .pipe(Effect.mapError(storeFailed));
    return body;
  });

  const closeWatch = (id: WatchId, field: "removedAt" | "firedAt", status: "removed" | "fired") =>
    Effect.gen(function* () {
      const existing = yield* store.getRecord("watch", id).pipe(Effect.mapError(storeFailed));
      if (Option.isNone(existing)) {
        return yield* new CoordinatorError({ reason: "not_found", detail: `no watch ${id}` });
      }
      if (existing.value.status !== "active") return;
      const now = yield* nowIso;
      yield* store
        .putRecord({
          ...existing.value,
          status,
          updatedAt: now,
          body: { ...existing.value.body, [field]: now },
        })
        .pipe(Effect.mapError(storeFailed));
    });

  const turnContextFor = Effect.fn("StandingOrders.turnContextFor")(function* (
    threadId: ThreadId,
    overseer: { readonly threadId: ThreadId; readonly title: string } | null,
  ) {
    if (overseer === null) return null;
    const title = overseer.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
    const header = [
      `You are overseen by the coordinator thread "${title}".`,
      "Report your status through coordinator_report_status.",
      "Send questions to the coordinator.",
    ].join("\n");

    const applicable = (yield* list).filter(
      (order) => order.scope.kind === "all-overseen" || order.scope.threadIds.includes(threadId),
    );
    const included: StandingOrder[] = [];
    let text = header;
    for (const order of applicable) {
      const next = `${included.length === 0 ? `${text}\nStanding orders:` : text}\n- ${order.text}`;
      if (bytes(next) > TURN_CONTEXT_MAX_BYTES) break;
      text = next;
      included.push(order);
    }
    return {
      key: "rucode_coordinator" as const,
      text,
      overseer: { threadId: overseer.threadId, title },
      standingOrders: included,
    } satisfies TurnContext;
  });

  return {
    list,
    upsert,
    retire,
    watches,
    watch,
    removeWatch: (id: WatchId) => closeWatch(id, "removedAt", "removed"),
    markWatchFired: (id: WatchId) => closeWatch(id, "firedAt", "fired"),
    turnContextFor,
  };
});

export const layer = Layer.effect(StandingOrders, make);
