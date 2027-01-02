import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type AgentReport,
  ChiefError,
  type ChiefHeldMessage,
  type ChiefSnapshot,
} from "@t3tools/contracts/chief";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  byteLength,
  COORDINATOR_CONTEXT_MAX_BYTES,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeMessage, makeRun, runEvent } from "../../testkit/PersistenceFixtures.ts";
import { AgentMessageGate, type Send } from "../coordinator/AgentMessageGate.ts";
import { decodeAnswer } from "../coordinator/CoordinatorGrant.testkit.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Peer from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ChiefHold from "./ChiefHold.ts";
import { rideText } from "./chiefMail.ts";
import { unavailable } from "./ChiefService.ts";
import { ChiefService } from "./services.ts";

const desk = EnvironmentId.make("desk");
const work = EnvironmentId.make("work");
const chief = ThreadId.make("chief");
const other = ThreadId.make("new-chief");
const a = ThreadId.make("a");
const b = ThreadId.make("b");
const now = DateTime.makeUnsafe(0);
const runId = RunId.make("active");
const database = Store.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "chief-hold",
      settings: { chiefThreadId: chief },
    }),
  ),
);
const snapshot = (id: ThreadId, on: boolean, quiet: boolean): ChiefSnapshot => ({
  chiefThreadId: id,
  profile: {
    on,
    quiet,
    createdAt: DateTime.formatIso(now),
    maySettings: false,
    notify: "questions-and-ready",
  },
  cards: [],
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
});

const reported = (fields: AgentReport, text = "Main text."): Partial<Send> => ({
  text: `${fields.headline} ${text}`,
  report: { fields, text },
});

