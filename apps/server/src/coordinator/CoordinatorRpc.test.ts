import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCallId,
  CoordinatorCreateInput,
  CoordinatorUpdateInput,
  CoordinatorError,
  GrantEntryId,
  StandingOrderId,
  WatchId,
  type CoordinatorCall,
  type CoordinatorSnapshot,
  type Fact,
  type GrantEntry,
  type OverseenLink,
  type StandingOrder,
} from "@t3tools/contracts/coordinator";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { makeHandlers } from "./CoordinatorRpc.ts";
import {
  unavailable,
  type CoordinatorCaller,
  type CoordinatorService,
} from "./CoordinatorService.ts";

const coordinatorMethods = [
  WS_METHODS.coordinatorSubscribe,
  WS_METHODS.coordinatorGetBoard,
  WS_METHODS.coordinatorListCalls,
  WS_METHODS.coordinatorListWakes,
  WS_METHODS.coordinatorCreate,
  WS_METHODS.coordinatorUpdate,
  WS_METHODS.coordinatorStartFresh,
  WS_METHODS.coordinatorRemove,
  WS_METHODS.coordinatorOversee,
  WS_METHODS.coordinatorRelease,
  WS_METHODS.coordinatorDecideCall,
  WS_METHODS.coordinatorAskWhy,
  WS_METHODS.coordinatorSetRuleEffect,
  WS_METHODS.coordinatorSnoozeRule,
  WS_METHODS.coordinatorUpsertGrantEntry,
  WS_METHODS.coordinatorRetireGrantEntry,
  WS_METHODS.coordinatorUpsertStandingOrder,
  WS_METHODS.coordinatorRetireStandingOrder,
  WS_METHODS.coordinatorRemoveWatch,
  WS_METHODS.coordinatorSetHold,
  WS_METHODS.coordinatorSetSettings,
  WS_METHODS.coordinatorSetFlagStatus,
  WS_METHODS.coordinatorMarkDeadLetterRead,
] as const;

const at = "2026-12-13T10:30:00.000Z" as const;
const worker = ThreadId.make("thread-worker");
const callId = CoordinatorCallId.make("call_one");
const grantId = GrantEntryId.make("grant_one");
const orderId = StandingOrderId.make("order_one");
const watchId = WatchId.make("watch_one");

const createInput = {
  name: "Work",
  scope: { patterns: ["gitlab.sezzle.com/*", "MOBILE-*"], unmatched: false },
  providerInstanceId: ProviderInstanceId.make("codex-work"),
  model: "model-b",
  dailyBudgetUsd: 0.01,
};
const profile = { ...createInput, createdAt: at };
const updateInput = { name: "Home", scope: { patterns: [], unmatched: true }, dailyBudgetUsd: 25 };
const decodeCreate = Schema.decodeUnknownOption(CoordinatorCreateInput);
const decodeUpdate = Schema.decodeUnknownOption(CoordinatorUpdateInput);

const unknownFact = <A>(source: Fact<A>["source"]): Fact<A> => ({
  value: null,
  source,
  observedAt: at,
  budgetSeconds: null,
});

const snapshot: CoordinatorSnapshot = {
  generatedAt: at,
  coordinatorThreadId: ThreadId.make("thread-coordinator"),
  sources: [],
  threads: [],
  calls: {
    open: [],
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: 0, toReview: 0 },
  },
  rules: [],
  cacheWindow: unknownFact("session-file"),
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: [],
  standingOrders: [],
  host: unknownFact("referee"),
  spend: unknownFact("usage-pricing"),
  modelMix: unknownFact("usage-pricing"),
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: unknownFact("dispatch-cli"),
};

