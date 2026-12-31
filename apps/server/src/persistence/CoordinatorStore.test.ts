import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCall,
  CoordinatorWatch,
  Creation,
  DispatchRunView,
  GrantEntry,
  StandingOrder,
  WakeDigest,
} from "@t3tools/contracts/coordinator";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import {
  CoordinatorStore,
  layer,
  type CoordinatorRecordBody,
  type CoordinatorRecordKind,
  type CoordinatorStoreError,
} from "./CoordinatorStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const database = layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const test = (
  name: string,
  body: () => Effect.Effect<
    void,
    CoordinatorStoreError,
    CoordinatorStore | SqlClient.SqlClient | Scope.Scope
  >,
) => it.effect(name, () => body().pipe(Effect.provide(database)));

const T0 = "2026-12-13T09:00:00.000Z";
const T1 = "2026-12-13T10:00:00.000Z";
const T2 = "2026-12-13T11:00:00.000Z";
const T3 = "2026-12-13T12:00:00.000Z";
const thread = (name: string) => ThreadId.make(name);

const remoteThread = {
  environmentId: EnvironmentId.make("remote-env"),
  environmentLabel: "Devbox Work",
  threadId: thread("thread-1"),
  title: "Remote checkout thread",
  stage: "testing",
  waitingOn: "Tests",
  question: null,
  pullRequests: [],
  spendUsd: 1.25,
  reportedAt: T0,
} as const;

const evidence = { kind: "repo", ref: "docs/internals/01_architecture.md", label: "Doc" } as const;

const call = Schema.decodeSync(CoordinatorCall)({
  id: "call_1",
  createdAt: T0,
  threadId: "thread-1",
  class: "direction",
  status: "to-review",
  question: "Which migration number should the coordinator tables take?",
  options: [
    { key: "next", label: "Next free number" },
    { key: "gap", label: "Leave a gap" },
  ],
  recommended: "next",
  chosen: "next",
  why: [
    { text: "Numbers are contiguous today.", source: evidence },
    { text: "A gap needs a rename later.", source: evidence },
  ],
  rejected: [{ option: "gap", text: "Gaps make replay order unclear." }],
  reverse: { reversible: true, how: "Rename the file.", cost: "One commit", undoEstimate: "5 min" },
  evidence: [{ label: "Migration list", tone: "info", source: evidence }],
  evidenceNote: "none",
  grantEntryId: "grant_1",
  outsideGrant: false,
  comparison: [{ label: "Codex share", value: 0.5, unit: "fraction" }],
  actedAt: T0,
  reviewedAt: null,
  previousStatus: null,
  askWhy: [{ at: T1, question: "Why not a gap?", answer: "Replay order.", answeredAt: T1 }],
  dispatchDecision: { dir: "/tmp/run", id: "d-1" },
  helperThreadId: "thread-helper",
});

const encodeCall = Schema.encodeSync(CoordinatorCall);

const standingOrder = Schema.decodeSync(StandingOrder)({
  id: "order_1",
  text: "Measure before scaling.",
  scope: { kind: "threads", threadIds: ["thread-1", "thread-2"] },
  createdAt: T0,
  createdBy: "person",
  retiredAt: null,
});

const grantEntry = Schema.decodeSync(GrantEntry)({
  id: "grant_1",
  section: "without-asking",
  action: "raise-spend-ceiling",
  label: "Raise a spend ceiling",
  words: "raise a run's spend ceiling by up to a quarter",
  saidOn: "2026-12-12",
  limits: { maxRaiseFraction: 0.25, repositories: ["github.com/mayberuk/rucode"] },
  enabled: true,
  updatedAt: T0,
  retiredAt: null,
  usedToday: 2,
});

const watch = Schema.decodeSync(CoordinatorWatch)({
  id: "watch_1",
  label: "Gate result",
  condition: "gate-settled for coord-core",
  dueAt: T2,
  threadId: "thread-1",
  createdAt: T0,
  removedAt: null,
  firedAt: T1,
});

const creation = Schema.decodeSync(Creation)({
  id: "made_1",
  kind: "worktree",
  path: "/tmp/worktrees/coord-core",
  threadId: null,
  createdAt: T0,
  deletedAt: T3,
});