const fixture = Effect.gen(function* () {
  const store = yield* Store.CoordinatorStore;
  const threads = yield* Threads.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const lookups = yield* Queue.unbounded<unknown>();
  const state = yield* SubscriptionRef.make(snapshot(chief, true, true));
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const attempts = yield* Queue.unbounded<string>();
  const deliveries: Array<{ threadId: ThreadId; text: string; key: string }> = [];
  const receipts = new Set<string>();
  const queued: OrchestrationV2Run[] = [];
  const stopped = new Set<ThreadId>();
  const control = {
    busy: false,
    coordinator: false,
    origin: "typed" as "typed" | "agent" | "reply",
    interrupt: "none" as "none" | "before" | "after" | "fail",
    unreadable: false,
    stateUnavailable: false,
    stalled: false,
    full: false,
    run: "running" as OrchestrationV2Run["status"],
    attempt: RunAttemptId.make("first"),
  };
  const gate = AgentMessageGate.of({
    chief: null,
    batch: () => Effect.succeed(null),
    coordinates: () => Effect.succeed(control.coordinator),
  });
  const profile = Effect.fn("test.profile")(function* (id = chief, on = true, quiet = true) {
    const next = snapshot(id, on, quiet);
    yield* settings.updateSettings({ chiefThreadId: id });
    yield* store.putSetting("chiefProfile", next.profile, DateTime.formatIso(yield* DateTime.now));
    yield* SubscriptionRef.set(state, next);
  });
  const pending = store
    .getSetting("chiefHold")
    .pipe(Effect.map((setting) => Option.getOrNull(setting)?.pending ?? null));

  const live = ChiefHold.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AgentMessageGate, gate),
        Layer.succeed(Peer.PeerMcpClient, {
          diagnose: () => Effect.die("unexpected probe"),
          call: (input) =>
            Effect.gen(function* () {
              expect(input.tool).toBe("t3_thread_read");
              expect(input.environmentId).toBe(work);
              const id = input.arguments.threadId;
              yield* Queue.offer(lookups, id);
              if (control.stalled) return yield* Effect.never;
              if (id !== a)
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "offline",
                });
              return yield* decodeAnswer(input.success, {
                thread: {
                  threadId: a,
                  projectId: ProjectId.make("project"),
                  title: "A",
                  createdBy: "user",
                  creationSource: "web",
                  status: stopped.has(a) ? "interrupted" : "completed",
                  latestRunId: runId,
                  activeRunId: null,
                  providerInstanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  itemCount: 0,
                  settledAt: null,
                  linkedPullRequest: null,
                  titleRegeneration: null,
                  parentThreadId: null,
                  relationshipToParent: null,
                  runCount: 1,
                  pendingRequestCount: 0,
                  archived: false,
                  settled: false,
                  snoozed: false,
                  snoozedUntil: null,
                  createdAt: DateTime.formatIso(now),
                  updatedAt: DateTime.formatIso(now),
                },
                recentRuns: [],
                items: [],
                nextPosition: null,
                hasMore: false,
              } satisfies OrchestratorMcpThreadReadResult);
            }),
        }),
        Layer.succeed(Store.CoordinatorStore, {
          ...store,
          putRecord: (row) =>
            control.full && row.kind === "chief-held"
              ? Effect.fail(new PersistenceSqlError({ operation: "write held message" }))
              : store.putRecord(row),
        }),
        Layer.succeed(ChiefService, {
          ...unavailable,
          snapshot: SubscriptionRef.changes(state),
          current: SubscriptionRef.get(state).pipe(
            Effect.tap(() =>
              control.stateUnavailable
                ? Effect.fail(
                    new ChiefError({ reason: "unreadable", detail: "Profile unavailable" }),
                  )
                : Effect.void,
            ),
            Effect.map((s) => ({
              environmentId: desk,
              threadId: s.chiefThreadId!,
              on: s.profile!.on,
            })),
          ),
          tell: (text, key, onlyTo) =>
            Effect.gen(function* () {
              const saved = yield* pending.pipe(Effect.orDie);
              expect(saved).toMatchObject({ text, key, threadId: onlyTo });
              const threadId = (yield* SubscriptionRef.get(state)).chiefThreadId!;
              expect(onlyTo).toBe(threadId);
              yield* Queue.offer(attempts, key);
              if (control.interrupt === "before") return yield* Effect.never;
              if (control.interrupt === "fail")
                return yield* new ChiefError({ reason: "not-sent", detail: "Unavailable" });
              const command = `chief-tell:${threadId}:${key}`;
              if (!receipts.has(command)) {
                deliveries.push({ threadId, text, key });
                if (control.busy)
                  queued.push(
                    makeRun(threadId, RunId.make(key), now, {
                      userMessageId: MessageId.make(command),
                      status: "queued",
                    }),
                  );
              }
              receipts.add(command);
              if (control.interrupt === "after") return yield* Effect.never;
            }),
        }),
        Layer.succeed(Threads.ThreadManagementService, {
          ...threads,
          streamReactorEvents: () => Stream.fromQueue(events),
          getThreadShell: (id) =>
            Effect.sync(() => ({
              ...liveThreadShell(id, { activeRunId: control.busy ? runId : null }),
              ...(stopped.has(id) ? { status: "interrupted" as const } : {}),
            })),
          getThreadRecords: (id, _, filter) => {
            if (filter?.runStatuses?.includes("queued")) {
              return Effect.succeed({
                ...idleThreadProjection(liveThreadShell(id)),
                runs: queued.filter((run) => run.threadId === id),
              });
            }
            const messageId = MessageId.make(
              control.origin === "reply" ? `chief-tell:${id}:reply-for-person:answer` : "prompt",
            );
            return Effect.succeed({
              ...idleThreadProjection(liveThreadShell(id)),
              runs: [
                makeRun(id, runId, now, {
                  userMessageId: messageId,
                  status: control.run,
                  activeAttemptId: control.attempt,
                }),
              ],
              messages: [
                makeMessage(id, messageId, now, {
                  role: "user",
                  runId,
                  createdBy: control.origin === "typed" ? "user" : "agent",
                }),
              ],
            });
          },
          receiptOf: (command) =>
            Effect.sync(() => {
              if (control.unreadable) {
                control.unreadable = false;
                return "unknown" as const;
              }
              return receipts.has(command) ? ("accepted" as const) : ("none" as const);
            }),
        }),
      ),
    ),
  );

  const start = Effect.fn("test.start")(function* () {
    const scope = yield* Effect.acquireRelease(Scope.make(), (s) => Scope.close(s, Exit.void));
    yield* Layer.buildWithScope(live, scope);
    yield* TestClock.adjust(0);
    return { stop: Scope.close(scope, Exit.void) };
  });
  const mark = Effect.fn("test.mark")(function* (
    threadId: ThreadId,
    text = "Investigate this.",
    environmentId = desk,
  ) {
    control.busy = true;
    yield* gate.chief!.mark({
      callerThreadId: chief,
      targets: [{ threadId, environmentId }],
      text,
    });
  });
  const finish = Effect.gen(function* () {
    control.busy = false;
    queued.length = 0;
    yield* Queue.offer(events, runEvent("done", "run.updated", makeRun(chief, runId, now)));
    yield* TestClock.adjust(0);
  });
  let sequence = 0;
  const send = (text: string, senderThreadId = a, changes: Partial<Send> = {}) =>
    gate.chief!.offer(
      {
        threadId: chief,
        messageId: MessageId.make(`m-${++sequence}`),
        createdBy: "agent",
        linked: false,
        senderCoordinates: false,
        startsNewTurn: false,
        selfRefresh: false,
        senderThreadId,
        senderEnvironmentId: desk,
        senderTitle: senderThreadId.toUpperCase(),
        environmentLabel: "local",
        mode: "auto",
        text,
        ...changes,
      },
      Effect.succeed("no"),
    );
  const records = store
    .listRecords({ kind: "chief-held", limit: -1 })
    .pipe(Effect.map((rows) => rows.toSorted((x, y) => x.body.seq - y.body.seq)));
  const released = (count: number) =>
    Effect.gen(function* () {
      const changes = yield* store.subscribeRecordChanges;
      yield* Stream.make("chief-held").pipe(
        Stream.concat(changes),
        Stream.filter((kind) => kind === "chief-held"),
        Stream.mapEffect(() => records),
        Stream.filter((rows) => rows.filter((row) => row.status === "released").length >= count),
        Stream.take(1),
        Stream.runDrain,
      );
    }).pipe(Effect.scoped);
  const ride = (id: string, options: { forPerson?: boolean } = {}) =>
    gate.chief!.ride({
      threadId: chief,
      runId: RunId.make(id),
      attemptId: control.attempt,
      forPerson: true,
      ...options,
    });
  const awaited = store.getRecord("chief-awaited", "desk:a").pipe(Effect.map(Option.getOrNull));
  return {
    start,
    released,
    control,
    profile,
    mark,
    finish,
    send,
    ride,
    records,
    awaited,
    deliveries,
    attempts,
    lookups,
    pending,
    stopped,
    gate,
  };
});

