// oxlint-disable effecttsgo/node-builtin-import -- Ids are minted with node:crypto's synchronous randomUUID.
import type { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  StandingOrderId,
  WatchId,
  type CoordinatorWatch,
  type CoordinatorCall,
  type CoordinatorPeer,
  type GrantEntry,
  type StandingOrder,
  type TurnContext,
} from "@t3tools/contracts/coordinator";
import {
  COORDINATOR_CONTEXT_MAX_BYTES,
  RUCODE_FLAG_INSTRUCTION,
  RUCODE_FLAG_RESERVE_BYTES,
  coordinatorContextText,
  coordinatorOversightInstructions,
  coordinatorRoleInstructions,
  byteLength,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { nowIso, storeFailed, type GrantCaller } from "./CoordinatorGrant.ts";
import { STANDING_ORDER_SEED } from "./grantSeed.ts";

type StandingOrderInput = {
  readonly id?: StandingOrderId;
  readonly text: string;
  readonly codexShare?: number;
  readonly forPerson?: boolean;
} & (
  | { readonly scope: StandingOrder["scope"]; readonly retire?: StandingOrderId }
  /** A replacement keeps the replaced order's scope unless it names one. */
  | { readonly scope?: StandingOrder["scope"]; readonly retire: StandingOrderId }
);

interface WatchInput {
  readonly label: string;
  readonly condition: string;
  readonly dueAt: IsoDateTime;
  readonly threadId?: ThreadId;
}

type Overseer = { readonly name: string; readonly environmentLabel: string } & (
  | { readonly threadId: ThreadId; readonly title: string }
  | { readonly reachable: boolean }
);

export const singleLine = (value: string, limit = 120) =>
  coordinatorContextText(value.replace(/\s+/g, " ").trim(), COORDINATOR_CONTEXT_MAX_BYTES - limit);

const isPersons = (order: StandingOrder) =>
  order.createdBy === "person" || order.forPerson === true;
/** Stable, so each side keeps the order it came in. */
const personsFirst = (orders: ReadonlyArray<StandingOrder>) =>
  orders.toSorted((a, b) => Number(isPersons(b)) - Number(isPersons(a)));

/** A null thread stands for one that no order names. */
const applicableOrders = (orders: ReadonlyArray<StandingOrder>, threadId: ThreadId | null) =>
  personsFirst(
    orders.filter(
      ({ scope }) =>
        scope.kind === "all-overseen" || (threadId !== null && scope.threadIds.includes(threadId)),
    ),
  );

const overseenHeader = (overseer: { readonly name: string; readonly environmentLabel: string }) =>
  [
    `You are overseen by the ${singleLine(overseer.name, 160)} coordinator on ${singleLine(overseer.environmentLabel, 480)}.`,
    "Report your status through coordinator_report_status.",
    "Send questions to the coordinator.",
  ].join("\n");

/** `turnContext.ts` appends the friction line inside the same cap, so orders cannot use its bytes. */
const OVERSEEN_CONTEXT_MAX_BYTES = COORDINATOR_CONTEXT_MAX_BYTES - RUCODE_FLAG_RESERVE_BYTES;

const leftOutNotice = (count: number) =>
  `Standing orders left out: ${count}. Your next status report returns them; do not report just to read them.`;

function fitOrders(header: string, orders: ReadonlyArray<StandingOrder>) {
  const lines = orders.map((order) => coordinatorContextText(`- ${order.text}`));
  const render = (count: number) =>
    count === 0 ? header : [header, "Standing orders:", ...lines.slice(0, count)].join("\n");
  const all = render(orders.length);
  const bytesLeft = OVERSEEN_CONTEXT_MAX_BYTES - byteLength(all);
  if (bytesLeft >= 0) return { included: orders, leftOut: [], text: all, bytesLeft };
  const room = OVERSEEN_CONTEXT_MAX_BYTES - byteLength(leftOutNotice(orders.length)) - 1;
  let count = 0;
  while (count < orders.length && byteLength(render(count + 1)) <= room) count++;
  return {
    included: orders.slice(0, count),
    leftOut: orders.slice(count),
    text: `${render(count)}\n${leftOutNotice(orders.length - count)}`,
    bytesLeft,
  };
}

/**
 * How `id` joining `orders` changes what threads see. `bytesLeft` is the room in the fullest
 * thread's context, below zero by what is too much. `warning` names the orders that stop reaching
 * some thread, `id` included, or is null. The coordinator's own thread is not counted: its mandate
 * lists every order.
 */
export function standingOrdersFit(
  orders: ReadonlyArray<StandingOrder>,
  id: StandingOrderId,
  overseer: { readonly name: string; readonly environmentLabel: string },
  overseen: ReadonlyArray<ThreadId>,
  coordinatorThreadId: ThreadId | null,
) {
  const header = overseenHeader(overseer);
  const others = orders.filter((order) => order.id !== id);
  const cut = new Set<StandingOrderId>();
  // Thread-scoped orders take room only in their own threads, so each audience fits differently.
  // Null is a thread overseen later. Named threads count only for `id`'s own scope: finished threads
  // that older orders still name read nothing.
  const scope = orders.find((order) => order.id === id)?.scope;
  const named = scope?.kind === "threads" ? scope.threadIds : [];
  const audiences = new Set([null, ...overseen, ...named]);
  if (coordinatorThreadId !== null) audiences.delete(coordinatorThreadId);
  let bytesLeft = OVERSEEN_CONTEXT_MAX_BYTES;
  for (const threadId of audiences) {
    const fit = (from: ReadonlyArray<StandingOrder>) =>
      fitOrders(header, applicableOrders(from, threadId));
    const already = new Set(fit(others).leftOut.map((order) => order.id));
    const now = fit(orders);
    bytesLeft = Math.min(bytesLeft, now.bytesLeft);
    for (const order of now.leftOut) {
      if (order.id === id || !already.has(order.id)) cut.add(order.id);
    }
  }
  if (cut.size === 0) return { bytesLeft, warning: null };
  const names = orders
    .filter((order) => cut.has(order.id))
    .map((order) => {
      const added = order.id === id ? " (the one you just set)" : "";
      return `${order.id}${added} "${order.text.replace(/\s+/g, " ").slice(0, 60)}"`;
    });
  return {
    bytesLeft,
    warning: `No room left in the turn context. Not shown to every thread it applies to: ${names.join("; ")}. Those threads are told only how many were left out until they report status, so retire or shorten orders to fit.`,
  };
}

export function coordinatorTurnContext(
  calls: readonly Pick<CoordinatorCall, "id" | "status" | "question">[],
  peers: readonly CoordinatorPeer[],
  hasChief = false,
) {
  const waiting = calls.filter((call) => call.status === "waits-for-you").slice(0, 8);
  const destinations = peers
    .filter((peer) => peer.reachable)
    .map((peer) => {
      const patterns =
        [...peer.scope.patterns, ...(peer.scope.unmatched ? ["unmatched threads"] : [])].join(
          ", ",
        ) || "no threads";
      return `Other coordinators: ${singleLine(peer.name, 160)} on ${singleLine(peer.environmentLabel)} covers ${singleLine(patterns, 320)}. Send it threads outside your scope with t3_thread_send (environmentId ${singleLine(peer.environmentId)}).`;
    });
  const lines = [coordinatorRoleInstructions({ hasChief })];
  if (waiting.length > 0) {
    lines.push("Waiting for the person:");
    const close =
      "If the person answered one in chat, close it with coordinator_complete_call done answered-in-chat; if events overtook one, done withdrawn with the reason";
    const prefixes = waiting.map((call) => `- ${singleLine(call.id)}: `);
    const fixed = byteLength([...lines, ...prefixes, close].join("\n"));
    const room = COORDINATOR_CONTEXT_MAX_BYTES - fixed;
    const reserve = Math.min(
      Math.max(0, room - waiting.length * 32),
      byteLength(destinations.join("\n")) + 1,
    );
    const perQuestion = Math.floor((room - reserve) / waiting.length);
    for (const [index, call] of waiting.entries())
      lines.push(prefixes[index] + singleLine(call.question, perQuestion));
    lines.push(close);
  }
  return coordinatorContextText([...lines, ...destinations].join("\n"));
}

/** Room for an order's notes and enough of its text to recognise it. */
const MANDATE_ORDER_MIN_BYTES = 130;

/** The coordinator's duty, permissions and orders; its own session rotation drops everything else. */
export function coordinatorMandate(
  grant: ReadonlyArray<GrantEntry>,
  orders: ReadonlyArray<StandingOrder>,
  hasCodexTarget: boolean,
  hasChief = false,
) {
  const active = grant.filter((entry) => entry.enabled && entry.retiredAt === null);
  const labels = (section: GrantEntry["section"]) =>
    active
      .filter((entry) => entry.section === section)
      .map(({ label, limits }) =>
        limits.repositories === undefined
          ? label
          : `${label} (${limits.repositories.map((name) => name.replace("github.com/", "")).join(", ")})`,
      )
      .join("; ") || "nothing";
  const isGeneral = (order: StandingOrder) => order.scope.kind === "all-overseen";
  const ranked = personsFirst([
    ...orders.filter(isGeneral),
    ...orders.filter((order) => !isGeneral(order)),
  ]);
  const prefixOf = ({ scope, codexShare }: StandingOrder) => {
    const notes = [
      ...(scope.kind === "threads" ? [`only ${scope.threadIds.length} named thread(s)`] : []),
      ...(codexShare === undefined ? [] : [`Codex at least ${Math.round(codexShare * 100)}%`]),
    ];
    return notes.length === 0 ? "- " : `- (${notes.join("; ")}) `;
  };
  const lines = [
    coordinatorOversightInstructions({ hasChief }),
    singleLine(`You may do without asking: ${labels("without-asking")}.`, 900),
    singleLine(`Only the person may decide: ${labels("still-yours")}.`, 500),
    "Standing orders, yours to see followed (full wording in `coordinator_overview`):",
  ];
  const tail = hasCodexTarget
    ? []
    : [
        "No order carries a codexShare, so nothing wakes you when Codex use runs low. If an order asks for Codex, set it again with one.",
      ];
  const free = COORDINATOR_CONTEXT_MAX_BYTES - byteLength([...lines, ...tail].join("\n"));
  const listed = ranked.slice(0, Math.floor(free / MANDATE_ORDER_MIN_BYTES));
  if (listed.length < ranked.length) {
    tail.unshift(`- ${ranked.length - listed.length} more orders are only in the overview.`);
  }
  const prefixes = listed.map(prefixOf);
  let room =
    COORDINATOR_CONTEXT_MAX_BYTES - byteLength([...lines, ...prefixes, ...tail].join("\n"));
  const texts = new Map<StandingOrder, string>();
  // Shortest first, so what short orders leave unused goes to the long ones.
  const byLength = listed.toSorted((a, b) => byteLength(a.text) - byteLength(b.text));
  for (const [index, order] of byLength.entries()) {
    const share = Math.floor(room / (byLength.length - index));
    const text = singleLine(order.text, COORDINATOR_CONTEXT_MAX_BYTES);
    const shown = byteLength(text) <= share ? text : `${singleLine(text, Math.max(0, share - 3))}…`;
    texts.set(order, shown);
    room -= byteLength(shown);
  }
  return coordinatorContextText(
    [...lines, ...listed.map((order, index) => prefixes[index]! + texts.get(order)!), ...tail].join(
      "\n",
    ),
  );
}

export class StandingOrders extends Context.Service<
  StandingOrders,
  {
    /** Active orders, newest first, up to the listing limit. */
    readonly list: Effect.Effect<ReadonlyArray<StandingOrder>, CoordinatorError>;
    /** Every active order, newest first. */
    readonly allActive: Effect.Effect<ReadonlyArray<StandingOrder>, CoordinatorError>;
    /** The orders an overseen thread's turn context has no room for, the person's first. */
    readonly leftOutFor: (
      threadId: ThreadId,
      overseer: { readonly name: string; readonly environmentLabel: string },
    ) => Effect.Effect<ReadonlyArray<StandingOrder>, CoordinatorError>;
    /**
     * Editing keeps the order's creator and date; an unknown id fails `not_found`. `retire` ends
     * another active order in the same transaction, and nothing is saved when it names none. A new
     * order takes the date of the one it retires, and with it its place when room runs out.
     */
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
      overseer: Overseer | null,
    ) => Effect.Effect<TurnContext | null, CoordinatorError>;
  }