const wake = Schema.decodeSync(WakeDigest)({
  id: "wake_1",
  createdAt: T1,
  since: T0,
  reason: "cache-window",
  items: [
    {
      ruleId: "thread-failed",
      threadTitle: "Coordinator core",
      threadId: "thread-1",
      fact: { kind: "thread", text: "Thread failed" },
      source: "rucode-events",
      observedAt: T0,
      count: 2,
    },
  ],
  text: "RuCode coordinator wake: 1 items since 09:00Z (cache-window)",
  messageId: "msg-1",
});

const runView = Schema.decodeSync(DispatchRunView)({
  run: "r-7",
  part: "coord-core",
  initiative: "coord",
  wave: 1,
  dir: "/tmp/run",
  role: "wave-run",
  state: "open",
  phases: { total: 3, passed: 1, failed: 0 },
  lastRowAt: T1,
  everySeconds: 60,
  outcome: null,
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
});

const roundTripsRecord = <Kind extends CoordinatorRecordKind>(
  kind: Kind,
  body: CoordinatorRecordBody<Kind>,
) =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const record = {
      kind,
      id: `${kind}-id`,
      status: "some-status",
      threadId: thread("thread-1"),
      createdAt: T0,
      updatedAt: T1,
      body,
    };
    yield* store.putRecord(record);
    assert.deepEqual(yield* store.getRecord(kind, `${kind}-id`), Option.some(record), kind);
    assert.deepEqual(yield* store.listRecords({ kind, limit: 10 }), [record], `${kind} listed`);
  });

test("round-trips the four promise record kinds, including the person's entire message", () =>
  Effect.gen(function* () {
    const piece = {
      environmentId: remoteThread.environmentId,
      initiative: "billing",
      part: "layout",
    };
    yield* roundTripsRecord("promise", {
      id: "95daeab0-eb0e-4ba8-8d98-6cb1213c97d3",
      name: "Billing",
      messages: [
        {
          threadId: thread("chief"),
          messageId: MessageId.make("request"),
          text: "ABC".repeat(20_000),
          at: T0,
        },
      ],
      asks: [{ n: 1, text: "Keep the layout", remove: false }],
      links: [{ environmentId: piece.environmentId, kind: "piece", id: "billing/layout", ask: 1 }],
      decisions: [{ id: "decision-1", what: "park", piece, links: [], messages: [], at: T1 }],
      createdAt: T0,
    });
    yield* roundTripsRecord("piece-wait", {
      initiative: piece.initiative,
      part: piece.part,
      firstSetAt: T0,
      waits: [
        {
          reason: "other-person",
          person: "Pat",
          until: T3,
          nextCheckAt: T2,
          setAt: T1,
          setBy: thread("coordinator"),
        },
      ],
    });
    yield* roundTripsRecord("work-reading", {
      reading: {
        environmentId: piece.environmentId,
        label: "Desk",
        readAt: T1,
        version: "1.0.0",
        failed: [{ source: "feed", why: "Could not read" }],
        initiatives: [],
        closedEarlier: [],
        waits: [],
        chats: [],
        calls: [],
        ready: [],
        readyLostBefore: null,
        leftOut: { chats: 0, calls: 0, ready: 0 },
      },
      receivedAt: T2,
      linkedSince: T0,
      failedSince: { feed: { at: T1, why: "Could not read" } },
      requests: {
        "https://example.com/pull/1": {
          state: "open",
          checks: "pending",
          head: "abc",
          changedAt: T1,
        },
      },
    });
    yield* roundTripsRecord("list-event", {
      type: "warning",
      at: T2,
      items: [
        {
          key: "billing/layout",
          piece,
          nth: 1,
          quietSince: T0,
          dueAt: T2,
          line: "Layout is quiet.",
        },
      ],
      to: thread("chief"),
    });
  }));