it.effect("five messages share the first deadline and keep their order", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    for (let i = 0; i < 5; i++) {
      if (i) yield* TestClock.adjust("1 minute");
      expect(yield* f.send(`update ${i}`, i % 2 ? b : a, { mode: "steer" })).toEqual({
        note: expect.stringContaining(`sent by 00:${10 + i}Z`),
      });
    }
    expect(yield* f.send("From me", a, { createdBy: "user" })).toBeNull();
    yield* TestClock.adjust("359 seconds");
    expect(f.deliveries).toHaveLength(0);
    yield* TestClock.adjust("1 second");
    yield* f.released(5);
    expect(f.deliveries).toEqual([
      {
        threadId: chief,
        key: expect.stringMatching(/^held:/),
        text:
          "5 messages from other chats, most urgent first:\n" +
          "From A (local) · thread a · sent 1970-01-01T00:00Z\nupdate 0\n\n" +
          "From B (local) · thread b · sent 1970-01-01T00:01Z\nupdate 1\n\n" +
          "From A (local) · thread a · sent 1970-01-01T00:02Z\nupdate 2\n\n" +
          "From B (local) · thread b · sent 1970-01-01T00:03Z\nupdate 3\n\n" +
          "From A (local) · thread a · sent 1970-01-01T00:04Z\nupdate 4",
      },
    ]);
    expect((yield* f.records).map((r) => r.body.seq)).toEqual([1, 2, 3, 4, 5]);
  }).pipe(Effect.provide(database)),
);

it.effect("ten awaited answers and twenty ordinary updates reach Chief in five turns", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    const expected: string[][] = [];
    for (let round = 0; round < 5; round++) {
      yield* f.mark(a);
      yield* f.mark(b);
      for (let i = 0; i < 3; i++) {
        if (i) yield* TestClock.adjust("1 minute");
        yield* f.send(`A-${round}-${i}`, a);
        yield* f.send(`B-${round}-${i}`, b);
      }
      yield* f.finish;
      expect(f.deliveries).toHaveLength(round);
      yield* TestClock.adjust("3 minutes");
      yield* f.released(round * 6 + 6);
      expected.push([
        "reply-for-person",
        ...[0, 1, 2].flatMap((i) => [`A-${round}-${i}`, `B-${round}-${i}`]),
      ]);
    }
    expect(
      f.deliveries.map(({ key, text }) => [
        key.split(":")[0],
        ...text.split("\n").filter((line) => /^[AB]-/.test(line)),
      ]),
    ).toEqual(expected);
  }).pipe(Effect.provide(database)),
);

it.effect("a mark brings one reply forward and a new question can renew it", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    yield* f.send("waiting elsewhere", b);
    yield* f.send("earlier here");
    yield* f.mark(a);
    f.control.origin = "agent";
    yield* f.mark(a, "When?");
    expect(yield* f.awaited).toMatchObject({ status: "waiting", body: { by: "person" } });
    expect(yield* f.send("looking into it")).toEqual({
      note: expect.stringContaining("sent by 00:05Z"),
    });
    yield* f.finish;
    yield* TestClock.adjust("5 minutes");
    yield* f.released(3);
    expect(f.deliveries[0]?.text).toMatch(
      /earlier here[\s\S]+\(the person is waiting for this\)\nlooking into it[\s\S]+waiting elsewhere/,
    );
    expect(f.deliveries[0]?.key).toMatch(/^reply-for-person:/);
    f.control.origin = "reply";
    yield* f.mark(a, "Thanks.");
    yield* f.send("real answer");
    yield* f.mark(a, "Please confirm");
    expect(yield* f.awaited).toMatchObject({
      status: "waiting",
      body: { by: "chief", noticeLeft: true },
    });
    yield* f.send("confirmed");
    yield* f.finish;
    yield* TestClock.adjust("5 minutes");
    expect(f.deliveries).toHaveLength(1);
    yield* TestClock.adjust("5 minutes");
    yield* f.released(5);
    expect(f.deliveries[1]?.key).toMatch(/^held:/);
    expect(f.deliveries[1]?.text).toMatch(/real answer[\s\S]+confirmed/);
  }).pipe(Effect.provide(database)),
);

it.effect("only a chat's result uses up the mark: a note or a question leaves it waiting", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    yield* f.mark(a);
    yield* f.finish;
    yield* f.send("", a, reported({ kind: "note", headline: "Started." }));
    yield* f.send(
      "",
      a,
      reported({ kind: "question", headline: "Which one?", withoutAnswer: "The first." }),
    );
    expect((yield* f.records).map(({ body }) => body.awaited)).toEqual([null, "person"]);
    expect(yield* f.awaited).toMatchObject({ status: "waiting" });
    yield* f.send("", a, reported({ kind: "result", headline: "Done." }));
    expect((yield* f.records).at(-1)?.body.awaited).toBe("person");
    expect(yield* f.awaited).toMatchObject({ status: "used" });
  }).pipe(Effect.provide(database)),
);