const call: CoordinatorCall = {
  id: callId,
  createdAt: at,
  threadId: worker,
  class: "direction",
  status: "approved",
  question: "Which way?",
  options: [
    { key: "left", label: "Left" },
    { key: "right", label: "Right" },
  ],
  recommended: "left",
  chosen: "right",
  why: [
    { text: "It is shorter.", source: { kind: "common-sense", ref: "-", label: "reasoning" } },
    { text: "It is already built.", source: { kind: "repo", ref: "src", label: "repo" } },
  ],
  rejected: [{ option: "left", text: "Longer." }],
  reverse: { reversible: true, how: "Switch back.", cost: "One edit.", undoEstimate: null },
  evidence: [],
  evidenceNote: "none",
  grantEntryId: null,
  outsideGrant: false,
  comparison: null,
  actedAt: at,
  reviewedAt: null,
  previousStatus: "waits-for-you",
  askWhy: [],
  dispatchDecision: null,
  helperThreadId: null,
};

const link: OverseenLink = {
  threadId: worker,
  overseerThreadId: ThreadId.make("thread-coordinator"),
  reason: "marked-by-person",
  createdAt: at,
  createdBy: "person",
  releasedAt: null,
};

const grantEntry: GrantEntry = {
  id: grantId,
  section: "without-asking",
  action: "merge",
  label: "Merge",
  words: "merge when green",
  saidOn: "2026-12-13",
  limits: {},
  enabled: true,
  updatedAt: at,
  retiredAt: null,
  usedToday: 0,
};

const order: StandingOrder = {
  id: orderId,
  text: "Ask before releasing.",
  scope: { kind: "all-overseen" },
  createdAt: at,
  createdBy: "person",
  retiredAt: null,
};

const failedOn = (method: string) =>
  Effect.fail(new CoordinatorError({ reason: "not_found", detail: `unexpected ${method}` }));

const group = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof coordinatorMethods)[number]
    > => !(coordinatorMethods as ReadonlyArray<string>).includes(tag),
  ),
);

const makeRig = Effect.gen(function* () {
  const seen = yield* Ref.make<ReadonlyArray<string>>([]);
  const note = (entry: string, caller: CoordinatorCaller) =>
    Ref.update(seen, (entries) => [...entries, `${entry}@${caller.kind}`]);
  const service: CoordinatorService["Service"] = {
    ...unavailable,
    subscribe: (caller) =>
      caller.kind === "person"
        ? Stream.make(snapshot)
        : Stream.fail(new CoordinatorError({ reason: "grant_refused", detail: "caller" })),
    board: (caller, input) =>
      note(`board ${input.since}`, caller).pipe(Effect.as({ rows: [], now: at })),
    listCalls: (caller, input) =>
      note(`listCalls ${JSON.stringify(input)}`, caller).pipe(Effect.as([call])),
    listWakes: (caller, input) =>
      note(`listWakes ${JSON.stringify(input)}`, caller).pipe(Effect.as([])),
    create: (caller, input) => {
      expect(input).toEqual(createInput);
      return note("create", caller).pipe(Effect.as({ profile, threadId: worker }));
    },
    update: (caller, input) => {
      expect(input).toEqual(updateInput);
      return note("update", caller).pipe(Effect.as({ ...profile, ...updateInput }));
    },
    startFresh: (caller) => note("startFresh", caller).pipe(Effect.as({ threadId: worker })),
    remove: (caller) => note("remove", caller).pipe(Effect.as({ released: 3, supersededCalls: 2 })),
    oversee: (caller, input) =>
      note(`oversee ${input.threadId} ${input.reason ?? "default"}`, caller).pipe(Effect.as(link)),
    release: (caller, threadId) => note(`release ${threadId}`, caller),
    decideCall: (caller, id, decision) =>
      id === callId && decision.action === "approve" && decision.option === "right"
        ? note(`decideCall ${id}`, caller).pipe(Effect.as(call))
        : failedOn("decideCall"),
    askWhy: (caller, id, question) =>
      id === callId && question === "Why not left?"
        ? note(`askWhy ${id}`, caller).pipe(Effect.as(call))
        : failedOn("askWhy"),
    setRuleEffect: (caller, ruleId, effect) => note(`setRuleEffect ${ruleId} ${effect}`, caller),
    snoozeRule: (caller, ruleId, until) => note(`snoozeRule ${ruleId} ${until}`, caller),
    upsertGrantEntry: (caller, input) =>
      note(`upsertGrantEntry ${input.label}`, caller).pipe(Effect.as(grantEntry)),
    retireGrantEntry: (caller, id) => note(`retireGrantEntry ${id}`, caller),
    upsertStandingOrder: (caller, input) =>
      note(`upsertStandingOrder ${input.text}`, caller).pipe(Effect.as(order)),
    retireStandingOrder: (caller, id) => note(`retireStandingOrder ${id}`, caller),
    removeWatch: (caller, id) => note(`removeWatch ${id}`, caller),
    setHold: (caller, input) => note(`setHold ${JSON.stringify(input)}`, caller),
    setSettings: (caller, input) => note(`setSettings ${JSON.stringify(input)}`, caller),
    setFlagStatus: (caller, input) => note(`setFlagStatus ${JSON.stringify(input)}`, caller),
    markDeadLetterRead: (caller, id) => note(`markDeadLetterRead ${id}`, caller),
  };
  const handlers = group.toLayer(makeHandlers(service));
  const clientWith = (
    scopes: ReadonlyArray<typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope>,
  ) =>
    RpcTest.makeClient(group).pipe(
      Effect.provide(Layer.merge(handlers, RpcAuthorization.layer(scopes))),
    );
  return { seen, clientWith };
});