test("round-trips the list mode, live view and linked Chiefs settings", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const list = { mode: "on", since: T1, readingSince: T0 } as const;
    const post = {
      id: "post-1",
      at: T1,
      text: "Layout is quiet.",
      changed: true,
      lines: [{ key: "billing/layout", text: "Layout is quiet.", facts: "quiet" }],
      gaps: [{ key: "feed", text: "Cannot read the feed.", facts: "failed" }],
      warningId: "warning-1",
    };
    const view = {
      threadId: thread("live-view"),
      projectId: ProjectId.make("scratch"),
      worktreePath: "/scratch/live-view",
      createdAt: T0,
      made: true,
      last: post,
      pending: null,
      sleepAt: T2,
    };
    const chiefs = {
      chiefs: [{ environmentId: remoteThread.environmentId, label: "Desk", createdAt: T0 }],
    };
    yield* store.putSetting("promiseList", list, T1);
    yield* store.putSetting("promiseView", view, T1);
    yield* store.putSetting("promiseChiefs", chiefs, T1);
    assert.deepEqual(yield* store.getSetting("promiseList"), Option.some(list));
    assert.deepEqual(yield* store.getSetting("promiseView"), Option.some(view));
    assert.deepEqual(yield* store.getSetting("promiseChiefs"), Option.some(chiefs));
  }));