it.effect("a chat that stopped goes first, within a minute, and takes the rest along", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    yield* f.send("", b, reported({ kind: "result", headline: "Merged." }));
    yield* TestClock.adjust("30 minutes");
    expect(f.deliveries).toHaveLength(0);
    yield* f.send("", b, reported({ kind: "result", headline: "Released." }));
    const long = "log line\n".repeat(400);
    const question = reported({
      kind: "question",
      headline: "May I merge?",
      stopped: "The release, until you answer",
      withoutAnswer: "Nothing, I'll wait",
      spentUsd: 14,
      details: [
        { title: "Checks", text: "all pass" },
        { title: "Test log", text: long },
      ],
    });
    const messageId = MessageId.make("question");
    const ask = () => f.send("", a, { ...question, messageId });
    const first = yield* ask();
    expect(yield* ask()).toEqual(first);
    const changed = { ...question.report!.fields, headline: "May I ship?" };
    expect(yield* f.send("", a, { ...reported(changed), messageId })).toEqual({ changed: true });
    const [checks] = question.report!.fields.details!;
    const otherLog = [checks!, { title: "Test log", text: long.replace("log", "gol") }];
    const relogged = reported({ ...question.report!.fields, details: otherLog });
    expect(yield* f.send("", a, { ...relogged, messageId })).toEqual({ changed: true });
    yield* TestClock.adjust("1 minute");
    yield* f.released(3);
    expect(f.deliveries.map((d) => d.text)).toEqual([
      "3 messages from other chats, most urgent first:\n" +
        "From A (local) · thread a · sent 1970-01-01T00:30Z\n" +
        "Question: May I merge?\nStopped: The release, until you answer\n" +
        "Without an answer: Nothing, I'll wait\nSpent: $14\n\nMain text.\n\n" +
        "Detail · Checks\nall pass\n\n" +
        "Detail · Test log · 3,600 characters · open with chief_open_details: 3-2\n\n" +
        "From B (local) · thread b · sent 1970-01-01T00:00Z\nResult: Merged.\n\nMain text.\n\n" +
        "From B (local) · thread b · sent 1970-01-01T00:30Z\nResult: Released.\n\nMain text.",
    ]);
    const store = yield* Store.CoordinatorStore;
    const kept = Option.getOrNull(yield* store.getRecord("chief-detail", "3-2"));
    expect(kept?.body).toEqual({ messageId, title: "Test log", text: long });
  }).pipe(Effect.provide(database)),
);

it.effect("waiting messages ride along with a turn and count as read only once it completes", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    const store = yield* Store.CoordinatorStore;
    yield* f.send("update");
    yield* f.mark(b);
    yield* f.send("the answer", b);
    const alone = yield* f.ride("agent-turn", { forPerson: false });
    expect(alone.map(({ text }) => text)).toEqual([expect.stringContaining("\nupdate")]);
    f.control.run = "failed";
    yield* f.finish;
    expect((yield* f.records).map(({ status }) => status)).toEqual(["held", "held"]);
    expect(Option.isNone(yield* store.getRecord("chief-ride", "agent-turn"))).toBe(true);

    f.control.run = "running";
    const both = yield* f.ride("person-turn");
    expect(both.map(({ text }) => text)).toEqual([
      expect.stringContaining("\nthe answer"),
      expect.stringContaining("\nupdate"),
    ]);
    expect(yield* f.ride("person-turn")).toEqual(both);
    expect(yield* f.ride("next-turn")).toEqual([]);
    yield* TestClock.adjust("15 minutes");
    expect(f.deliveries).toHaveLength(0);
    f.control.run = "completed";
    yield* f.finish;
    yield* f.released(2);
    expect(f.deliveries).toHaveLength(0);
    const ride = Option.getOrThrow(yield* store.getRecord("chief-ride", "person-turn"));
    expect(ride).toMatchObject({ status: "given", body: { chats: 2 } });
    expect(ride.body.chat).toBeUndefined();
    expect(yield* f.ride("person-turn")).toEqual([]);
    expect((yield* f.records).map(({ status }) => status)).toEqual(["released", "released"]);
  }).pipe(Effect.provide(database)),
);

it.effect("messages come back when their turn started again without them", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    const store = yield* Store.CoordinatorStore;
    yield* f.send("update");
    expect(yield* f.ride("turn")).toHaveLength(1);
    f.control.attempt = RunAttemptId.make("second");
    f.control.run = "completed";
    yield* f.finish;
    expect((yield* f.records).map(({ status }) => status)).toEqual(["held"]);
    expect(Option.isNone(yield* store.getRecord("chief-ride", "turn"))).toBe(true);
  }).pipe(Effect.provide(database)),
);

it.each(["a", "é", "<", "漢", "😀"])(
  "a long message of %s still fits a turn's context entry",
  (char) => {
    const text = char.repeat(5_000);
    const message: ChiefHeldMessage = {
      messageId: MessageId.make("long"),
      seq: 7,
      text,
      environmentId: desk,
      threadId: a,
      title: "A",
      environmentLabel: "local",
      at: DateTime.formatIso(now),
      awaited: null,
      batchId: null,
    };
    const ride = rideText(message, false, desk)!;
    expect(byteLength(ride.text)).toBeLessThanOrEqual(COORDINATOR_CONTEXT_MAX_BYTES);
    expect(byteLength(ride.text)).toBeGreaterThan(COORDINATOR_CONTEXT_MAX_BYTES - 20);
    expect(ride.text).toContain(
      `Detail · Full message · ${text.length.toLocaleString("en-US")} characters · open with chief_open_details: 7-0`,
    );
    expect(ride.kept).toEqual([{ id: "7-0", title: "Full message", text }]);
  },
);