>()("t3/coordinator/StandingOrders") {}

const TITLE_MAX = 120;
const LISTING_LIMIT = 500;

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

  const active = (limit: number) =>
    store.listRecords({ kind: "standing-order", status: "active", limit }).pipe(
      Effect.map((records) => records.map((record) => record.body)),
      Effect.mapError(storeFailed),
    );
  const list = active(LISTING_LIMIT);
  // What fits is decided over all of them: a cap would drop an old order before its scope is read.
  const allActive = active(Number.MAX_SAFE_INTEGER);

  const write = Effect.fnUntraced(function* (caller: GrantCaller, input: StandingOrderInput) {
    const now = yield* nowIso;
    const replaced =
      input.retire === undefined
        ? Option.none()
        : yield* store.getRecord("standing-order", input.retire).pipe(Effect.mapError(storeFailed));
    if (
      input.retire !== undefined &&
      (Option.isNone(replaced) || replaced.value.status !== "active")
    ) {
      return yield* new CoordinatorError({
        reason: "not_found",
        detail: `no active standing order ${input.retire}`,
      });
    }
    // The input type requires a scope whenever nothing is replaced.
    const scope = input.scope ?? Option.getOrThrow(replaced).body.scope;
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
        scope,
        ...(input.codexShare === undefined ? {} : { codexShare: input.codexShare }),
        createdAt: Option.match(replaced, {
          onNone: () => now,
          onSome: (order) => order.body.createdAt,
        }),
        createdBy: caller.kind === "person" ? ("person" as const) : ("coordinator" as const),
        ...(caller.kind !== "person" && input.forPerson === true ? { forPerson: true } : {}),
        retiredAt: null,
      }),
      onSome: ({ body: current }) => ({
        ...current,
        text: input.text,
        scope,
        ...(input.codexShare === undefined ? {} : { codexShare: input.codexShare }),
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
    if (input.retire !== undefined) yield* retire(input.retire);
    return body;
  });

  const upsert = Effect.fn("StandingOrders.upsert")(
    (caller: GrantCaller, input: StandingOrderInput) =>
      store
        .inTransaction(write(caller, input))
        .pipe(
          Effect.mapError((error) =>
            error._tag === "CoordinatorError" ? error : storeFailed(error),
          ),
        ),
  );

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

  const closeWatch = Effect.fn("StandingOrders.closeWatch")(function* (
    id: WatchId,
    field: "removedAt" | "firedAt",
    status: "removed" | "fired",
  ) {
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

  const fitFor = (
    threadId: ThreadId,
    overseer: { readonly name: string; readonly environmentLabel: string },
  ) =>
    Effect.map(allActive, (orders) =>
      fitOrders(overseenHeader(overseer), applicableOrders(orders, threadId)),
    );

  const turnContextFor = Effect.fn("StandingOrders.turnContextFor")(function* (
    threadId: ThreadId,
    overseer: Overseer | null,
  ) {
    if (overseer === null) return null;
    const name = singleLine(overseer.name, 160);
    const label = singleLine(overseer.environmentLabel, 480);
    if ("reachable" in overseer) {
      const text = overseer.reachable
        ? `Your coordinator is ${name} on ${label}. Report status with coordinator_report_status; RuCode forwards it. Send questions there with coordinator_report_status.\n${RUCODE_FLAG_INSTRUCTION}`
        : `No coordinator is reachable right now (${name} on ${label} is unreachable). Carry on with your task and put questions to the person in this thread.`;
      return {
        key: "rucode_coordinator",
        text: coordinatorContextText(text),
        overseer: null,
        standingOrders: [],
      } satisfies TurnContext;
    }
    const title = overseer.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
    const { included, text } = yield* fitFor(threadId, overseer);
    return {
      key: "rucode_coordinator" as const,
      text,
      overseer: { threadId: overseer.threadId, title },
      standingOrders: included,
    } satisfies TurnContext;
  });

  return {
    list,
    allActive,
    leftOutFor: (
      threadId: ThreadId,
      overseer: { readonly name: string; readonly environmentLabel: string },
    ) => Effect.map(fitFor(threadId, overseer), ({ leftOut }) => leftOut),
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