it.effect("a read-scoped client subscribes and receives the current snapshot", () =>
  Effect.gen(function* () {
    const { seen, clientWith } = yield* makeRig;
    const reader = yield* clientWith([AuthOrchestrationReadScope]);
    expect(
      Array.from(yield* Stream.runCollect(reader[WS_METHODS.coordinatorSubscribe]({}))),
    ).toEqual([snapshot]);
    expect(yield* reader[WS_METHODS.coordinatorGetBoard]({ since: at })).toEqual({
      rows: [],
      now: at,
    });
    expect(
      yield* reader[WS_METHODS.coordinatorListCalls]({ status: "approved", limit: 3 }),
    ).toEqual({
      calls: [call],
    });
    expect(yield* reader[WS_METHODS.coordinatorListWakes]({})).toEqual({ wakes: [] });
    expect(yield* Ref.get(seen)).toEqual([
      `board ${at}@person`,
      `listCalls {"status":"approved","limit":3}@person`,
      "listWakes {}@person",
    ]);
  }),
);

it.effect("an operate scope alone cannot subscribe", () =>
  Effect.gen(function* () {
    const { clientWith } = yield* makeRig;
    const operator = yield* clientWith([AuthOrchestrationOperateScope]);
    expect(
      yield* Stream.runCollect(operator[WS_METHODS.coordinatorSubscribe]({})).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthOrchestrationReadScope,
    });
  }),
);