it.effect("matches a linked chat by environment and expires a mark after a day", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    yield* f.mark(a, "Check", work);
    yield* f.send("local");
    yield* f.send("remote", a, {
      linked: true,
      senderEnvironmentId: work,
      environmentLabel: "Box",
    });
    expect((yield* f.records).map(({ body }) => body.awaited)).toEqual([null, "person"]);
    yield* f.finish;
    yield* TestClock.adjust("5 minutes");
    yield* f.released(2);
    expect(f.deliveries).toHaveLength(1);
    expect(f.deliveries[0]?.text).toContain(
      'From A (Box) · thread "a" on linked environment "work" · sent 1970-01-01T00:00Z (the person is waiting for this)\nremote',
    );
    yield* f.mark(a);
    yield* f.finish;
    yield* TestClock.adjust("24 hours");
    yield* f.send("too late");
    expect((yield* f.records).at(-1)?.body.awaited).toBeNull();
  }).pipe(Effect.provide(database)),
);

it.effect.each([0, 4, 11])(
  "releases coordinator steer after one minute and at most ten minutes while busy (%i)",
  (delay) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.start();
      f.control.coordinator = true;
      f.control.busy = delay > 0;
      yield* f.send("earlier", a, { mode: "auto" });
      yield* f.send("ordinary", b, { mode: "auto" });
      yield* f.send("urgent", a, { mode: "steer" });
      expect((yield* f.records)[2]?.body).toMatchObject({
        urgent: true,
        dueAt: "1970-01-01T00:01:00.000Z",
      });
      yield* TestClock.adjust("59 seconds");
      expect(f.deliveries).toHaveLength(0);
      yield* TestClock.adjust("1 second");
      if (delay === 4) {
        yield* TestClock.adjust("4 minutes");
        expect(f.deliveries).toHaveLength(0);
        yield* f.finish;
      } else if (delay === 11) {
        yield* TestClock.adjust("599 seconds");
        expect(f.deliveries).toHaveLength(0);
        yield* TestClock.adjust("1 second");
      }
      yield* f.released(3);
      expect(f.deliveries).toHaveLength(1);
      expect(f.deliveries[0]?.text).toMatch(/earlier[\s\S]+urgent[\s\S]+ordinary/);
      yield* f.finish;
      yield* TestClock.adjust("1 minute");
      expect(f.deliveries).toHaveLength(1);
    }).pipe(Effect.provide(database)),
);

it.effect("coordinator urgency survives restart and non-coordinator steer keeps its deadline", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const first = yield* f.start();
    yield* f.send("ordinary steer", b, { mode: "steer" });
    yield* f.send("urgent", a, {
      mode: "steer",
      senderCoordinates: true,
      senderEnvironmentId: work,
    });
    yield* first.stop;
    yield* f.start();
    expect((yield* f.records)[0]?.body.dueAt).toBe("1970-01-01T00:10:00.000Z");
    expect((yield* f.records)[1]?.body).toMatchObject({ urgent: true });
    yield* TestClock.adjust("1 minute");
    yield* f.released(2);
    expect(f.deliveries).toHaveLength(1);
    expect(f.deliveries[0]?.text).toMatch(/urgent[\s\S]+ordinary steer/);
  }).pipe(Effect.provide(database)),
);

it.effect.each([4, 11])(
  "waits for a busy Chief up to ten minutes after due (%i minutes)",
  (delay) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.start();
      f.control.busy = true;
      yield* f.send("first");
      yield* TestClock.adjust("10 minutes");
      yield* f.send("while waiting");
      yield* TestClock.adjust(Math.min(10, delay) * 60_000 - 1);
      expect(f.deliveries).toHaveLength(0);
      yield* TestClock.adjust(1);
      if (delay === 4) {
        expect(f.deliveries).toHaveLength(0);
        yield* f.finish;
        yield* f.released(2);
      } else {
        yield* f.released(2);
        expect(f.deliveries).toHaveLength(1);
        yield* TestClock.adjust("1 minute");
        yield* f.finish;
      }
      expect(f.deliveries).toHaveLength(1);
      expect(f.deliveries[0]?.text).toMatch(/first[\s\S]+while waiting/);
    }).pipe(Effect.provide(database)),
);

it.effect(
  "retains messages while off, flushes when quiet ends and checks the sender at release",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.start();
      yield* f.send("still useful");
      yield* f.profile(chief, false);
      yield* TestClock.adjust("11 minutes");
      expect(f.deliveries).toHaveLength(0);
      f.stopped.add(a);
      yield* f.profile(other);
      yield* f.released(1);
      expect(f.deliveries[0]).toMatchObject({
        threadId: other,
        text: expect.stringContaining("(this chat has since stopped)\nstill useful"),
      });
      f.control.busy = true;
      yield* f.send("do not wait", b, { threadId: other });
      yield* f.profile(other, true, false);
      yield* f.released(2);
      expect(f.deliveries[1]?.text).toContain("do not wait");
      expect(yield* f.send("follow-up", b, { threadId: other })).toEqual({ queue: true });
      expect(yield* f.send("unrelated", a, { threadId: other })).toBeNull();
      expect(yield* f.send("personal", b, { threadId: other, createdBy: "user" })).toBeNull();
      yield* f.finish;
      expect(yield* f.send("direct", b, { threadId: other })).toBeNull();
    }).pipe(Effect.provide(database)),
);