const rawRecord = (kind: string, id: string, bodyJson: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO coordinator_records (kind, id, created_at, updated_at, body_json)
      VALUES (${kind}, ${id}, ${T0}, ${T0}, ${bodyJson})
    `.pipe(Effect.orDie);
  });

const record = <Kind extends CoordinatorRecordKind>(
  kind: Kind,
  id: string,
  body: CoordinatorRecordBody<Kind>,
  fields: {
    status?: string | null;
    threadId?: ThreadId | null;
    createdAt?: string;
  } = {},
) => ({
  kind,
  id,
  status: fields.status ?? null,
  threadId: fields.threadId ?? null,
  createdAt: fields.createdAt ?? T0,
  updatedAt: fields.createdAt ?? T0,
  body,
});

test("sets, replaces and clears the coordinator profile while distinguishing null from missing", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const profile = {
      name: "Work",
      scope: { patterns: ["gitlab.sezzle.com/*", "MOBILE-*"], unmatched: false },
      providerInstanceId: "work-claude",
      model: "opus",
      dailyBudgetUsd: 12.5,
      createdAt: T0,
    };
    assert.deepStrictEqual(yield* store.getSetting("coordinatorProfile"), Option.none());
    yield* store.putSetting("coordinatorProfile", profile, T0);
    assert.deepStrictEqual(yield* store.getSetting("coordinatorProfile"), Option.some(profile));
    const updated = { ...profile, name: "Work desk" };
    yield* store.putSetting("coordinatorProfile", updated, T1);
    assert.deepStrictEqual(yield* store.getSetting("coordinatorProfile"), Option.some(updated));
    yield* store.putSetting("coordinatorProfile", null, T2);
    assert.deepStrictEqual(yield* store.getSetting("coordinatorProfile"), Option.some(null));
  }));

test("round-trips a remote oversight record through get and list", () =>
  roundTripsRecord("remote-oversight", {
    environmentId: EnvironmentId.make("desk-env"),
    coordinatorName: "Work",
    matchedBy: "scope",
    createdAt: T0,
    releasedAt: null,
  }));

test("keeps the pending Chief batch intact until it is cleared", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const pending = {
      id: "batch",
      key: "held:batch",
      threadId: thread("chief"),
      messageIds: [MessageId.make("first"), MessageId.make("second")],
      text: "First\nSecond",
    };
    yield* store.putSetting("chiefHold", { pending }, T0);
    assert.deepStrictEqual(yield* store.getSetting("chiefHold"), Option.some({ pending }));
    yield* store.putSetting("chiefHold", { pending: null }, T1);
    assert.deepStrictEqual(yield* store.getSetting("chiefHold"), Option.some({ pending: null }));
  }));

test("round-trips a remote thread record through get and list", () =>
  roundTripsRecord("remote-thread", remoteThread));

test("round-trips a record of every kind equal to the one written", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("desk-env");
    const threadId = thread("driver");
    const runId = RunId.make("run-1");
    const messageId = MessageId.make("message-1");
    yield* roundTripsRecord("chief-wake", {
      runId,
      messageId,
      cause: "agent",
      class: "question",
      at: T0,
    });
    yield* roundTripsRecord("chief-held", {
      messageId,
      seq: 1,
      text: "  Keep the full text.\n",
      environmentId,
      threadId,
      title: "Build",
      environmentLabel: "Desk",
      at: T0,
      awaited: "person",
      batchId: "batch",
      dueAt: T1,
      report: {
        kind: "question",
        headline: "Merge?",
        withoutAnswer: "Nothing, I'll wait",
        details: [
          { id: "1-1", title: "Checks", size: 4, text: "pass" },
          { id: "1-2", title: "Log", size: 9000 },
        ],
      },
    });
    yield* roundTripsRecord("chief-awaited", {
      by: "person",
      at: T0,
      until: T1,
      noticeLeft: true,
    });
    yield* roundTripsRecord("chief-detail", { messageId, title: "Log", text: "line" });
    yield* roundTripsRecord("chief-ride", {
      runId,
      attemptId: RunAttemptId.make("attempt-1"),
      at: T0,
      chats: 1,
      chat: { environmentId, threadId, title: "Build" },
      messageIds: [messageId],
      stoppedIds: [messageId],
    });
    yield* roundTripsRecord("chief-notice", {
      runId,
      text: "Build finished.",
      day: "2026-12-13",
      handedRunId: null,
    });
    yield* roundTripsRecord("chief-delivery", { text: "Wait", by: "time" });
    yield* roundTripsRecord("chief-card", {
      id: "card",
      kind: "message",
      workspaceId: null,
      from: "Build",
      short: "Ready",
      text: "Ready to try",
      why: "",
      options: [],
      otherwise: null,
      askAgainAt: null,
      irreversible: false,
      refs: [],
      askedAt: T0,
      status: "open",
      laterUntil: null,
      answer: null,
      always: null,
      draft: null,
    });
    yield* roundTripsRecord("chief-done", {
      id: "done",
      at: T0,
      title: "Renamed",
      why: "Clarity",
      from: "Old",
      to: "New",
      environmentId,
      undo: "available",
    });
    yield* roundTripsRecord("chief-coming-up", {
      id: "reminder",
      at: T1,
      title: "Review",
      kind: "reminder",
      cardId: null,
      workspaceId: null,
    });
    yield* roundTripsRecord("chief-finished", {
      id: "finished",
      at: T1,
      title: "Built",
      environmentId,
      threadId,
    });
    yield* roundTripsRecord("chief-handed-on", {
      messageId: MessageId.make("message"),
      at: T0,
      threads: [{ environmentId, threadId }],
    });
    yield* roundTripsRecord("chief-memory", {
      id: "memory",
      text: "Prefer monthly",
      at: T0,
      workspaceId: "work",
      always: true,
    });
    yield* roundTripsRecord("chief-push", {
      endpoint: "https://example.com/push",
      p256dh: "public",
      auth: "test",
    });
    yield* roundTripsRecord("plan-check", {
      threadId,
      planKey: "plan",
      title: "Build",
      stale: false,
      estimate: null,
      check: { id: "check", state: "running", startedAt: T1, endedAt: null },
      start: { state: "held", choices: [{ text: "Interval", label: "Monthly" }] },
    });
    yield* roundTripsRecord("call", call);
    yield* roundTripsRecord("standing-order", standingOrder);
    yield* roundTripsRecord("grant-entry", grantEntry);
    yield* roundTripsRecord("grant-use", {
      entryId: grantEntry.id,
      action: "merge",
      at: T1,
      threadId: thread("thread-1"),
    });
    yield* roundTripsRecord("watch", watch);
    yield* roundTripsRecord("creation", creation);
    yield* roundTripsRecord("wake", wake);
    yield* roundTripsRecord("rule-fire", {
      ruleId: "deadline-passed",
      at: T1,
      threadId: null,
      summary: "deadline passed for coord-core",
      source: "status-tool",
    });
    yield* roundTripsRecord("rule-state", {
      id: "routing-drift",
      effect: "panel",
      defaultEffect: "batch",
      snoozedUntil: T2,
      lastFiredAt: T1,
    });
    yield* roundTripsRecord("flag-overlay", {
      at: "2026-12-12T10:00:00Z",
      summary: "Tool output cut off",
      status: "fixed",
    });
  }));

test("reads a rule fire stored before fires carried a source", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const old: CoordinatorRecordBody<"rule-fire"> = {
      ruleId: "deadline-passed",
      at: T1,
      threadId: null,
      summary: "old fire",
    };
    yield* rawRecord("rule-fire", "fire-old", JSON.stringify(old));

    assert.deepEqual(
      Option.map(yield* store.getRecord("rule-fire", "fire-old"), (stored) => stored.body),
      Option.some(old),
    );
  }));

test("keeps records of different kinds with the same id apart and replaces one of the same kind", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    yield* store.putRecord(record("watch", "same", watch, { status: "open" }));
    yield* store.putRecord(record("creation", "same", creation));
    yield* store.putRecord(
      record("watch", "same", { ...watch, label: "Renamed" }, { status: "fired" }),
    );

    const stored = yield* store.getRecord("watch", "same");
    assert.deepEqual(
      stored,
      Option.some(record("watch", "same", { ...watch, label: "Renamed" }, { status: "fired" })),
    );
    assert.deepEqual(
      yield* store.getRecord("creation", "same"),
      Option.some(record("creation", "same", creation)),
    );
    assert.deepEqual(yield* store.getRecord("watch", "missing"), Option.none());
    assert.strictEqual((yield* store.listRecords({ kind: "watch", limit: 10 })).length, 1);
  }));

test("lists records of one kind newest first, filtered by status, thread and created-at window", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const t1 = thread("thread-1");
    const t2 = thread("thread-2");
    const at = (id: string, createdAt: string, status: string, threadId: ThreadId | null) =>
      record(
        "watch",
        id,
        { ...watch, id: CoordinatorWatch.fields.id.make(`watch_${id}`) },
        {
          status,
          threadId,
          createdAt,
        },
      );
    const a = at("a", T0, "open", t1);
    const b = at("b", T1, "fired", t1);
    const c = at("c", T2, "open", t2);
    const d = at("d", T3, "open", t1);
    for (const row of [b, d, a, c]) yield* store.putRecord(row);
    yield* store.putRecord(
      record("creation", "other-kind", creation, { createdAt: T1, status: "open" }),
    );

    const ids = (rows: ReadonlyArray<{ id: string }>) => rows.map((row) => row.id);
    const list = (extra: object) =>
      store.listRecords({ kind: "watch", limit: 10, ...extra }).pipe(Effect.map(ids));

    assert.deepEqual(yield* list({}), ["d", "c", "b", "a"]);
    assert.deepEqual(yield* list({ status: "open" }), ["d", "c", "a"]);
    assert.deepEqual(yield* list({ threadId: t1 }), ["d", "b", "a"]);
    assert.deepEqual(yield* list({ threadId: t1, status: "open" }), ["d", "a"]);
    assert.deepEqual(yield* list({ createdFrom: T1 }), ["d", "c", "b"]);
    assert.deepEqual(yield* list({ createdBefore: T2 }), ["b", "a"]);
    assert.deepEqual(yield* list({ createdFrom: T1, createdBefore: T3 }), ["c", "b"]);
    assert.deepEqual(yield* list({ createdFrom: T3, createdBefore: T3 }), []);
    assert.deepEqual(yield* list({ limit: 2 }), ["d", "c"]);
    assert.deepEqual(yield* list({ limit: 0 }), []);
    assert.deepEqual(yield* list({ status: "missing" }), []);
  }));

test("orders records created at the same instant by id, newest first", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    for (const id of ["b", "c", "a"]) yield* store.putRecord(record("watch", id, watch));
    const rows = yield* store.listRecords({ kind: "watch", limit: 10 });
    assert.deepEqual(
      rows.map((row) => row.id),
      ["c", "b", "a"],
    );
  }));

test("returns the cursors and bookmark saved before, from a fresh store on the same database", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    assert.deepEqual(yield* store.getCursor("domain-events"), Option.none());
    assert.deepEqual(yield* store.getCursor("run-feed"), Option.none());

    yield* store.putCursor("domain-events", 41, T0);
    yield* store.putCursor("domain-events", 4200, T1);
    yield* store.putCursor("run-feed", { ino: 99, offset: 1234, seq: 7 }, T1);

    const reopened = Context.get(yield* Layer.build(Layer.fresh(layer)), CoordinatorStore);
    assert.notStrictEqual(reopened, store);
    assert.deepEqual(yield* reopened.getCursor("domain-events"), Option.some(4200));
    assert.deepEqual(
      yield* reopened.getCursor("run-feed"),
      Option.some({ ino: 99, offset: 1234, seq: 7 }),
    );
  }));

test("keeps a cursor and a setting of the same name apart and distinguishes a saved null from none", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    assert.deepEqual(yield* store.getSetting("coordinatorThreadId"), Option.none());
    yield* store.putSetting("coordinatorThreadId", null, T0);
    assert.deepEqual(yield* store.getSetting("coordinatorThreadId"), Option.some(null));
    yield* store.putSetting("coordinatorThreadId", thread("thread-9"), T1);
    assert.deepEqual(
      yield* store.getSetting("coordinatorThreadId"),
      Option.some(thread("thread-9")),
    );

    yield* store.putSetting("dailyBudgetUsd", 50, T0);
    yield* store.putSetting("routingTarget", { codexShare: 0.5, tolerance: 0.15 }, T0);
    yield* store.putSetting("flagsFilePath", "/repo/docs/operations/friction-flags.jsonl", T0);
    assert.deepEqual(yield* store.getSetting("dailyBudgetUsd"), Option.some(50));
    assert.deepEqual(
      yield* store.getSetting("routingTarget"),
      Option.some({ codexShare: 0.5, tolerance: 0.15 }),
    );
    assert.deepEqual(
      yield* store.getSetting("flagsFilePath"),
      Option.some("/repo/docs/operations/friction-flags.jsonl"),
    );
    assert.deepEqual(yield* store.getCursor("domain-events"), Option.none());
  }));

test("replaces a fact by thread and key and leaves other keys and threads alone", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const t1 = thread("thread-1");
    const t2 = thread("thread-2");
    const fact = (threadId: ThreadId, factKey: string, value: unknown, observedAt = T0) => ({
      threadId,
      factKey,
      value,
      source: "rucode-events" as const,
      observedAt,
      budgetSeconds: null,
    });
    yield* store.putFact(fact(t1, "stage", { stage: "building" }));
    yield* store.putFact(fact(t1, "spend", { usd: 1 }));
    yield* store.putFact(fact(t2, "stage", { stage: "testing" }));
    yield* store.putFact({
      ...fact(t1, "stage", { stage: "fixing" }, T1),
      source: "dispatch-feed",
      budgetSeconds: 180,
    });

    assert.deepEqual(yield* store.getFacts(t1), [
      { ...fact(t1, "spend", { usd: 1 }) },
      {
        ...fact(t1, "stage", { stage: "fixing" }, T1),
        source: "dispatch-feed",
        budgetSeconds: 180,
      },
    ]);
    assert.deepEqual(yield* store.getFacts(t2), [fact(t2, "stage", { stage: "testing" })]);
    assert.strictEqual((yield* store.listFacts()).length, 3);
    assert.deepEqual(yield* store.getFacts(thread("thread-3")), []);
  }));

test("stores a fact whose value is null", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const fact = {
      threadId: thread("thread-1"),
      factKey: "waitingOn",
      value: null,
      source: "coordinator" as const,
      observedAt: T0,
      budgetSeconds: 45,
    };
    yield* store.putFact(fact);
    assert.deepEqual(yield* store.getFacts(fact.threadId), [fact]);
  }));

test("fails with a decode error naming the kind when a stored body does not decode", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const decodeFailure = <A>(effect: Effect.Effect<A, CoordinatorStoreError>) =>
      Effect.result(effect).pipe(
        Effect.map((result) => {
          assert.strictEqual(result._tag, "Failure");
          const error = result._tag === "Failure" ? result.failure : undefined;
          assert.strictEqual(error?._tag, "PersistenceDecodeError");
          return error?._tag === "PersistenceDecodeError" ? error.operation : "";
        }),
      );

    yield* rawRecord("call", "not-json", "{broken");
    yield* rawRecord("watch", "wrong-shape", JSON.stringify({ id: "watch_1" }));
    yield* rawRecord("creation", "call-body", JSON.stringify(encodeCall(call)));

    assert.strictEqual(
      yield* decodeFailure(store.getRecord("call", "not-json")),
      "decodeCoordinatorRecord:call",
    );
    assert.strictEqual(
      yield* decodeFailure(store.getRecord("watch", "wrong-shape")),
      "decodeCoordinatorRecord:watch",
    );
    assert.strictEqual(
      yield* decodeFailure(store.getRecord("creation", "call-body")),
      "decodeCoordinatorRecord:creation",
    );
    assert.strictEqual(
      yield* decodeFailure(store.listRecords({ kind: "watch", limit: 10 })),
      "decodeCoordinatorRecord:watch",
    );
    assert.deepEqual(yield* store.listRecords({ kind: "wake", limit: 10 }), []);
  }));

it.effect.each([
  ["unknown stage", JSON.stringify({ ...remoteThread, stage: "deploying" })],
  ["missing fields", JSON.stringify({ stage: "testing" })],
  ["invalid JSON", "{broken"],
] as const)("names the remote-thread kind when a stored body has %s", ([, body]) =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    yield* rawRecord("remote-thread", "remote-env:thread-1", body);
    const reads: ReadonlyArray<Effect.Effect<unknown, CoordinatorStoreError>> = [
      store.getRecord("remote-thread", "remote-env:thread-1"),
      store.listRecords({ kind: "remote-thread", limit: 10 }),
    ];
    for (const read of reads) {
      const result = yield* Effect.result(read);
      const error = result._tag === "Failure" ? result.failure : undefined;
      assert.strictEqual(error?._tag, "PersistenceDecodeError");
      assert.strictEqual(
        error?._tag === "PersistenceDecodeError" ? error.operation : undefined,
        "decodeCoordinatorRecord:remote-thread",
      );
    }
  }).pipe(Effect.provide(database)),
);

test("refuses to write a body that does not encode and stores nothing", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const result = yield* Effect.result(
      store.putRecord(record("watch", "w", { ...watch, label: "x".repeat(81) })),
    );
    const error = result._tag === "Failure" ? result.failure : undefined;
    assert.strictEqual(error?._tag, "PersistenceDecodeError");
    assert.strictEqual(
      error?._tag === "PersistenceDecodeError" ? error.operation : "",
      "encodeCoordinatorRecord:watch",
    );
    assert.deepEqual(yield* store.getRecord("watch", "w"), Option.none());
  }));

test("keeps a link per thread, rewrites it when released and lists oldest first", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const link = (threadId: string, createdAt: string) => ({
      threadId: thread(threadId),
      overseerThreadId: thread("overseer"),
      reason: "dispatch-driver" as const,
      createdAt,
      createdBy: "auto" as const,
      releasedAt: null,
      workdir: `/work/${threadId}`,
    });
    yield* store.putLink(link("thread-2", T1));
    yield* store.putLink(link("thread-1", T0));
    yield* store.putLink({ ...link("thread-2", T1), releasedAt: T2, workdir: null });
    const pairLink = { ...link("thread-3", T2), reason: "dispatch-pair" as const };
    yield* store.putLink(pairLink);

    assert.deepEqual(yield* store.listLinks(), [
      link("thread-1", T0),
      { ...link("thread-2", T1), releasedAt: T2, workdir: null },
      pairLink,
    ]);
  }));

test("appends stage segments with distinct ids, closes each once, and lists by thread and time", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const t1 = thread("thread-1");
    const t2 = thread("thread-2");
    const segment = (threadId: ThreadId, startedAt: string) => ({
      threadId,
      kind: "stage" as const,
      stage: "building" as const,
      step: "wave 1",
      source: "dispatch-feed" as const,
      startedAt,
    });
    const first = yield* store.appendStageSegment(segment(t1, T0));
    const second = yield* store.appendStageSegment({
      ...segment(t1, T2),
      stage: null,
      kind: "no-signal",
      step: null,
    });
    const other = yield* store.appendStageSegment(segment(t2, T1));
    assert.strictEqual(new Set([first, second, other]).size, 3);

    yield* store.closeStageSegment(first, T1);
    yield* store.closeStageSegment(first, T3);

    assert.deepEqual(yield* store.listStageSegments({ threadId: t1, since: T0 }), [
      { ...segment(t1, T0), id: first, endedAt: T1 },
      { ...segment(t1, T2), id: second, endedAt: null, stage: null, kind: "no-signal", step: null },
    ]);
    assert.deepEqual(
      (yield* store.listStageSegments({ since: T0 })).map((row) => row.id),
      [first, other, second],
    );
    assert.deepEqual(
      (yield* store.listStageSegments({ threadId: t1, since: T2 })).map((row) => row.id),
      [second],
    );
    assert.deepEqual(
      (yield* store.listStageSegments({ threadId: t1, since: T1 })).map((row) => row.id),
      [first, second],
    );
  }));

test("lists only the open stage segments, across threads, oldest first", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const t1 = thread("thread-1");
    const t2 = thread("thread-2");
    const segment = (threadId: ThreadId, startedAt: string) => ({
      threadId,
      kind: "stage" as const,
      stage: "building" as const,
      step: null,
      source: "dispatch-feed" as const,
      startedAt,
    });
    const closed = yield* store.appendStageSegment(segment(t1, T0));
    const later = yield* store.appendStageSegment(segment(t2, T2));
    const earlier = yield* store.appendStageSegment(segment(t1, T1));
    yield* store.closeStageSegment(closed, T1);

    assert.deepEqual(
      (yield* store.listOpenStageSegments()).map((row) => row.id),
      [earlier, later],
    );
    yield* store.closeStageSegment(earlier, T2);
    assert.deepEqual(
      (yield* store.listOpenStageSegments()).map((row) => row.id),
      [later],
    );
  }));

test("replaces a dispatch run by run, wave and pid and filters by state and part", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const stored = (pid: number, view: DispatchRunView) => ({ pid, openedAt: T0, view });
    yield* store.putDispatchRun(stored(10, runView));
    yield* store.putDispatchRun(stored(11, runView));
    yield* store.putDispatchRun(stored(10, { ...runView, wave: 2, lastRowAt: T3 }));
    const settled = { ...runView, state: "settled" as const, lastRowAt: T2, outcome: "passed" };
    yield* store.putDispatchRun(stored(10, settled));
    yield* store.putDispatchRun(
      stored(12, { ...runView, run: "r-8", part: "other", lastRowAt: T0 }),
    );

    const key = (rows: ReadonlyArray<{ pid: number; view: DispatchRunView }>) =>
      rows.map((row) => `${row.view.run}/${row.view.wave}/${row.pid}/${row.view.state}`);
    assert.deepEqual(key(yield* store.listDispatchRuns()), [
      "r-7/2/10/open",
      "r-7/1/10/settled",
      "r-7/1/11/open",
      "r-8/1/12/open",
    ]);
    assert.deepEqual(key(yield* store.listDispatchRuns({ state: "open" })), [
      "r-7/2/10/open",
      "r-7/1/11/open",
      "r-8/1/12/open",
    ]);
    assert.deepEqual(key(yield* store.listDispatchRuns({ part: "other" })), ["r-8/1/12/open"]);
    assert.deepEqual(
      (yield* store.listDispatchRuns({ state: "settled", part: "coord-core" })).map(
        (row) => row.view,
      ),
      [settled],
    );
  }));

test("lists phase durations newest first, for one part or all, up to the limit", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const duration = (part: string, phase: string, seconds: number, settledAt: string) => ({
      part,
      phase,
      seconds,
      settledAt,
    });
    const a = duration("p1", "1", 30, T0);
    const b = duration("p2", "1", 40, T1);
    const c = duration("p1", "2", 50, T2);
    for (const row of [b, a, c]) yield* store.appendPhaseDuration(row);

    assert.deepEqual(yield* store.listPhaseDurations({ limit: 10 }), [c, b, a]);
    assert.deepEqual(yield* store.listPhaseDurations({ part: "p1", limit: 10 }), [c, a]);
    assert.deepEqual(yield* store.listPhaseDurations({ limit: 2 }), [c, b]);
    assert.deepEqual(yield* store.listPhaseDurations({ part: "none", limit: 10 }), []);
  }));

test("rolls back every write in a failed transaction and keeps them when it succeeds", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore;
    const failed = yield* store
      .inTransaction(
        Effect.gen(function* () {
          yield* store.putSetting("dailyBudgetUsd", 10, T0);
          yield* store.putRecord(record("watch", "w", watch));
          return yield* Effect.fail("boom" as const);
        }),
      )
      .pipe(Effect.flip);
    assert.strictEqual(failed, "boom");
    assert.deepEqual(yield* store.getSetting("dailyBudgetUsd"), Option.none());
    assert.deepEqual(yield* store.getRecord("watch", "w"), Option.none());

    const result = yield* store.inTransaction(
      Effect.gen(function* () {
        yield* store.putSetting("dailyBudgetUsd", 10, T0);
        yield* store.putRecord(record("watch", "w", watch));
        return "ok";
      }),
    );
    assert.strictEqual(result, "ok");
    assert.deepEqual(yield* store.getSetting("dailyBudgetUsd"), Option.some(10));
    assert.isTrue(Option.isSome(yield* store.getRecord("watch", "w")));
  }));