it.effect(
  "a read-scoped client is refused every coordinator mutation and nothing reaches the service",
  () =>
    Effect.gen(function* () {
      const { seen, clientWith } = yield* makeRig;
      const reader = yield* clientWith([AuthOrchestrationReadScope]);
      const attempts = {
        [WS_METHODS.coordinatorCreate]: reader[WS_METHODS.coordinatorCreate](createInput),
        [WS_METHODS.coordinatorUpdate]: reader[WS_METHODS.coordinatorUpdate](updateInput),
        [WS_METHODS.coordinatorStartFresh]: reader[WS_METHODS.coordinatorStartFresh]({}),
        [WS_METHODS.coordinatorRemove]: reader[WS_METHODS.coordinatorRemove]({}),
        [WS_METHODS.coordinatorOversee]: reader[WS_METHODS.coordinatorOversee]({
          threadId: worker,
        }),
        [WS_METHODS.coordinatorRelease]: reader[WS_METHODS.coordinatorRelease]({
          threadId: worker,
        }),
        [WS_METHODS.coordinatorDecideCall]: reader[WS_METHODS.coordinatorDecideCall]({
          callId,
          decision: { action: "approve", option: "right" },
        }),
        [WS_METHODS.coordinatorAskWhy]: reader[WS_METHODS.coordinatorAskWhy]({
          callId,
          question: "Why not left?",
        }),
        [WS_METHODS.coordinatorSetRuleEffect]: reader[WS_METHODS.coordinatorSetRuleEffect]({
          ruleId: "thread-failed",
          effect: "panel",
        }),
        [WS_METHODS.coordinatorSnoozeRule]: reader[WS_METHODS.coordinatorSnoozeRule]({
          ruleId: "thread-failed",
          until: null,
        }),
        [WS_METHODS.coordinatorUpsertGrantEntry]: reader[WS_METHODS.coordinatorUpsertGrantEntry]({
          section: "without-asking",
          action: "merge",
          label: "Merge",
          words: "merge when green",
          saidOn: "2026-12-13",
          limits: {},
          enabled: true,
        }),
        [WS_METHODS.coordinatorRetireGrantEntry]: reader[WS_METHODS.coordinatorRetireGrantEntry]({
          id: grantId,
        }),
        [WS_METHODS.coordinatorUpsertStandingOrder]: reader[
          WS_METHODS.coordinatorUpsertStandingOrder
        ]({
          text: "Ask before releasing.",
          scope: { kind: "all-overseen" },
        }),
        [WS_METHODS.coordinatorRetireStandingOrder]: reader[
          WS_METHODS.coordinatorRetireStandingOrder
        ]({ id: orderId }),
        [WS_METHODS.coordinatorRemoveWatch]: reader[WS_METHODS.coordinatorRemoveWatch]({
          id: watchId,
        }),
        [WS_METHODS.coordinatorSetHold]: reader[WS_METHODS.coordinatorSetHold]({
          threadId: worker,
          hold: null,
        }),
        [WS_METHODS.coordinatorSetSettings]: reader[WS_METHODS.coordinatorSetSettings]({
          dailyBudgetUsd: 5,
        }),
        [WS_METHODS.coordinatorSetFlagStatus]: reader[WS_METHODS.coordinatorSetFlagStatus]({
          at: "t",
          summary: "s",
          status: "fixed",
        }),
        [WS_METHODS.coordinatorMarkDeadLetterRead]: reader[
          WS_METHODS.coordinatorMarkDeadLetterRead
        ]({ id: "dead_41" }),
      };
      for (const [method, attempt] of Object.entries(attempts)) {
        expect({ method, error: yield* Effect.flip(attempt) }).toMatchObject({
          method,
          error: {
            _tag: "EnvironmentAuthorizationError",
            requiredScope: AuthOrchestrationOperateScope,
            requiredPermission: AuthOrchestrationOperateScope,
          },
        });
      }
      expect(Object.keys(attempts).toSorted()).toEqual(
        coordinatorMethods
          .filter(
            (method) =>
              method !== WS_METHODS.coordinatorSubscribe &&
              method !== WS_METHODS.coordinatorGetBoard &&
              method !== WS_METHODS.coordinatorListCalls &&
              method !== WS_METHODS.coordinatorListWakes,
          )
          .toSorted(),
      );
      expect(yield* Ref.get(seen)).toEqual([]);
    }),
);

it.effect("an operate-scoped client decides a call and the decision round-trips", () =>
  Effect.gen(function* () {
    const { seen, clientWith } = yield* makeRig;
    const operator = yield* clientWith([AuthOrchestrationOperateScope]);
    expect(
      yield* operator[WS_METHODS.coordinatorDecideCall]({
        callId,
        decision: { action: "approve", option: "right" },
      }),
    ).toEqual({ call });
    expect(yield* Ref.get(seen)).toEqual([`decideCall ${callId}@person`]);
    expect(yield* Effect.flip(operator[WS_METHODS.coordinatorListCalls]({}))).toMatchObject({
      _tag: "EnvironmentAuthorizationError",
      requiredScope: AuthOrchestrationReadScope,
    });
  }),
);