it.effect("a held key only replays for the original destination or the new Chief", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { stop } = yield* f.start();
    const messageId = MessageId.make("shared");
    const send = (threadId: ThreadId) => f.send("Merged.", a, { threadId, messageId });
    const first = yield* send(chief);
    expect(first).toHaveProperty("note");
    expect(yield* send(b)).toEqual({ changed: true });
    yield* stop;
    yield* f.profile(other);
    yield* f.start();
    expect(yield* send(chief)).toEqual(first);
    expect(yield* send(other)).toEqual(first);
    expect(yield* send(b)).toEqual({ changed: true });
    yield* TestClock.adjust("10 minutes");
    yield* f.released(1);
    expect(f.deliveries.map((d) => d.threadId)).toEqual([other]);
  }).pipe(Effect.provide(database)),
);

it.effect("when quiet ends a sender queues behind its backlog even before the flush wakes", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    yield* f.send("first");
    yield* TestClock.adjust(0);
    f.control.busy = true;
    const store = yield* Store.CoordinatorStore;
    yield* store.putSetting(
      "chiefProfile",
      snapshot(chief, true, false).profile,
      DateTime.formatIso(now),
    );
    expect(yield* f.send("unrelated", b)).toBeNull();
    expect(yield* f.send("second", a, { mode: "steer" })).toEqual({ queue: true });
    expect(f.deliveries.map((d) => d.text.split("\n").at(-1))).toEqual(["first"]);
    expect(yield* f.send("third")).toEqual({ queue: true });
  }).pipe(Effect.provide(database)),
);

it.effect.each(["quiet", "Chief"])(
  "keeps later sends behind an undeliverable batch with %s off",
  (off) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.start();
      yield* f.send("first");
      f.control.interrupt = "fail";
      yield* f.profile(chief, off !== "Chief", off !== "quiet");
      yield* TestClock.adjust(0);
      expect(
        yield* f.send("other environment", a, { linked: true, senderEnvironmentId: work }),
      ).toBeNull();
      expect(yield* f.send("other chat", b)).toBeNull();
      const second = () => f.send("second", a, { messageId: MessageId.make("second") });
      const firstNote = yield* second();
      const repeated = yield* second();
      const oversized = yield* f.send("L".repeat(120_000));
      expect(firstNote).toHaveProperty("note");
      expect(repeated).toEqual(firstNote);
      expect(oversized).toHaveProperty("retry");
      if (off === "Chief") {
        expect([firstNote, oversized]).toEqual([
          { note: "Held until Chief is switched on again." },
          {
            retry:
              "Chief is off. When Chief is switched on again, resend this with the same clientRequestId.",
          },
        ]);
      }
      expect((yield* f.records).map((row) => row.status)).toEqual(["held", "held"]);
      f.control.interrupt = "none";
      if (off === "Chief") yield* f.profile();
      yield* TestClock.adjust("10 minutes");
      yield* f.released(2);
      expect(yield* second()).toEqual(firstNote);
      expect(
        f.deliveries.flatMap((d) =>
          d.text.split("\n").filter((line) => line === "first" || line === "second"),
        ),
      ).toEqual(["first", "second"]);
    }).pipe(Effect.provide(database)),
);

it.effect("an unreadable Chief leaves other chats alone and a retry delivers once", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    const send = () => f.send("for Chief", a, { messageId: MessageId.make("retry") });
    f.control.stateUnavailable = true;
    expect(yield* f.send("elsewhere", a, { threadId: b })).toBeNull();
    expect(yield* send()).toHaveProperty("retry");
    expect(yield* f.records).toEqual([]);
    f.control.stateUnavailable = false;
    expect(yield* send()).toHaveProperty("note");
    f.control.stateUnavailable = true;
    expect(yield* send()).toHaveProperty("note");
    f.control.stateUnavailable = false;
    yield* TestClock.adjust("10 minutes");
    yield* f.released(1);
    expect(f.deliveries).toHaveLength(1);
    expect(yield* f.records).toHaveLength(1);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "a stalled linked lookup lets unrelated sends through while Chief keeps sender order",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      yield* f.start();
      const remote = { linked: true, senderEnvironmentId: work };
      f.control.stalled = true;
      yield* f.send("first", a, remote);
      yield* f.profile(chief, true, false);
      expect(yield* Queue.take(f.lookups)).toBe(a);
      const second = yield* f.send("second", a, remote).pipe(Effect.forkScoped());
      const unrelated = yield* f.send("elsewhere", a, { threadId: b }).pipe(Effect.forkScoped());
      yield* TestClock.adjust(0);
      expect(unrelated.pollUnsafe()).toEqual(Exit.succeed(null));
      expect(second.pollUnsafe()).toBeUndefined();
      expect(f.deliveries).toEqual([]);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(second)).toEqual({ queue: true });
      expect(f.deliveries.map((d) => d.text.split("\n").at(-1))).toEqual(["first"]);
      expect(f.deliveries[0]?.text).not.toContain("since stopped");
    }).pipe(Effect.provide(database)),
);

it.effect("gives Chief the reply address when two senders share a chat id and server label", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    yield* f.send("From here");
    yield* f.send("From the linked server", a, { linked: true, senderEnvironmentId: work });
    yield* TestClock.adjust("10 minutes");
    yield* f.released(2);
    expect(f.deliveries[0]?.text).toContain("thread a · sent 1970-01-01T00:00Z\nFrom here");
    expect(f.deliveries[0]?.text).toContain(
      'thread "a" on linked environment "work" · sent 1970-01-01T00:00Z\nFrom the linked server',
    );
  }).pipe(Effect.provide(database)),
);