it.effect("a decision the service refuses reaches the client as the coordinator's own error", () =>
  Effect.gen(function* () {
    const { clientWith } = yield* makeRig;
    const operator = yield* clientWith([AuthOrchestrationOperateScope]);
    expect(
      yield* Effect.flip(
        operator[WS_METHODS.coordinatorDecideCall]({ callId, decision: { action: "keep" } }),
      ),
    ).toMatchObject({
      _tag: "CoordinatorError",
      reason: "not_found",
      detail: "unexpected decideCall",
    });
  }),
);

it.effect(
  "each operate method acts as the person and maps its answer to the contract's shape",
  () =>
    Effect.gen(function* () {
      const { seen, clientWith } = yield* makeRig;
      const operator = yield* clientWith([AuthOrchestrationOperateScope]);
      expect(yield* operator[WS_METHODS.coordinatorCreate](createInput)).toEqual({
        profile,
        threadId: worker,
      });
      expect(yield* operator[WS_METHODS.coordinatorUpdate](updateInput)).toEqual({
        ...profile,
        ...updateInput,
      });
      expect(yield* operator[WS_METHODS.coordinatorStartFresh]({})).toEqual({ threadId: worker });
      expect(yield* operator[WS_METHODS.coordinatorRemove]({})).toEqual({
        released: 3,
        supersededCalls: 2,
      });
      expect(yield* operator[WS_METHODS.coordinatorOversee]({ threadId: worker })).toEqual({
        link,
      });
      expect(yield* operator[WS_METHODS.coordinatorRelease]({ threadId: worker })).toEqual({});
      expect(
        yield* operator[WS_METHODS.coordinatorAskWhy]({ callId, question: "Why not left?" }),
      ).toEqual({ call });
      expect(
        yield* operator[WS_METHODS.coordinatorSetRuleEffect]({
          ruleId: "thread-failed",
          effect: "panel",
        }),
      ).toEqual({});
      expect(
        yield* operator[WS_METHODS.coordinatorSnoozeRule]({ ruleId: "thread-failed", until: at }),
      ).toEqual({});
      expect(
        yield* operator[WS_METHODS.coordinatorUpsertGrantEntry]({
          section: "without-asking",
          action: "merge",
          label: "Merge",
          words: "merge when green",
          saidOn: "2026-12-13",
          limits: {},
          enabled: true,
        }),
      ).toEqual({ entry: grantEntry });
      expect(yield* operator[WS_METHODS.coordinatorRetireGrantEntry]({ id: grantId })).toEqual({});
      expect(
        yield* operator[WS_METHODS.coordinatorUpsertStandingOrder]({
          text: "Ask before releasing.",
          scope: { kind: "all-overseen" },
        }),
      ).toEqual({ order });
      expect(yield* operator[WS_METHODS.coordinatorRetireStandingOrder]({ id: orderId })).toEqual(
        {},
      );
      expect(yield* operator[WS_METHODS.coordinatorRemoveWatch]({ id: watchId })).toEqual({});
      expect(yield* operator[WS_METHODS.coordinatorSetSettings]({ dailyBudgetUsd: 5 })).toEqual({});
      expect(
        yield* operator[WS_METHODS.coordinatorSetFlagStatus]({
          at: "t",
          summary: "s",
          status: "fixed",
        }),
      ).toEqual({});
      expect(yield* operator[WS_METHODS.coordinatorMarkDeadLetterRead]({ id: "dead_41" })).toEqual(
        {},
      );
      expect(yield* Ref.get(seen)).toEqual([
        "create@person",
        "update@person",
        "startFresh@person",
        "remove@person",
        `oversee ${worker} default@person`,
        `release ${worker}@person`,
        `askWhy ${callId}@person`,
        "setRuleEffect thread-failed panel@person",
        `snoozeRule thread-failed ${at}@person`,
        "upsertGrantEntry Merge@person",
        `retireGrantEntry ${grantId}@person`,
        "upsertStandingOrder Ask before releasing.@person",
        `retireStandingOrder ${orderId}@person`,
        `removeWatch ${watchId}@person`,
        'setSettings {"dailyBudgetUsd":5}@person',
        'setFlagStatus {"at":"t","summary":"s","status":"fixed"}@person',
        "markDeadLetterRead dead_41@person",
      ]);
    }),
);

it.effect("setting a hold passes the time and reason, and clearing one passes clear", () =>
  Effect.gen(function* () {
    const { seen, clientWith } = yield* makeRig;
    const operator = yield* clientWith([AuthOrchestrationOperateScope]);
    yield* operator[WS_METHODS.coordinatorSetHold]({
      threadId: worker,
      hold: { until: at, reason: "waiting on review" },
    });
    yield* operator[WS_METHODS.coordinatorSetHold]({ threadId: worker, hold: null });
    expect(yield* Ref.get(seen)).toEqual([
      `setHold {"threadId":"${worker}","until":"${at}","reason":"waiting on review"}@person`,
      `setHold {"threadId":"${worker}","clear":true}@person`,
    ]);
  }),
);

it.effect("routes all four profile RPCs as the person and returns the complete result", () =>
  Effect.gen(function* () {
    const { seen, clientWith } = yield* makeRig;
    const client = yield* clientWith([AuthOrchestrationOperateScope]);
    expect(yield* client["coordinator.create"](createInput)).toEqual({ profile, threadId: worker });
    expect(yield* client["coordinator.update"](updateInput)).toEqual({
      ...profile,
      ...updateInput,
    });
    expect(yield* client["coordinator.startFresh"]({})).toEqual({ threadId: worker });
    expect(yield* client["coordinator.remove"]({})).toEqual({ released: 3, supersededCalls: 2 });
    expect(yield* Ref.get(seen)).toEqual([
      "create@person",
      "update@person",
      "startFresh@person",
      "remove@person",
    ]);
  }),
);

it.effect.each([1, 40])("accepts a %s-character name and a positive fractional budget", (length) =>
  Effect.sync(() => {
    const name = "a".repeat(length);
    const input = { ...createInput, name };
    expect(decodeCreate(input)).toEqual(Option.some(input));
    expect(decodeUpdate(input)).toEqual(
      Option.some({ name, scope: createInput.scope, dailyBudgetUsd: 0.01 }),
    );
  }),
);

it.effect.each([
  { label: "empty name", patch: { name: "" } },
  { label: "41-character name", patch: { name: "a".repeat(41) } },
  { label: "zero budget", patch: { dailyBudgetUsd: 0 } },
  { label: "negative budget", patch: { dailyBudgetUsd: -1 } },
  { label: "non-finite budget", patch: { dailyBudgetUsd: Infinity } },
  { label: "malformed pattern", patch: { scope: { patterns: ["wrong"], unmatched: true } } },
  { label: "missing unmatched flag", patch: { scope: { patterns: [] } } },
] as const)("refuses a profile with $label on create and update", ({ patch }) =>
  Effect.sync(() => {
    expect(decodeCreate({ ...createInput, ...patch })).toEqual(Option.none());
    expect(decodeUpdate(patch)).toEqual(Option.none());
  }),
);
it.effect.each(Object.keys(createInput))("requires %s on create", (key) =>
  Effect.sync(() => {
    expect(decodeCreate({ ...createInput, [key]: undefined })).toEqual(Option.none());
  }),
);
it.effect.each([{ providerInstanceId: "" }, { providerInstanceId: "bad id" }, { model: " " }])(
  "refuses an invalid model selection %s",
  (patch) =>
    Effect.sync(() => {
      expect(decodeCreate({ ...createInput, ...patch })).toEqual(Option.none());
    }),
);