it.effect("marks a stopped linked sender but leaves an unreachable sender unmarked", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    const remote = { linked: true, senderEnvironmentId: work, environmentLabel: "Box" };
    yield* f.send("stopped", a, { ...remote, senderTitle: " A\n\tDesk " });
    yield* f.send("unreachable", b, remote);
    f.stopped.add(a);
    yield* TestClock.adjust("10 minutes");
    yield* f.released(2);
    expect(f.deliveries.map((d) => d.text)).toEqual([
      "2 messages from other chats, most urgent first:\n" +
        'From A Desk (Box) · thread "a" on linked environment "work" · sent 1970-01-01T00:00Z (this chat has since stopped)\nstopped\n\n' +
        'From B (Box) · thread "b" on linked environment "work" · sent 1970-01-01T00:00Z\nunreachable',
    ]);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "prunes released messages and old marks after 30 days while retaining unsent messages",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { stop } = yield* f.start();
      const store = yield* Store.CoordinatorStore;
      const detail = store.getRecord("chief-detail", "1-1");
      yield* f.mark(a);
      const log = [{ title: "Log", text: "line ".repeat(600) }];
      yield* f.send("", a, {
        report: { fields: { kind: "result", headline: "Done", details: log }, text: "delivered" },
      });
      yield* f.finish;
      yield* TestClock.adjust("5 minutes");
      yield* f.released(1);
      yield* f.send("still held");
      yield* f.profile(chief, false);
      yield* stop;
      yield* TestClock.adjust("43195 minutes");
      const next = yield* f.start();
      expect(yield* f.awaited).toMatchObject({ status: "used" });
      expect((yield* f.records).map((row) => row.status)).toEqual(["released", "held"]);
      expect(Option.isSome(yield* detail)).toBe(true);
      yield* next.stop;
      yield* TestClock.adjust("6 minutes");
      const last = yield* f.start();
      expect(yield* f.awaited).toBeNull();
      expect(Option.isNone(yield* detail)).toBe(true);
      expect((yield* f.records).map((row) => row.body.text)).toEqual(["still held"]);
      yield* f.profile();
      yield* f.released(1);
      expect(f.deliveries).toHaveLength(2);
      expect(f.deliveries[1]?.text).toContain("still held");
      yield* last.stop;
      yield* f.start();
      expect((yield* f.records).map((row) => row.body.text)).toEqual(["still held"]);
    }).pipe(Effect.provide(TestClock.layer().pipe(Layer.provideMerge(database)))),
);

it.effect("a restart after the deadline recovers the order even when the clock tied", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { stop } = yield* f.start();
    yield* f.send("first", a, { messageId: MessageId.make("z") });
    yield* f.send("second", b, { messageId: MessageId.make("a") });
    yield* stop;
    expect(f.gate.chief).toBeNull();
    yield* TestClock.adjust("11 minutes");
    yield* f.start();
    yield* f.released(2);
    expect(f.deliveries).toHaveLength(1);
    expect(f.deliveries[0]?.text).toMatch(/first[\s\S]+second/);
    yield* f.send("third");
    expect((yield* f.records).map((row) => row.body.seq)).toEqual([1, 2, 3]);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  { interrupt: "before", move: false },
  { interrupt: "after", move: false },
  { interrupt: "before", move: true },
  { interrupt: "after", move: true },
  { interrupt: "before", move: false, urgent: true },
  { interrupt: "after", move: false, urgent: true },
] as const)(
  "restarts $interrupt acceptance, moving Chief = $move",
  ({ interrupt, move, ...options }) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { stop } = yield* f.start();
      f.control.interrupt = interrupt;
      const urgent = "urgent" in options && options.urgent;
      yield* f.send("survive", a, urgent ? { mode: "steer", senderCoordinates: true } : {});
      yield* TestClock.adjust(urgent ? "1 minute" : "10 minutes");
      const key = yield* Queue.take(f.attempts);
      yield* stop;
      expect(yield* f.pending).toMatchObject({ threadId: chief, key });
      if (move) yield* f.profile(other);
      f.control.interrupt = "none";
      f.control.unreadable = move;
      yield* f.start();
      if (move) {
        yield* TestClock.adjust("59 seconds");
        expect(yield* f.pending).toMatchObject({ threadId: chief, key });
        expect(f.deliveries).toHaveLength(interrupt === "before" ? 0 : 1);
        yield* TestClock.adjust("1 second");
      }
      yield* f.released(1);
      expect(f.deliveries).toEqual([
        {
          threadId: move && interrupt === "before" ? other : chief,
          key,
          text: expect.stringContaining("survive"),
        },
      ]);
      expect(yield* f.pending).toBeNull();
      expect((yield* f.records)[0]?.status).toBe("released");
    }).pipe(Effect.provide(database)),
);

it.effect("a failed write rolls back the mark and lets the original send proceed", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    yield* f.mark(a);
    f.control.full = true;
    expect(yield* f.send("direct")).toBeNull();
    expect(yield* f.awaited).toMatchObject({ status: "waiting" });
    expect(yield* f.records).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect("splits 48,001 rendered characters into two ordered sends", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    const headers =
      "2 messages from other chats, most urgent first:\nFrom A (local) · thread a · sent 1970-01-01T00:00Z\n" +
      "\n\nFrom B (local) · thread b · sent 1970-01-01T00:00Z\n";
    const first = "x".repeat(48_001 - headers.length - "end".length);
    yield* f.send(first);
    yield* f.send("end", b);
    yield* TestClock.adjust("10 minutes");
    yield* f.released(2);
    expect(f.deliveries.map(({ text }) => text.split("\n").at(-1))).toEqual([first, "end"]);
  }).pipe(Effect.provide(database)),
);

it.effect("concurrent retries consume only one mark and never change the first note", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    yield* f.mark(a);
    const messageId = MessageId.make("same");
    const send = () => f.send("one", a, { messageId });
    const results = yield* Effect.all([send(), send()], { concurrency: 2 });
    const note = { note: expect.stringContaining("sent by 00:05Z") };
    expect(results).toEqual([note, note]);
    yield* f.finish;
    yield* TestClock.adjust("5 minutes");
    yield* f.released(1);
    expect(yield* f.send("changed", a, { messageId })).toEqual({ changed: true });
    expect(yield* f.send("one", a, { messageId, senderThreadId: null })).toEqual(note);
    expect(f.deliveries).toHaveLength(1);
    expect(yield* f.records).toHaveLength(1);
    expect(yield* f.awaited).toMatchObject({ status: "used" });
  }).pipe(Effect.provide(database)),
);

it.effect("an exact fit stays held and quote expansion counts when combining messages", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    const header =
      "1 messages from other chats, most urgent first:\nFrom A (local) · thread a · sent 1970-01-01T00:00Z\n";
    const exact = "a".repeat(48_000 - header.length);
    expect(yield* f.send(exact)).toHaveProperty("note");
    yield* TestClock.adjust("10 minutes");
    yield* f.released(1);
    expect(f.deliveries[0]?.text).toBe(header + exact);
    const citation = quote(6_000);
    yield* f.send(citation);
    yield* f.send("x".repeat(13_000));
    yield* TestClock.adjust("10 minutes");
    yield* f.released(3);
    expect(f.deliveries).toHaveLength(3);
    expect(f.deliveries[1]?.text).toContain(citation);
    expect(f.deliveries[2]?.text).toContain("x".repeat(13_000));
  }).pipe(Effect.provide(database)),
);

function quote(length: number) {
  return serializeAssistantCitation({
    version: 1,
    environmentId: desk,
    threadId: a,
    messageId: MessageId.make("quoted"),
    text: "\u0001".repeat(length),
    start: 0,
    end: length,
    prefix: "",
    suffix: "",
  });
}

it.effect.each([
  { size: "120,000 characters", text: "L".repeat(120_000), restart: false },
  { size: "a quote expanded beyond the limit", text: quote(8_000), restart: true },
])("keeps the mark for $size until earlier sends succeed", ({ text, restart }) =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { stop } = yield* f.start();
    yield* f.send("one");
    yield* f.send("two");
    yield* f.mark(a);
    f.control.interrupt = "fail";
    const messageId = MessageId.make("long");
    const long = () => f.send(text, a, { messageId });
    expect(yield* long()).toEqual({
      retry:
        "Earlier messages to Chief could not be delivered yet. Send this again in a minute with the same clientRequestId.",
    });
    expect(yield* f.awaited).toMatchObject({ status: "waiting" });
    expect(yield* f.records).toHaveLength(2);
    expect(f.deliveries).toEqual([]);
    f.control.interrupt = "none";
    if (restart) {
      yield* stop;
      yield* f.start();
    } else {
      yield* TestClock.adjust("59 seconds");
      expect(f.deliveries).toEqual([]);
      yield* TestClock.adjust("1 second");
    }
    yield* f.released(2);
    expect(f.deliveries).toHaveLength(1);
    expect(f.deliveries[0]?.text).toMatch(/one[\s\S]+two/);
    expect(yield* long()).toEqual({ queue: true });
    expect(yield* long()).toEqual({ queue: true });
    expect((yield* f.records).at(-1)).toMatchObject({
      status: "passed",
      body: { text, awaited: "person", seq: 3 },
    });
    expect(yield* f.awaited).toMatchObject({ status: "used" });
    yield* f.mark(a);
    yield* f.send("after the long message");
    yield* f.finish;
    yield* TestClock.adjust("5 minutes");
    yield* f.released(3);
    expect(f.deliveries[1]?.key).toMatch(/^reply-for-person:/);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  { change: "Chief has moved", to: other, on: true },
  { change: "Chief is off", to: chief, on: false },
])("a turn takes nothing along once $change", ({ to, on }) =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.start();
    // Too much for one batch, so a message is still held when the first batch fails.
    for (const letter of ["x", "y"])
      yield* f.send(letter.repeat(40_000), a, { senderEnvironmentId: work });
    f.control.stalled = true;
    f.control.interrupt = "fail";
    yield* TestClock.adjust("10 minutes");
    yield* Queue.take(f.lookups);
    const riding = yield* Effect.forkChild(f.ride("old-chief-turn"));
    yield* TestClock.adjust("200 millis");
    yield* f.profile(to, on);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(riding)).toEqual([]);
    expect((yield* f.records).map(({ status }) => status)).toEqual(["held", "held"]);
  }).pipe(Effect.provide(database)),
);
