import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CheckpointId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { CoordinatorDirectoryResult, type Fact } from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { readFact } from "@t3tools/shared/coordinator";
import { assert, beforeEach, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { CoordinatorDirectory, layer as directoryLayer } from "./CoordinatorDirectory.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TEST_RATES, usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  CoordinatorRegistry,
  layer as registryLayer,
  type RegistryChange,
} from "./CoordinatorRegistry.ts";

const START = "2026-12-13T10:00:00.000Z";
const coordinator = ThreadId.make("thread:coordinator");
const worker = ThreadId.make("thread:worker");
const provider = ProviderInstanceId.make("claudeAgent");
const at = (iso: string) => DateTime.makeUnsafe(iso);

const stores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  CoordinatorStore.layer,
  usageTestLayer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const infra = EventSink.layer.pipe(Layer.provideMerge(stores));
const infraWithDirectory = directoryLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(PeerLinks)({ list: Effect.succeed([]) }),
      Layer.mock(PeerMcpClient)({}),
    ),
  ),
  Layer.provideMerge(infra),
);
const testLayer = registryLayer.pipe(Layer.provideMerge(infraWithDirectory));
const setProfile = Effect.flatMap(CoordinatorStore.CoordinatorStore, (store) =>
  store.putSetting(
    "coordinatorProfile",
    {
      name: "Personal",
      scope: { patterns: [], unmatched: true },
      providerInstanceId: provider,
      model: "model",
      dailyBudgetUsd: 50,
      createdAt: START,
    },
    START,
  ),
);

const threadCreated = (
  id: ThreadId,
  options: {
    readonly parent?: ThreadId;
    readonly launchedFrom?: ThreadId;
    readonly relationship?: "fork" | "subagent";
    readonly createdBy?: "user" | "agent";
    readonly createdAt?: string;
    readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
    readonly worktreePath?: string;
    readonly type?: "thread.created" | "thread.metadata-updated";
  } = {},
) =>
  ({
    type: options.type ?? "thread.created",
    id: EventId.make(`event:${id}:${options.type ?? "created"}`),
    threadId: id,
    occurredAt: at(START),
    payload: {
      createdBy: options.createdBy ?? "user",
      creationSource: "web",
      id,
      projectId: ProjectId.make("project:coordinator"),
      title: `Title of ${id}`,
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: options.worktreePath ?? null,
      activeProviderThreadId: null,
      ...(options.pullRequests === undefined ? {} : { pullRequests: options.pullRequests }),
      lineage: {
        parentThreadId: options.parent ?? null,
        relationshipToParent: options.relationship ?? null,
        rootThreadId: options.parent ?? id,
      },
      forkedFrom: null,
      ...(options.launchedFrom === undefined
        ? {}
        : { launchedFrom: { threadId: options.launchedFrom } }),
      createdAt: at(options.createdAt ?? START),
      updatedAt: at(START),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  }) satisfies OrchestrationV2DomainEvent;

const run = (
  threadId: ThreadId,
  id: string,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  continuationOf?: string,
): OrchestrationV2Run => ({
  id: RunId.make(id),
  threadId,
  ordinal,
  providerInstanceId: provider,
  modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  queuePosition: null,
  requestedAt: at(START),
  startedAt: at(START),
  completedAt: status === "running" ? null : at(START),
  checkpointId: null,
  contextHandoffId: null,
  ...(continuationOf === undefined
    ? {}
    : { restartContinuationOfRunId: RunId.make(continuationOf) }),
});

const runEvent = (type: "run.created" | "run.updated", payload: OrchestrationV2Run) =>
  ({
    type,
    id: EventId.make(`event:${payload.id}:${type}:${payload.status}`),
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: at(START),
    payload,
  }) satisfies OrchestrationV2DomainEvent;

const userMessage = (
  threadId: ThreadId,
  name: string,
  createdAt: string,
  options: { readonly text?: string; readonly createdBy?: "user" | "agent" } = {},
) =>
  ({
    type: "message.updated",
    id: EventId.make(`event:message:${name}`),
    threadId,
    occurredAt: at(createdAt),
    payload: {
      createdBy: options.createdBy ?? "user",
      creationSource: options.createdBy === "agent" ? "server" : "web",
      id: MessageId.make(`message:${name}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text: options.text ?? `message ${name}`,
      attachments: [],
      streaming: false,
      createdAt: at(createdAt),
      updatedAt: at(createdAt),
    },
  }) satisfies OrchestrationV2DomainEvent;

const commandItem = (threadId: ThreadId, input: string) =>
  ({
    type: "turn-item.updated",
    id: EventId.make(`event:command:${threadId}`),
    threadId,
    occurredAt: at(START),
    payload: {
      id: TurnItemId.make(`item:command:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at(START),
      completedAt: at(START),
      updatedAt: at(START),
      type: "command_execution",
      input,
    },
  }) satisfies OrchestrationV2DomainEvent;

const pullRequestLink = (state: "open" | "merged" | "closed"): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "mayberuk/rucode",
  number: 12,
  url: "https://github.com/mayberuk/rucode/pull/12",
  source: "agent",
  linkedAt: START,
  snapshot: {
    state,
    mergedAt: state === "merged" ? "2026-12-12T11:11:11.000Z" : null,
    title: "Coordinator registry",
    headBranch: "coord-core",
    baseBranch: "main",
    isDraft: false,
    updatedAt: START,
    syncedAt: START,
  },
  stack: null,
});

const pullRequestEvent = (threadId: ThreadId, link: ThreadPullRequestLink) =>
  ({
    type: "thread.pull-request-link-updated",
    id: EventId.make(`event:pr:${threadId}:${link.snapshot?.state}`),
    threadId,
    occurredAt: at(START),
    payload: link,
  }) satisfies OrchestrationV2DomainEvent;

const userInputRequest = (threadId: ThreadId) =>
  ({
    type: "runtime-request.updated",
    id: EventId.make(`event:request:${threadId}`),
    threadId,
    occurredAt: at(START),
    payload: {
      id: RuntimeRequestId.make(`request:${threadId}`),
      nodeId: NodeId.make(`node:${threadId}`),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: at(START),
      resolvedAt: null,
    },
  }) satisfies OrchestrationV2DomainEvent;

const questionCard = (threadId: ThreadId) =>
  ({
    type: "turn-item.updated",
    id: EventId.make(`event:card:${threadId}`),
    threadId,
    occurredAt: at(START),
    payload: {
      id: TurnItemId.make(`item:card:${threadId}`),
      threadId,
      runId: null,
      nodeId: NodeId.make(`node:${threadId}`),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "waiting",
      title: null,
      startedAt: at(START),
      completedAt: null,
      updatedAt: at(START),
      type: "user_input_request",
      requestId: RuntimeRequestId.make(`request:${threadId}`),
      questions: [],
    },
  }) satisfies OrchestrationV2DomainEvent;

const write = (...events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) => sink.write({ events }));

const watchChanges = (registry: CoordinatorRegistry["Service"], includeRecordChanges = false) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<RegistryChange>();
    yield* Stream.runForEach(registry.changes, (change) =>
      change.kind === "record-changed" && !includeRecordChanges
        ? Effect.void
        : Queue.offer(queue, change),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    return queue;
  });

const personMessage = (threadId: ThreadId, at: string): RegistryChange => ({
  kind: "person-message",
  threadId,
  at,
});

const unavailable = (operation: string) =>
  new PersistenceSqlError({ operation, detail: "disk full" });

const failingCursorRead = (budget: { cursorReads: number }) =>
  Layer.effect(
    CoordinatorStore.CoordinatorStore,
    Effect.map(CoordinatorStore.CoordinatorStore, (real) => ({
      ...real,
      getCursor: ((name) =>
        budget.cursorReads-- > 0
          ? Effect.fail(unavailable("getCursor"))
          : real.getCursor(name)) as typeof real.getCursor,
    })),
  );

const failingFactWrites = (fault: { failing: boolean }) =>
  Layer.effect(
    CoordinatorStore.CoordinatorStore,
    Effect.map(CoordinatorStore.CoordinatorStore, (real) => ({
      ...real,
      putFact: ((fact) =>
        fault.failing
          ? Effect.fail(unavailable("putFact"))
          : real.putFact(fact)) as typeof real.putFact,
    })),
  );

/** Fails writes of one fact key a set number of times, optionally only when the value is not null. */
const failingFactKey = (fault: {
  times: number;
  key: string;
  unlessNull?: boolean;
  hit?: Deferred.Deferred<void>;
}) =>
  Layer.effect(
    CoordinatorStore.CoordinatorStore,
    Effect.map(CoordinatorStore.CoordinatorStore, (real) => ({
      ...real,
      putFact: ((fact) =>
        fault.times > 0 &&
        fact.factKey === fault.key &&
        !(fault.unlessNull === true && fact.value === null)
          ? Effect.suspend(() => {
              fault.times -= 1;
              return fault.hit === undefined
                ? Effect.fail(unavailable("putFact"))
                : Deferred.succeed(fault.hit, undefined).pipe(
                    Effect.andThen(Effect.fail(unavailable("putFact"))),
                  );
            })
          : real.putFact(fact)) as typeof real.putFact,
    })),
  );

const failingLatestSequence = (budget: { latestSequenceReads: number }) =>
  Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (real) => ({
      ...real,
      latestSequence: ((input) =>
        budget.latestSequenceReads-- > 0
          ? Effect.fail(new EventSink.EventSinkStreamError({}))
          : real.latestSequence(input)) as typeof real.latestSequence,
    })),
  );

const factFault = { failing: false };
// A test that ends with the fault on must not fail the next one's setup.
beforeEach(() => {
  factFault.failing = false;
});
const reportFailed = Deferred.makeUnsafe<void>();

const turnEvent = (model: string, input: number, output: number) =>
  ({
    type: "provider-turn.updated",
    id: EventId.make(`event:turn:${model}`),
    threadId: worker,
    occurredAt: at(START),
    payload: {
      id: ProviderTurnId.make(`turn:${model}`),
      providerThreadId: ProviderThreadId.make("provider-thread:worker"),
      nodeId: NodeId.make("node:worker"),
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed",
      startedAt: at(START),
      completedAt: at(START),
      model,
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: input,
        outputTokens: output,
      },
    },
  }) satisfies OrchestrationV2DomainEvent;

const spendTurn = (model: string) => turnEvent(model, 1_000, 1_000);

/** The coordinator and an overseen worker exist; the ingest is not started yet. */
const prepare = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(START));
  yield* write(threadCreated(coordinator), threadCreated(worker));
  const registry = yield* CoordinatorRegistry;
  yield* registry.setCoordinatorThread(coordinator);
  yield* setProfile;
  yield* registry.oversee({ threadId: worker, reason: "marked-by-person", createdBy: "person" });
  return registry;
});

const started = Effect.gen(function* () {
  const registry = yield* prepare;
  const changes = yield* watchChanges(registry);
  yield* registry.start();
  return { registry, changes };
});

it.effect(
  "announces a chat another environment's coordinator launched once, as it is created",
  () =>
    Effect.gen(function* () {
      const registry = yield* prepare;
      yield* registry.start();
      const changes = yield* watchChanges(registry, true);
      const launched = ThreadId.make("thread:launched-far");
      const launchedFar = (type: "thread.created" | "thread.metadata-updated") => {
        const event = threadCreated(launched, { createdBy: "agent", type });
        const launchedFrom = {
          environmentId: EnvironmentId.make("environment:far"),
          threadId: ThreadId.make("thread:far-coordinator"),
          title: "Far coordinator",
          coordinates: true,
        };
        return { ...event, payload: { ...event.payload, launchedFrom } };
      };
      yield* write(
        launchedFar("thread.created"),
        launchedFar("thread.metadata-updated"),
        userMessage(worker, "after", START),
      );

      const seen: Array<RegistryChange> = [];
      for (;;) {
        const change = yield* Queue.take(changes);
        if (change.kind === "person-message") break;
        seen.push(change);
      }
      assert.deepStrictEqual(
        seen.filter((change) => change.threadId === launched),
        [{ kind: "record-changed", threadId: launched }],
      );
    }).pipe(Effect.provide(testLayer)),
);

describe("thread records", () => {
  it.effect("publishes closure changes and keeps the oversight link through reopening", () =>
    Effect.gen(function* () {
      const registry = yield* prepare;
      yield* registry.start();
      const changes = yield* watchChanges(registry, true);
      const updatedAt = "2026-12-13T10:10:00.000Z";
      const settledAt = "2026-12-13T10:05:00.000Z";
      const archivedAt = "2026-12-13T10:08:00.000Z";
      const thread = threadCreated(worker).payload;
      const settled = { ...thread, settledOverride: "settled", settledAt: at(settledAt) } as const;
      const cases = [
        ["thread.archived", { ...thread, archivedAt: at(archivedAt) }, archivedAt],
        ["thread.settled", settled, settledAt],
        [
          "thread.pinned",
          {
            ...settled,
            pinnedAt: at(updatedAt),
            settledOverride: "active",
            settledAt: null,
            unsettledAt: at(updatedAt),
          },
          null,
        ],
        ["thread.archived", { ...settled, archivedAt: at(archivedAt) }, archivedAt],
        ["thread.unarchived", settled, settledAt],
        ["thread.unsettled", { ...thread, settledOverride: "active" }, null],
        ["thread.settled", { ...settled, settledAt: null }, updatedAt],
        [
          "thread.unsettled",
          { ...settled, settledOverride: null, settledAt: null, unsettledAt: at(updatedAt) },
          null,
        ],
        ["thread.settled", settled, settledAt],
        [
          "thread.guest-share-updated",
          { ...settled, settledOverride: null, settledAt: null },
          null,
        ],
      ] as const;

      for (const [index, [type, payload, expected]] of cases.entries()) {
        yield* write({
          type,
          id: EventId.make(`event:closure:${index}`),
          threadId: worker,
          occurredAt: at(updatedAt),
          payload: { ...payload, updatedAt: at(updatedAt) },
        });
        yield* write(userMessage(worker, `after closure ${index}`, updatedAt));
        assert.deepStrictEqual(yield* Queue.take(changes), {
          kind: "record-changed",
          threadId: worker,
        });
        assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, updatedAt));
        const records = yield* registry.records;
        assert.deepStrictEqual(
          records.map(({ threadId, settledAt, link, helper }) => ({
            threadId,
            settledAt,
            releasedAt: link.releasedAt,
            helper,
          })),
          [{ threadId: worker, settledAt: expected, releasedAt: null, helper: null }],
        );
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("publishes a deletion and drops the record without releasing the link", () =>
    Effect.gen(function* () {
      const registry = yield* prepare;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* registry.start();
      const changes = yield* watchChanges(registry, true);
      const deletedAt = "2026-12-13T10:10:00.000Z";

      yield* write({
        type: "thread.deleted",
        id: EventId.make("event:deleted"),
        threadId: worker,
        occurredAt: at(deletedAt),
        payload: { ...threadCreated(worker).payload, deletedAt: at(deletedAt) },
      });
      yield* write(userMessage(worker, "after deletion", deletedAt));

      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "record-changed",
        threadId: worker,
      });
      assert.deepStrictEqual(yield* registry.records, []);
      assert.deepStrictEqual(
        (yield* store.listLinks()).map(({ threadId, releasedAt }) => ({ threadId, releasedAt })),
        [{ threadId: worker, releasedAt: null }],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("publishes an overseen helper's run state at the start and end of a run", () =>
    Effect.gen(function* () {
      const registry = yield* prepare;
      const child = ThreadId.make("thread:helper");
      const fork = ThreadId.make("thread:fork");
      const orphan = ThreadId.make("thread:parentless-helper");
      const childCreated = threadCreated(child, { parent: worker, relationship: "subagent" });
      yield* write(
        childCreated,
        threadCreated(fork, { parent: worker, relationship: "fork" }),
        threadCreated(orphan, { relationship: "subagent" }),
      );
      for (const threadId of [child, fork, orphan]) {
        yield* registry.oversee({ threadId, reason: "marked-by-person", createdBy: "person" });
      }
      yield* registry.start();
      const changes = yield* watchChanges(registry, true);
      assert.deepStrictEqual((yield* registry.record(child)).helper, {
        parentThreadId: worker,
        running: false,
      });
      yield* write(
        runEvent("run.created", run(fork, "run:fork", 1, "running")),
        runEvent("run.created", run(orphan, "run:parentless-helper", 1, "running")),
        runEvent("run.created", run(child, "run:helper", 1, "running")),
        userMessage(worker, "after helper start", START),
      );
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "record-changed",
        threadId: child,
      });
      assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, START));
      assert.isNull((yield* registry.record(fork)).helper);
      assert.isNull((yield* registry.record(orphan)).helper);
      assert.deepStrictEqual((yield* registry.record(child)).helper, {
        parentThreadId: worker,
        running: true,
      });

      yield* write({
        ...childCreated,
        type: "thread.archived",
        id: EventId.make("event:helper-archived"),
        payload: { ...childCreated.payload, archivedAt: at(START) },
      });
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "record-changed",
        threadId: child,
      });
      assert.deepStrictEqual((yield* registry.record(child)).helper, {
        parentThreadId: worker,
        running: false,
      });
      yield* write({
        ...childCreated,
        type: "thread.unarchived",
        id: EventId.make("event:helper-unarchived"),
      });
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "record-changed",
        threadId: child,
      });
      assert.deepStrictEqual((yield* registry.record(child)).helper, {
        parentThreadId: worker,
        running: true,
      });

      yield* write(
        runEvent("run.updated", run(child, "run:helper", 1, "completed")),
        userMessage(worker, "after helper completion", START),
      );
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "record-changed",
        threadId: child,
      });
      assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, START));
      assert.deepStrictEqual((yield* registry.record(child)).helper, {
        parentThreadId: worker,
        running: false,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refreshes helper counts from active app-owned tasks and skips an unchanged fact", () =>
    Effect.gen(function* () {
      const registry = yield* prepare;
      const task = {
        id: NodeId.make("node:claude-task"),
        threadId: worker,
        runId: null,
        parentNodeId: NodeId.make("node:parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: provider,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Work on a delegated task",
        title: null,
        model: null,
        status: "running",
        result: null,
        startedAt: at(START),
        completedAt: null,
        updatedAt: at(START),
      } satisfies OrchestrationV2Subagent;
      const taskEvent = (payload: OrchestrationV2Subagent, name: string) =>
        ({
          type: "subagent.updated",
          id: EventId.make(`event:helper:${name}`),
          threadId: payload.threadId,
          occurredAt: payload.updatedAt,
          payload,
        }) satisfies OrchestrationV2DomainEvent;
      yield* write(
        taskEvent(
          {
            ...task,
            id: NodeId.make("node:codex-task"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "waiting",
          },
          "codex waiting at startup",
        ),
      );
      yield* registry.start();
      assert.deepStrictEqual((yield* registry.record(worker)).helpers.value, {
        claude: 0,
        codex: 1,
        running: ["a Codex helper"],
      });

      const changes = yield* watchChanges(registry, true);
      yield* write(taskEvent(task, "started"), userMessage(worker, "after task start", START));
      const changed = { kind: "record-changed", threadId: worker };
      assert.deepStrictEqual(yield* Queue.take(changes), changed);
      assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, START));
      const first = (yield* registry.record(worker)).helpers;
      assert.deepStrictEqual(first.value, {
        claude: 1,
        codex: 1,
        running: ["a Claude helper", "a Codex helper"],
      });

      yield* TestClock.adjust("1 second");
      const later = "2026-12-13T10:00:01.000Z";
      const inactive = ["idle", "failed", "cancelled", "interrupted"] as const;
      yield* write(
        taskEvent({ ...task, updatedAt: at(later) }, "progress"),
        taskEvent(
          { ...task, id: NodeId.make("node:native-task"), origin: "provider_native" },
          "native",
        ),
        taskEvent(
          {
            ...task,
            id: NodeId.make("node:other-provider-task"),
            driver: ProviderDriverKind.make("opencode"),
            providerInstanceId: ProviderInstanceId.make("opencode"),
          },
          "other provider",
        ),
        ...inactive.map((status) =>
          taskEvent({ ...task, id: NodeId.make(`node:${status}-task`), status }, status),
        ),
        userMessage(worker, "after unchanged helpers", later),
      );
      // Another provider's helper is not counted, but it spends, so an alert can name it.
      assert.deepStrictEqual(yield* Queue.take(changes), changed);
      assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, later));
      assert.deepStrictEqual((yield* registry.record(worker)).helpers.value, {
        claude: 1,
        codex: 1,
        running: ["a Claude helper", "a Codex helper", "a helper"],
      });

      yield* write(
        taskEvent({ ...task, status: "completed", completedAt: at(later) }, "ended"),
        userMessage(worker, "after task completion", later),
      );
      assert.deepStrictEqual(yield* Queue.take(changes), changed);
      assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, later));
      assert.deepStrictEqual((yield* registry.record(worker)).helpers.value, {
        claude: 0,
        codex: 1,
        running: ["a Codex helper", "a helper"],
      });
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("run failures and restart continuations", () => {
  it.effect("a run cut by a restart and continued within 90 s is continued, never failed", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      yield* write(
        runEvent("run.created", run(worker, "run:cut", 1, "running")),
        runEvent("run.updated", run(worker, "run:cut", 1, "interrupted")),
        userMessage(worker, "after-cut", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );

      yield* TestClock.adjust("89 seconds");
      yield* write(runEvent("run.created", run(worker, "run:continued", 2, "running", "run:cut")));
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "thread-run-continued",
        threadId: worker,
        runId: RunId.make("run:cut"),
        continuationRunId: RunId.make("run:continued"),
      });

      yield* TestClock.adjust("2 seconds");
      yield* write(userMessage(worker, "later", "2026-12-13T10:01:32.000Z"));
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:01:32.000Z"),
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a failed run with no continuation is reported failed at 90 s, not before", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      yield* write(
        runEvent("run.created", run(worker, "run:broken", 1, "running")),
        runEvent("run.updated", run(worker, "run:broken", 1, "failed")),
        userMessage(worker, "after-failure", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );

      yield* TestClock.adjust("89 seconds");
      yield* write(userMessage(worker, "at-89", "2026-12-13T10:01:29.000Z"));
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:01:29.000Z"),
      );

      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "thread-run-failed",
        threadId: worker,
        runId: RunId.make("run:broken"),
        errorClass: null,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a run whose restart chain is exhausted fails at once; a shorter chain waits", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      yield* write(
        runEvent("run.created", run(worker, "run:a1", 1, "completed")),
        runEvent("run.created", run(worker, "run:a2", 2, "completed", "run:a1")),
        runEvent("run.created", run(worker, "run:a3", 3, "running", "run:a2")),
        runEvent("run.updated", run(worker, "run:a3", 3, "interrupted", "run:a2")),
        userMessage(worker, "chain-of-two", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );

      yield* write(
        runEvent("run.created", run(worker, "run:a4", 4, "running", "run:a3")),
        runEvent("run.updated", run(worker, "run:a4", 4, "interrupted", "run:a3")),
        userMessage(worker, "chain-of-three", "2026-12-13T10:00:02.000Z"),
      );
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "thread-run-continued",
        threadId: worker,
        runId: RunId.make("run:a3"),
        continuationRunId: RunId.make("run:a4"),
      });
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "thread-run-failed",
        threadId: worker,
        runId: RunId.make("run:a4"),
        errorClass: null,
      });
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:02.000Z"),
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a failure report that failed once is still recorded and emitted when retried", () =>
    Effect.gen(function* () {
      const registry = yield* prepare;
      const changes = yield* watchChanges(registry);
      yield* registry.start();

      yield* write(
        runEvent("run.created", run(worker, "run:b1", 1, "completed")),
        runEvent("run.created", run(worker, "run:b2", 2, "completed", "run:b1")),
        runEvent("run.created", run(worker, "run:b3", 3, "running", "run:b2")),
        runEvent("run.created", run(worker, "run:b4", 4, "running", "run:b3")),
        runEvent("run.updated", run(worker, "run:b4", 4, "interrupted", "run:b3")),
      );
      yield* Deferred.await(reportFailed);
      yield* TestClock.adjust("2 seconds");
      yield* write(userMessage(worker, "after-failure", "2026-12-13T10:00:03.000Z"));

      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "thread-run-failed",
        threadId: worker,
        runId: RunId.make("run:b4"),
        errorClass: null,
      });
      assert.strictEqual((yield* registry.record(worker)).health, "failed");
    }).pipe(
      Effect.provide(
        registryLayer.pipe(
          Layer.provideMerge(
            failingFactKey({ times: 1, key: "failure", unlessNull: true, hit: reportFailed }),
          ),
          Layer.provideMerge(infra),
        ),
      ),
    ),
  );

  it.effect("a failure on a thread nobody oversees reports nothing", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      const stranger = ThreadId.make("thread:stranger");
      yield* write(
        threadCreated(stranger),
        runEvent("run.created", run(stranger, "run:stranger", 1, "running")),
        runEvent("run.updated", run(stranger, "run:stranger", 1, "failed")),
        userMessage(stranger, "stranger", "2026-12-13T10:00:01.000Z"),
      );
      yield* TestClock.adjust("91 seconds");
      yield* write(userMessage(worker, "sentinel", "2026-12-13T10:01:31.000Z"));
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:01:31.000Z"),
      );
    }).pipe(Effect.provide(testLayer)),
  );
});

it.effect("a thread is reported idle once, since its newest run ended", () =>
  Effect.gen(function* () {
    const { changes } = yield* started;
    const ended = (id: string, ordinal: number, completedAt: string) => ({
      ...run(worker, id, ordinal, "completed"),
      completedAt: at(completedAt),
    });
    const first = ended("run:first", 1, "2026-12-13T10:01:00.000Z");
    const lateUpdate = (name: string, late = first) => ({
      ...runEvent("run.updated", { ...late, checkpointId: CheckpointId.make(name) }),
      id: EventId.make(`event:late:${name}`),
    });
    yield* write(
      runEvent("run.updated", first),
      runEvent("run.updated", ended("run:second", 2, "2026-12-13T10:05:00.000Z")),
      runEvent("run.updated", {
        ...run(worker, "run:queued", 3, "cancelled"),
        startedAt: null,
        completedAt: at("2026-12-13T10:08:00.000Z"),
      }),
      lateUpdate("checkpoint:one"),
      userMessage(worker, "handled", "2026-12-13T10:05:01.000Z"),
    );
    assert.strictEqual((yield* Queue.take(changes)).kind, "person-message");
    yield* TestClock.adjust("2 minutes");
    assert.deepStrictEqual(yield* Queue.take(changes), {
      kind: "thread-idle",
      threadId: worker,
      since: "2026-12-13T10:05:00.000Z",
      early: true,
    });
    yield* TestClock.adjust("8 minutes");
    assert.deepStrictEqual(yield* Queue.take(changes), {
      kind: "thread-idle",
      threadId: worker,
      since: "2026-12-13T10:05:00.000Z",
    });

    yield* write(
      lateUpdate("checkpoint:two"),
      userMessage(worker, "handled-again", "2026-12-13T10:20:00.000Z"),
    );
    assert.strictEqual((yield* Queue.take(changes)).kind, "person-message");
    yield* TestClock.adjust("10 minutes");
    yield* write(userMessage(worker, "after", "2026-12-13T10:31:00.000Z"));
    assert.strictEqual((yield* Queue.take(changes)).kind, "person-message");

    const ahead = ended("run:ahead", 5, "2026-12-13T10:35:00.000Z");
    const held = ended("run:held", 4, "2026-12-13T10:50:00.000Z");
    for (const [name, since, ...events] of [
      ["ahead", "2026-12-13T10:35:00.000Z", runEvent("run.updated", ahead)],
      [
        "held",
        "2026-12-13T10:50:00.000Z",
        runEvent("run.updated", held),
        lateUpdate("checkpoint:three", ahead),
      ],
    ] as const) {
      yield* write(...events, userMessage(worker, name, since));
      assert.strictEqual((yield* Queue.take(changes)).kind, "person-message");
      yield* TestClock.adjust("10 minutes");
      yield* write(userMessage(worker, `${name}-after`, since));
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "thread-idle",
        threadId: worker,
        since,
        early: true,
      });
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "thread-idle",
        threadId: worker,
        since,
      });
      assert.strictEqual((yield* Queue.take(changes)).kind, "person-message");
    }
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a command left running holds back the idle line only while the thread awaits it", () =>
  Effect.gen(function* () {
    const { changes } = yield* started;
    const driverKind = ProviderDriverKind.make("claudeAgent");
    const stopped = (ordinal: number, end: string, wait: { readonly awaited?: true }) =>
      write(
        {
          type: "provider-thread.updated",
          id: EventId.make(`event:provider-thread:${ordinal}`),
          threadId: worker,
          driver: driverKind,
          providerInstanceId: provider,
          occurredAt: at(end),
          payload: {
            id: ProviderThreadId.make("provider-thread:worker"),
            driver: driverKind,
            providerInstanceId: provider,
            providerSessionId: null,
            appThreadId: worker,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: at(START),
            updatedAt: at(end),
            pendingBackgroundTasks: [{ kind: "command", taskId: "task:command", ...wait }],
          },
        },
        runEvent("run.updated", {
          ...run(worker, `run:${ordinal}`, ordinal, "completed"),
          completedAt: at(end),
        }),
        userMessage(worker, `handled-${ordinal}`, end),
      );

    yield* stopped(1, "2026-12-13T10:01:00.000Z", { awaited: true });
    assert.strictEqual((yield* Queue.take(changes)).kind, "person-message");
    yield* TestClock.adjust("10 minutes");
    yield* stopped(2, "2026-12-13T10:15:00.000Z", {});
    assert.strictEqual((yield* Queue.take(changes)).kind, "person-message");
    yield* TestClock.adjust("10 minutes");
    yield* write(userMessage(worker, "after", "2026-12-13T10:26:00.000Z"));
    assert.deepStrictEqual(yield* Queue.take(changes), {
      kind: "thread-idle",
      threadId: worker,
      since: "2026-12-13T10:15:00.000Z",
      early: true,
    });
    assert.deepStrictEqual(yield* Queue.take(changes), {
      kind: "thread-idle",
      threadId: worker,
      since: "2026-12-13T10:15:00.000Z",
    });
  }).pipe(Effect.provide(testLayer)),
);

describe("failures of children of overseen threads", () => {
  it.effect("a failed child of an overseen thread is reported failed at 90 s", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      const child = ThreadId.make("thread:child");
      yield* write(
        threadCreated(child, { parent: worker }),
        runEvent("run.created", run(child, "run:child", 1, "running")),
        runEvent("run.updated", run(child, "run:child", 1, "failed")),
        userMessage(worker, "after-failure", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );

      yield* TestClock.adjust("89 seconds");
      yield* write(userMessage(worker, "at-89", "2026-12-13T10:01:29.000Z"));
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:01:29.000Z"),
      );

      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "thread-run-failed",
        threadId: child,
        runId: RunId.make("run:child"),
        errorClass: null,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a failed child of a thread nobody oversees reports nothing", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      const stranger = ThreadId.make("thread:stranger");
      const strangerChild = ThreadId.make("thread:stranger-child");
      yield* write(
        threadCreated(stranger),
        threadCreated(strangerChild, { parent: stranger }),
        runEvent("run.created", run(strangerChild, "run:stranger-child", 1, "running")),
        runEvent("run.updated", run(strangerChild, "run:stranger-child", 1, "failed")),
        userMessage(worker, "after-failure", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );
      yield* TestClock.adjust("91 seconds");
      yield* write(userMessage(worker, "sentinel", "2026-12-13T10:01:31.000Z"));
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:01:31.000Z"),
      );
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("cursor", () => {
  it.effect("a restart resumes from the saved cursor and processes each later event once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(START));
      yield* write(threadCreated(coordinator), threadCreated(worker));
      const startIngest = (firstStart: boolean) =>
        Effect.gen(function* () {
          const context = yield* Layer.build(registryLayer);
          const registry = Context.get(context, CoordinatorRegistry);
          if (firstStart) {
            yield* registry.setCoordinatorThread(coordinator);
            yield* registry.oversee({
              threadId: worker,
              reason: "marked-by-person",
              createdBy: "person",
            });
          }
          const changes = yield* watchChanges(registry);
          yield* registry.start();
          return changes;
        });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const changes = yield* startIngest(true);
          yield* write(
            userMessage(worker, "m1", "2026-12-13T10:00:01.000Z"),
            userMessage(worker, "m2", "2026-12-13T10:00:02.000Z"),
          );
          assert.deepStrictEqual(yield* Queue.takeN(changes, 2), [
            personMessage(worker, "2026-12-13T10:00:01.000Z"),
            personMessage(worker, "2026-12-13T10:00:02.000Z"),
          ]);
        }),
      );

      yield* write(userMessage(worker, "m3", "2026-12-13T10:00:03.000Z"));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const changes = yield* startIngest(false);
          yield* write(userMessage(worker, "m4", "2026-12-13T10:00:04.000Z"));
          assert.deepStrictEqual(yield* Queue.takeN(changes, 2), [
            personMessage(worker, "2026-12-13T10:00:03.000Z"),
            personMessage(worker, "2026-12-13T10:00:04.000Z"),
          ]);
        }),
      );
    }).pipe(Effect.provide(infra)),
  );

  it.effect("a first start skips history and seeds links from the thread projection", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(START));
      const launched = ThreadId.make("thread:launched-earlier");
      yield* write(
        threadCreated(coordinator),
        threadCreated(worker),
        threadCreated(launched, { parent: coordinator, createdBy: "agent" }),
        userMessage(worker, "history", "2026-12-13T09:59:00.000Z"),
      );
      const registry = yield* CoordinatorRegistry;
      yield* registry.setCoordinatorThread(coordinator);
      yield* setProfile;
      yield* registry.oversee({
        threadId: worker,
        reason: "marked-by-person",
        createdBy: "person",
      });
      const changes = yield* watchChanges(registry);
      yield* registry.start();

      yield* write(userMessage(worker, "live", "2026-12-13T10:00:01.000Z"));
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );
      const seeded = (yield* registry.records).find((record) => record.threadId === launched);
      assert.deepStrictEqual(seeded?.link, {
        threadId: launched,
        overseerThreadId: coordinator,
        reason: "launched-by-coordinator",
        createdAt: START,
        createdBy: "auto",
        releasedAt: null,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a failed cursor read keeps the saved cursor and retries instead of re-seeding", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(START));
      yield* write(threadCreated(coordinator), threadCreated(worker));
      const failures = { cursorReads: 0 };
      const startIngest = (firstStart: boolean) =>
        Effect.gen(function* () {
          const context = yield* Layer.build(
            registryLayer.pipe(Layer.provideMerge(failingCursorRead(failures))),
          );
          const registry = Context.get(context, CoordinatorRegistry);
          if (firstStart) {
            yield* registry.setCoordinatorThread(coordinator);
            yield* registry.oversee({
              threadId: worker,
              reason: "marked-by-person",
              createdBy: "person",
            });
          }
          const changes = yield* watchChanges(registry);
          yield* registry.start();
          return { registry, changes };
        });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { changes } = yield* startIngest(true);
          yield* write(userMessage(worker, "m1", "2026-12-13T10:00:01.000Z"));
          yield* Queue.take(changes);
          yield* TestClock.adjust("2 seconds");
        }),
      );
      yield* write(userMessage(worker, "m2", "2026-12-13T10:00:02.000Z"));

      failures.cursorReads = 1;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { registry, changes } = yield* startIngest(false);
          assert.strictEqual((yield* registry.sourceHealth).state, "failed");
          yield* TestClock.adjust("30 seconds");
          yield* write(userMessage(worker, "m3", "2026-12-13T10:00:33.000Z"));
          assert.deepStrictEqual(yield* Queue.takeN(changes, 2), [
            personMessage(worker, "2026-12-13T10:00:02.000Z"),
            personMessage(worker, "2026-12-13T10:00:33.000Z"),
          ]);
          assert.strictEqual((yield* registry.sourceHealth).state, "live");
        }),
      );
    }).pipe(Effect.provide(infra)),
  );

  it.effect("a failed read of the latest sequence is retried, not taken as an empty log", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(START));
      yield* write(
        threadCreated(coordinator),
        threadCreated(worker),
        userMessage(worker, "history", "2026-12-13T09:59:00.000Z"),
      );
      const failures = { latestSequenceReads: 1 };
      const context = yield* Layer.build(
        registryLayer.pipe(Layer.provideMerge(failingLatestSequence(failures))),
      );
      const registry = Context.get(context, CoordinatorRegistry);
      yield* registry.setCoordinatorThread(coordinator);
      yield* setProfile;
      yield* registry.oversee({
        threadId: worker,
        reason: "marked-by-person",
        createdBy: "person",
      });
      const changes = yield* watchChanges(registry);
      yield* registry.start();
      assert.strictEqual((yield* registry.sourceHealth).state, "failed");

      yield* TestClock.adjust("30 seconds");
      yield* write(userMessage(worker, "live", "2026-12-13T10:00:31.000Z"));
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:31.000Z"),
      );
    }).pipe(Effect.provide(infra)),
  );
});

describe("an event the handlers cannot process", () => {
  it.effect("stays unprocessed, with the cursor before it, until the fault clears", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const registry = yield* prepare;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const changes = yield* watchChanges(registry);
      yield* registry.start();
      const before = yield* sink.latestSequence();
      factFault.failing = true;

      yield* write(
        userInputRequest(worker),
        questionCard(worker),
        userMessage(worker, "after", "2026-12-13T10:00:01.000Z"),
      );
      yield* TestClock.adjust("5 seconds");

      const health = yield* registry.sourceHealth;
      assert.strictEqual(health.state, "failed");
      assert.include(health.detail ?? "", `event ${before + 1}`);
      assert.strictEqual(yield* Queue.size(changes), 0);
      assert.deepStrictEqual(yield* store.getCursor("domain-events"), Option.some(before));

      factFault.failing = false;
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Queue.takeN(changes, 2), [
        {
          kind: "thread-needs-input",
          threadId: worker,
          requestId: RuntimeRequestId.make(`request:${worker}`),
        },
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      ]);
    }).pipe(
      Effect.provide(
        registryLayer.pipe(
          Layer.provideMerge(failingFactWrites(factFault)),
          Layer.provideMerge(infra),
        ),
      ),
    ),
  );
});

describe("an event that always fails", () => {
  const FAILURE_CYCLE = "32 seconds";

  it.effect("is dead-lettered after five failures, and the next event is processed", () =>
    Effect.gen(function* () {
      factFault.failing = false;
      const sink = yield* EventSink.EventSinkV2;
      const registry = yield* prepare;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const changes = yield* watchChanges(registry);
      yield* registry.start();
      const before = yield* sink.latestSequence();
      factFault.failing = true;

      yield* write(
        userInputRequest(worker),
        userMessage(worker, "after", "2026-12-13T10:00:01.000Z"),
      );
      for (let cycle = 0; cycle < 4; cycle++) {
        yield* TestClock.adjust(FAILURE_CYCLE);
        assert.strictEqual(yield* Queue.size(changes), 0, `skipped after ${cycle + 1} failures`);
        assert.deepStrictEqual(yield* store.listRecords({ kind: "dead-letter", limit: 10 }), []);
      }
      yield* TestClock.adjust(FAILURE_CYCLE);

      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );
      const [letter, ...others] = yield* store.listRecords({ kind: "dead-letter", limit: 10 });
      assert.strictEqual(others.length, 0);
      assert.strictEqual(letter?.status, "unread");
      assert.strictEqual(letter?.body.sequence, before + 1);
      assert.strictEqual(letter?.body.type, "runtime-request.updated");
      assert.include(letter?.body.cause ?? "", "putFact");
    }).pipe(
      Effect.provide(
        registryLayer.pipe(
          Layer.provideMerge(failingFactWrites(factFault)),
          Layer.provideMerge(infra),
        ),
      ),
    ),
  );

  it.effect("leaves the source live, so a later fact on an overseen thread reads as known", () =>
    Effect.gen(function* () {
      factFault.failing = false;
      const registry = yield* prepare;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const changes = yield* watchChanges(registry);
      yield* registry.start();
      factFault.failing = true;
      yield* write(
        userInputRequest(worker),
        userMessage(worker, "after", "2026-12-13T10:00:01.000Z"),
      );
      for (let cycle = 0; cycle < 5; cycle++) yield* TestClock.adjust(FAILURE_CYCLE);
      yield* Queue.take(changes);
      factFault.failing = false;
      assert.strictEqual(
        (yield* store.listRecords({ kind: "dead-letter", status: "unread", limit: 10 })).length,
        1,
      );

      yield* write(pullRequestEvent(worker, pullRequestLink("open")));
      yield* Queue.take(changes);
      yield* TestClock.adjust("31 seconds");

      assert.strictEqual((yield* registry.sourceHealth).state, "live");
      assert.strictEqual((yield* registry.record(worker)).pullRequests.value?.length, 1);
    }).pipe(
      Effect.provide(
        registryLayer.pipe(
          Layer.provideMerge(failingFactWrites(factFault)),
          Layer.provideMerge(infra),
        ),
      ),
    ),
  );

  it.effect("a failing spend recomputation never holds up the log", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      const registry = yield* prepare;
      const changes = yield* watchChanges(registry);
      yield* registry.start();

      yield* write(
        spendTurn("model-a"),
        userMessage(worker, "after-spend", "2026-12-13T10:00:01.000Z"),
      );

      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(yield* store.listRecords({ kind: "dead-letter", limit: 10 }), []);
    }).pipe(
      Effect.provide(
        registryLayer.pipe(
          Layer.provideMerge(failingFactKey({ times: Number.POSITIVE_INFINITY, key: "spend" })),
          Layer.provideMerge(infra),
        ),
      ),
    ),
  );
});

const usageLimitItem = (threadId: ThreadId, runId: RunId, nodeId: NodeId) =>
  ({
    type: "turn-item.updated",
    id: EventId.make(`event:limit:${runId}`),
    threadId,
    occurredAt: at(START),
    payload: {
      id: TurnItemId.make(`item:limit:${runId}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "failed",
      title: "Usage limit reached",
      startedAt: at(START),
      completedAt: at(START),
      updatedAt: at(START),
      type: "error",
      failure: {
        class: "usage_limit",
        message: "Plan limit reached.",
        resetAt: "2026-12-14T10:00:00.000Z",
        code: null,
        retryable: null,
      },
    },
  }) satisfies OrchestrationV2DomainEvent;

describe("recording a run failure", () => {
  it.effect("a new run ends the wait for a usage limit", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      const root = NodeId.make("node:limited");
      const limited = { ...run(worker, "run:limited", 1, "failed"), rootNodeId: root };
      yield* write(
        runEvent("run.created", { ...limited, status: "running" }),
        usageLimitItem(worker, limited.id, root),
        runEvent("run.updated", limited),
        userMessage(worker, "after-limit", "2026-12-13T10:00:01.000Z"),
      );
      yield* Queue.take(changes);
      yield* TestClock.adjust("91 seconds");
      yield* Queue.take(changes);
      const wait = Effect.map(registry.record(worker), (record) => record.waitingOn.value?.kind);
      assert.strictEqual(yield* wait, "usage-limit");
      yield* write(
        runEvent("run.created", run(worker, "run:next", 2, "running")),
        userMessage(worker, "sentinel", "2026-12-13T10:01:31.000Z"),
      );
      yield* Queue.take(changes);
      assert.isUndefined(yield* wait);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps nothing of it when the usage-limit wait cannot be written", () =>
    Effect.gen(function* () {
      const registry = yield* prepare;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const changes = yield* watchChanges(registry);
      yield* registry.start();
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const root = NodeId.make("node:limited");
      const limited = { ...run(worker, "run:limited", 1, "failed"), rootNodeId: root };

      yield* write(
        runEvent("run.created", { ...limited, status: "running" }),
        usageLimitItem(worker, limited.id, root),
        runEvent("run.updated", limited),
        userMessage(worker, "after-limit", "2026-12-13T10:00:01.000Z"),
      );
      yield* Queue.take(changes);
      yield* TestClock.adjust("91 seconds");
      yield* write(userMessage(worker, "sentinel", "2026-12-13T10:01:31.000Z"));
      yield* Queue.take(changes);

      assert.strictEqual(
        (yield* projections.getThreadShell(worker))?.lastErrorClass,
        "usage_limit",
      );
      const keys = (yield* store.getFacts(worker)).map((row) => row.factKey);
      assert.notInclude(keys, "failure");
      assert.notInclude(keys, "waitingOn");
    }).pipe(
      Effect.provide(
        registryLayer.pipe(
          Layer.provideMerge(failingFactKey({ times: Number.POSITIVE_INFINITY, key: "waitingOn" })),
          Layer.provideMerge(infra),
        ),
      ),
    ),
  );
});

describe("automatic oversight", () => {
  it.effect("a thread created with the coordinator as lineage parent becomes overseen", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      const child = ThreadId.make("thread:child");
      yield* TestClock.adjust("5 seconds");
      yield* write(
        threadCreated(child, { parent: coordinator, createdBy: "agent" }),
        userMessage(child, "to-child", "2026-12-13T10:00:06.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(child, "2026-12-13T10:00:06.000Z"),
      );
      const record = yield* registry.record(child);
      assert.deepStrictEqual(record.link, {
        threadId: child,
        overseerThreadId: coordinator,
        reason: "launched-by-coordinator",
        createdAt: "2026-12-13T10:00:05.000Z",
        createdBy: "auto",
        releasedAt: null,
      });
      assert.deepStrictEqual(record.provider.value, {
        providerKind: "claudeAgent",
        model: "claude-opus-5-5",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("oversees a thread the coordinator launched on its own, but not what that starts", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      const launched = ThreadId.make("thread:launched");
      const helper = ThreadId.make("thread:helper");
      const second = ThreadId.make("thread:second");
      yield* write(
        threadCreated(launched, { launchedFrom: coordinator, createdBy: "agent" }),
        threadCreated(helper, { parent: launched, createdBy: "agent" }),
        threadCreated(second, { launchedFrom: launched, createdBy: "agent" }),
        userMessage(worker, "sentinel", "2026-12-13T10:00:03.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:03.000Z"),
      );
      assert.strictEqual((yield* registry.record(launched)).link.reason, "launched-by-coordinator");
      const linked = (yield* registry.records).map((record) => record.threadId);
      assert.isFalse(linked.includes(helper));
      assert.isFalse(linked.includes(second));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "a launched thread keeps its first folder, and starts nothing overseen after a restart",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(START));
        yield* write(threadCreated(coordinator), threadCreated(worker));
        const store = yield* CoordinatorStore.CoordinatorStore;
        const launched = ThreadId.make("thread:launched");
        const helper = ThreadId.make("thread:helper");
        const inFolder = (worktreePath: string) => {
          const event = threadCreated(launched, {
            launchedFrom: coordinator,
            createdBy: "agent",
            worktreePath,
            type: "thread.metadata-updated",
          });
          return { ...event, id: EventId.make(`${event.id}:${worktreePath}`) };
        };
        const linkedAfter = (...steps: ReadonlyArray<OrchestrationV2DomainEvent>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const registry = Context.get(yield* Layer.build(registryLayer), CoordinatorRegistry);
              if ((yield* registry.coordinatorThreadId) === null) {
                yield* registry.setCoordinatorThread(coordinator);
                yield* setProfile;
                yield* registry.oversee({
                  threadId: worker,
                  reason: "marked-by-person",
                  createdBy: "person",
                });
              }
              const changes = yield* watchChanges(registry);
              yield* registry.start();
              for (const step of steps) {
                const sentinel = userMessage(
                  worker,
                  `after-${step.id}`,
                  "2026-12-13T10:00:03.000Z",
                );
                yield* write(step, sentinel);
                assert.deepStrictEqual(
                  yield* Queue.take(changes),
                  personMessage(worker, "2026-12-13T10:00:03.000Z"),
                );
              }
              return (yield* registry.records).map((record) => record.threadId);
            }),
          );

        yield* linkedAfter(
          threadCreated(launched, { launchedFrom: coordinator, createdBy: "agent" }),
          inFolder("/work/launched"),
          inFolder("/work/elsewhere"),
        );
        const link = (yield* store.listLinks()).find(({ threadId }) => threadId === launched);
        assert.strictEqual(link?.workdir, "/work/launched");

        const linked = yield* linkedAfter(
          threadCreated(helper, { parent: launched, createdBy: "agent" }),
        );
        assert.include(linked, launched);
        assert.notInclude(linked, helper);
      }).pipe(Effect.provide(infraWithDirectory)),
  );

  it.effect("a person's fork and a thread older than the coordinator are not overseen", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      const fork = ThreadId.make("thread:fork");
      const older = ThreadId.make("thread:older");
      yield* write(
        threadCreated(fork, { parent: coordinator, createdBy: "user" }),
        threadCreated(older, {
          parent: coordinator,
          createdBy: "agent",
          createdAt: "2026-12-13T09:00:00.000Z",
        }),
        userMessage(worker, "sentinel", "2026-12-13T10:00:03.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:03.000Z"),
      );
      const linked = (yield* registry.records).map((record) => record.threadId);
      assert.isFalse(linked.includes(fork));
      assert.isFalse(linked.includes(older));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a thread that runs dp wave run becomes overseen as a dispatch driver", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      const driver = ThreadId.make("thread:driver");
      yield* write(
        threadCreated(driver),
        commandItem(driver, "cd /work/rucode && dp wave run --part coord-core"),
        userMessage(driver, "to-driver", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(driver, "2026-12-13T10:00:01.000Z"),
      );
      assert.strictEqual((yield* registry.record(driver)).link.reason, "dispatch-driver");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("Chief is never overseen, whatever it runs", () => {
    const chief = ThreadId.make("thread:chief");
    return Effect.gen(function* () {
      const { registry, changes } = yield* started;
      yield* write(
        threadCreated(chief),
        commandItem(chief, "dp wave run --part coord-core"),
        userMessage(worker, "sentinel", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );
      assert.isFalse((yield* registry.records).some((record) => record.threadId === chief));
    }).pipe(
      Effect.provide(
        testLayer.pipe(Layer.provide(ServerSettings.layerTest({ chiefThreadId: chief }))),
      ),
    );
  });

  it.effect("a released thread is not overseen again automatically, only by the person", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      const child = ThreadId.make("thread:child");
      yield* write(
        threadCreated(child, { parent: coordinator, createdBy: "agent" }),
        userMessage(child, "first", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(child, "2026-12-13T10:00:01.000Z"),
      );

      yield* registry.release(child);
      yield* write(
        threadCreated(child, {
          parent: coordinator,
          createdBy: "agent",
          type: "thread.metadata-updated",
        }),
        commandItem(child, "dp wave gate"),
        userMessage(child, "ignored", "2026-12-13T10:00:02.000Z"),
        userMessage(worker, "sentinel", "2026-12-13T10:00:03.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:03.000Z"),
      );
      assert.isFalse((yield* registry.records).some((record) => record.threadId === child));

      const relinked = yield* registry.oversee({
        threadId: child,
        reason: "marked-by-person",
        createdBy: "person",
      });
      assert.strictEqual(relinked.releasedAt, null);
      assert.strictEqual((yield* registry.record(child)).link.reason, "marked-by-person");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("thread facts from events", () => {
  it.effect(
    "a pending question on an overseen thread is reported once and waits on the person",
    () =>
      Effect.gen(function* () {
        const { registry, changes } = yield* started;
        // Claude publishes the request first; the question's words arrive with the card.
        yield* write(
          userInputRequest(worker),
          userMessage(worker, "between", "2026-12-13T10:00:01.000Z"),
        );
        assert.deepStrictEqual(
          yield* Queue.take(changes),
          personMessage(worker, "2026-12-13T10:00:01.000Z"),
        );
        yield* write(questionCard(worker));
        assert.deepStrictEqual(yield* Queue.take(changes), {
          kind: "thread-needs-input",
          threadId: worker,
          requestId: RuntimeRequestId.make(`request:${worker}`),
        });
        const waiting = (yield* registry.record(worker)).waitingOn.value;
        assert.strictEqual(waiting?.kind, "person");
        assert.strictEqual(waiting?.since, START);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a card published before its request still leaves the thread waiting", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      yield* write(
        questionCard(worker),
        userInputRequest(worker),
        userMessage(worker, "after", "2026-12-13T10:00:01.000Z"),
      );
      assert.deepStrictEqual(yield* Queue.takeN(changes, 2), [
        {
          kind: "thread-needs-input",
          threadId: worker,
          requestId: RuntimeRequestId.make(`request:${worker}`),
        },
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      ]);
      assert.strictEqual((yield* registry.record(worker)).waitingOn.value?.kind, "person");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a question in the final message of a thread it runs is reported once per run", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      const asks = (name: string, overseer: ThreadId | null, runs: ReadonlyArray<string>) => {
        const event = threadCreated(worker, { type: "thread.metadata-updated" });
        return write({
          ...event,
          id: EventId.make(`event:asks:${name}`),
          payload: {
            ...event.payload,
            overseenByThreadId: overseer,
            openQuestions: runs.map((runId) => ({
              key: `key-${runId}`,
              ...(runId === "run-2" ? { messageId: MessageId.make("message:ask") } : {}),
              text: `Question of ${runId}?`,
              summary: `Question of ${runId}?`,
              kind: "needs-your-call" as const,
              firstAskedAt: at(START),
              runId: RunId.make(runId),
            })),
          },
        });
      };
      yield* write(
        ...["run-0", "run-1", "run-2"].map((id, ordinal) =>
          runEvent("run.created", run(worker, id, ordinal + 1, "running")),
        ),
        runEvent("run.created", run(coordinator, "run-other", 1, "running")),
      );
      const reply = userMessage(worker, "ask", START, {
        // An earlier question that begins with this one's words must not stand in for it.
        text: "Done.\n\n**Just confirm — 1. Question of run-2? Or not?**\n**Needs your call — 2. Question of run-2?**\nBoth ship.\n- Keep it (my pick)\n- Drop it",
      });
      yield* write({
        ...reply,
        payload: { ...reply.payload, role: "assistant", createdBy: "agent" },
      });
      yield* asks("unmarked", null, ["run-0"]);
      yield* asks("copied from another thread", coordinator, ["run-other"]);
      yield* asks("first", coordinator, ["run-1"]);
      yield* asks("unchanged", coordinator, ["run-1"]);
      yield* asks("second", coordinator, ["run-1", "run-2"]);
      assert.deepStrictEqual(yield* Queue.takeN(changes, 2), [
        {
          kind: "thread-needs-input",
          threadId: worker,
          asked: { runId: RunId.make("run-1"), text: "Question of run-1?" },
        },
        {
          kind: "thread-needs-input",
          threadId: worker,
          asked: {
            runId: RunId.make("run-2"),
            text: "Question of run-2?",
            full: "Question of run-2?\nBoth ship.\nOption A: Keep it (my pick)\nOption B: Drop it",
          },
        },
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("tells when the person writes to the coordinator, but not when an agent does", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      yield* write(
        userMessage(coordinator, "wake", "2026-12-13T10:00:01.000Z", { createdBy: "agent" }),
        userMessage(coordinator, "ask", "2026-12-13T10:00:02.000Z"),
        userMessage(worker, "end", "2026-12-13T10:00:03.000Z"),
      );
      assert.deepStrictEqual(yield* Queue.takeN(changes, 2), [
        { kind: "coordinator-addressed", threadId: coordinator },
        personMessage(worker, "2026-12-13T10:00:03.000Z"),
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("an agent's message is not a person message", () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      yield* write(
        userMessage(worker, "agent-wake", "2026-12-13T10:00:01.000Z", { createdBy: "agent" }),
        userMessage(worker, "person", "2026-12-13T10:00:02.000Z"),
      );
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:02.000Z"),
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a done report is a claim until a merged pull request, then it is the stage", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      yield* registry.reportStatus(worker, {
        stage: "in-review",
        update: "review open",
        needs: "nothing",
      });
      const early = yield* registry.reportStatus(worker, {
        stage: "done",
        update: "finished",
        needs: "nothing",
      });
      assert.strictEqual(early.stageIgnored, "done-needs-evidence");
      assert.strictEqual((yield* registry.record(worker)).stage.value?.stage, "in-review");
      const reported = { kind: "status-reported", threadId: worker, needs: "nothing" } as const;
      assert.deepStrictEqual(yield* Queue.takeN(changes, 2), [reported, reported]);

      yield* write(pullRequestEvent(worker, pullRequestLink("merged")));
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "pull-request-state",
        threadId: worker,
        repository: "github.com/mayberuk/rucode",
        number: 12,
        state: "merged",
      });
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind: "pull-request-checks",
        threadId: worker,
        number: 12,
        repository: "github.com/mayberuk/rucode",
        checks: "unknown",
      });
      const merged = yield* registry.reportStatus(worker, {
        stage: "done",
        update: "finished",
        needs: "nothing",
      });
      assert.strictEqual(merged.stageIgnored, null);
      const record = yield* registry.record(worker);
      assert.deepStrictEqual(record.stage.value, {
        stage: "done",
        step: null,
        stageSource: "status-tool",
      });
      assert.strictEqual(record.stageClaim, null);
      assert.deepStrictEqual(record.pullRequests.value, [
        {
          number: 12,
          title: "Coordinator registry",
          repository: "github.com/mayberuk/rucode",
          state: "merged",
          mergedAt: "2026-12-12T11:11:11.000Z",
          checks: "unknown",
          linkedAt: START,
          url: "https://github.com/mayberuk/rucode/pull/12",
        },
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("rucode-events source health", () => {
  it.effect("a source that falls behind for 120 s turns silent and its facts unknown", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      yield* write(userMessage(worker, "subscribed", "2026-12-13T10:00:01.000Z"));
      assert.deepStrictEqual(
        yield* Queue.take(changes),
        personMessage(worker, "2026-12-13T10:00:01.000Z"),
      );
      // Appending past the sink publishes nothing live, so the ingest stays behind.
      const eventStore = yield* EventStore.EventStoreV2;
      yield* eventStore.append({ events: [threadCreated(ThreadId.make("thread:unseen"))] });

      // The 30 s check still sees the message as progress; nothing moves after it.
      yield* TestClock.adjust("120 seconds");
      assert.strictEqual((yield* registry.sourceHealth).state, "live");
      const live = yield* registry.record(worker);
      assert.deepStrictEqual(live.provider.value, {
        providerKind: "claudeAgent",
        model: "claude-opus-5-5",
      });
      assert.deepStrictEqual(live.helpers.value, { claude: 0, codex: 0 });
      assert.deepStrictEqual(live.pullRequests.value, []);

      yield* TestClock.adjust("30 seconds");
      const health = yield* registry.sourceHealth;
      assert.strictEqual(health.source, "rucode-events");
      assert.strictEqual(health.state, "silent");
      assert.strictEqual(health.lastHeardAt, "2026-12-13T10:00:30.000Z");
      assert.strictEqual(health.budgetSeconds, 120);
      assert.isString(health.detail);

      const silent = yield* registry.record(worker);
      const now = yield* DateTime.nowAsDate;
      const assertUnknown = (fact: Fact<unknown>) => {
        assert.strictEqual(fact.value, null);
        assert.strictEqual(fact.source, "rucode-events");
        assert.deepStrictEqual(readFact(fact, [health], now), { kind: "unknown", since: START });
      };
      assertUnknown(silent.provider);
      assertUnknown(silent.helpers);
      assertUnknown(silent.pullRequests);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a stream that errors marks the source failed and its facts unknown", () =>
    Effect.gen(function* () {
      const registry = yield* prepare;
      yield* registry.start();
      yield* TestClock.adjust("30 seconds");

      const health = yield* registry.sourceHealth;
      assert.strictEqual(health.state, "failed");
      assert.isString(health.detail);
      const record = yield* registry.record(worker);
      assert.strictEqual(record.provider.value, null);
      assert.strictEqual(record.helpers.value, null);
      assert.strictEqual(record.pullRequests.value, null);
    }).pipe(
      Effect.provide(
        registryLayer.pipe(
          Layer.provideMerge(
            Layer.effect(
              EventSink.EventSinkV2,
              Effect.map(EventSink.EventSinkV2, (sink) => ({
                ...sink,
                stream: () => Stream.fail(new EventSink.EventSinkStreamError({ afterSequence: 0 })),
              })),
            ).pipe(Layer.provideMerge(infra)),
          ),
        ),
      ),
    ),
  );
});

describe("thread spend", () => {
  it.effect("prices a finished provider turn of an overseen thread through the usage service", () =>
    Effect.gen(function* () {
      const { registry, changes } = yield* started;
      const turn = turnEvent("model-a", 1_000_000, 200_000);
      yield* write(
        {
          ...turn,
          payload: {
            ...turn.payload,
            tokenUsage: { usedTokens: 250000, updatedAt: START },
          },
        },
        userMessage(worker, "sentinel", "2026-12-13T10:00:01.000Z"),
      );
      yield* Queue.take(changes);

      const spend = (yield* registry.record(worker)).spend.value;
      const rate = TEST_RATES["model-a"];
      assert.isNotNull(spend);
      assert.closeTo(
        spend?.usd ?? -1,
        1 * rate.inputCostPerMillionTokens + 0.2 * rate.outputCostPerMillionTokens,
        1e-9,
      );
      assert.strictEqual(spend?.unpricedTurns, 0);
    }).pipe(Effect.provide(testLayer)),
  );
});

it.effect.each(["merged", "closed"] as const)(
  "emits %s only on transition for link updates",
  (state) =>
    Effect.gen(function* () {
      const { changes, registry } = yield* started;
      const terminal = pullRequestEvent(worker, pullRequestLink(state));
      yield* write(
        pullRequestEvent(worker, pullRequestLink("open")),
        terminal,
        { ...terminal, id: EventId.make("duplicate") },
        userMessage(worker, "done", START),
      );
      const checks = {
        kind: "pull-request-checks",
        threadId: worker,
        repository: "github.com/mayberuk/rucode",
        number: 12,
        checks: "unknown",
      };
      assert.deepStrictEqual(yield* Queue.takeN(changes, 5), [
        checks,
        {
          kind: "pull-request-state",
          threadId: worker,
          repository: "github.com/mayberuk/rucode",
          number: 12,
          state,
        },
        checks,
        checks,
        personMessage(worker, START),
      ]);
      assert.deepStrictEqual((yield* registry.record(worker)).pullRequests.value, [
        {
          number: 12,
          repository: "github.com/mayberuk/rucode",
          title: "Coordinator registry",
          checks: "unknown",
          state,
          mergedAt: state === "merged" ? "2026-12-12T11:11:11.000Z" : null,
          linkedAt: START,
          url: "https://github.com/mayberuk/rucode/pull/12",
        },
      ]);
    }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "reports both terminal transitions from a sync, ignoring open, dismissed and unchanged links",
  () =>
    Effect.gen(function* () {
      const { changes } = yield* started;
      const sync = {
        ...threadCreated(worker, {
          pullRequests: [
            pullRequestLink("merged"),
            { ...pullRequestLink("closed"), repository: "another/repo" },
            { ...pullRequestLink("open"), number: 19 },
            { ...pullRequestLink("merged"), number: 20, source: "stack-dismissed" },
          ],
        }),
        id: EventId.make("sync"),
        type: "thread.pull-request-synced" as const,
      };
      yield* write(
        sync,
        { ...sync, id: EventId.make("duplicate") },
        userMessage(worker, "done", START),
      );
      assert.deepStrictEqual(yield* Queue.takeN(changes, 3), [
        {
          kind: "pull-request-state",
          threadId: worker,
          repository: "github.com/mayberuk/rucode",
          number: 12,
          state: "merged",
        },
        {
          kind: "pull-request-state",
          threadId: worker,
          repository: "github.com/another/repo",
          number: 12,
          state: "closed",
        },
        personMessage(worker, START),
      ]);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("reports live coordinator usage independently of final spend", () =>
  Effect.gen(function* () {
    const { changes } = yield* started;
    const base = spendTurn("live");
    const { turnTokenUsage: _, ...payload } = base.payload;
    const expires = "2026-12-13T11:00:00.000Z";
    yield* write({
      ...base,
      threadId: coordinator,
      payload: {
        ...payload,
        status: "running",
        completedAt: null,
        tokenUsage: {
          usedTokens: 150000,
          autoCompactThreshold: 270000,
          maxTokens: 300000,
          promptCacheExpiresAt: expires,
          updatedAt: START,
        },
      },
    });
    assert.deepStrictEqual(yield* Queue.take(changes), {
      kind: "coordinator-context",
      threadId: coordinator,
      usedTokens: 150000,
      autoCompactThreshold: 270000,
      maxTokens: 300000,
      promptCacheExpiresAt: expires,
      turnStartedAt: START,
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reports zero usage with missing limits and no cache expiry", () =>
  Effect.gen(function* () {
    const { changes } = yield* started;
    const base = spendTurn("empty");
    yield* write({
      ...base,
      threadId: coordinator,
      payload: { ...base.payload, tokenUsage: { usedTokens: 0, updatedAt: START } },
    });
    assert.deepStrictEqual(yield* Queue.take(changes), {
      kind: "coordinator-context",
      threadId: coordinator,
      usedTokens: 0,
      promptCacheExpiresAt: null,
      turnStartedAt: START,
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["worker", "spend only"] as const)("ignores %s for coordinator rotation", (kind) =>
  Effect.gen(function* () {
    const { changes } = yield* started;
    const event = spendTurn("other");
    yield* write(
      kind === "worker"
        ? {
            ...event,
            payload: { ...event.payload, tokenUsage: { usedTokens: 250000, updatedAt: START } },
          }
        : { ...event, threadId: coordinator },
      userMessage(worker, "done", START),
    );
    assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, START));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reports the end of every coordinator run and the start of a fresh one", () =>
  Effect.gen(function* () {
    const { changes } = yield* started;
    const failed = run(coordinator, "run:failed", 1, "failed");
    const cancelled = { ...run(coordinator, "run:cancelled", 2, "cancelled"), startedAt: null };
    const completed = run(coordinator, "run:completed", 3, "completed");
    const fresh = { ...run(coordinator, "run:fresh", 4, "queued"), freshContext: true as const };
    yield* write(
      runEvent("run.updated", failed),
      runEvent("run.updated", cancelled),
      runEvent("run.updated", completed),
      runEvent("run.created", run(coordinator, "run:plain", 5, "running")),
      runEvent("run.created", fresh),
      runEvent("run.updated", { ...fresh, status: "starting" }),
      userMessage(worker, "done", START),
    );
    for (const [kind, { id }] of [
      ["coordinator-run-stopped", failed],
      ["coordinator-run-stopped", cancelled],
      ["coordinator-run-ended", completed],
      ["coordinator-run-fresh", fresh],
    ] as const) {
      assert.deepStrictEqual(yield* Queue.take(changes), {
        kind,
        threadId: coordinator,
        runId: id,
      });
    }
    assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, START));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a scheduled fresh run is neither a fresh start nor a usage reading", () =>
  Effect.gen(function* () {
    const { changes } = yield* started;
    const scheduled = {
      ...run(coordinator, "run:scheduled", 1, "running"),
      freshContext: true as const,
    };
    const base = spendTurn("scheduled");
    const usage = { usedTokens: 250000, updatedAt: START };
    yield* write(
      runEvent("run.created", scheduled),
      {
        type: "turn-item.updated",
        id: EventId.make("event:scheduled-prompt"),
        threadId: coordinator,
        runId: scheduled.id,
        occurredAt: at(START),
        payload: {
          type: "user_message",
          id: TurnItemId.make("item:scheduled-prompt"),
          createdBy: "agent",
          creationSource: "server",
          scheduledTaskId: ScheduledTaskId.make("task:daily"),
          threadId: coordinator,
          runId: scheduled.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: at(START),
          messageId: scheduled.userMessageId,
          inputIntent: "turn_start",
          text: "Daily check",
          attachments: [],
        },
      },
      {
        ...base,
        threadId: coordinator,
        runId: scheduled.id,
        payload: { ...base.payload, tokenUsage: usage },
      },
      runEvent("run.updated", { ...scheduled, status: "completed", completedAt: at(START) }),
    );
    assert.deepStrictEqual(yield* Queue.take(changes), {
      kind: "coordinator-run-ended",
      threadId: coordinator,
      runId: scheduled.id,
    });
  }).pipe(Effect.provide(testLayer)),
);

it.effect("reports the start of a new running coordinator turn before usage arrives", () =>
  Effect.gen(function* () {
    const { changes } = yield* started;
    const base = spendTurn("start");
    const { turnTokenUsage: _, ...payload } = base.payload;
    yield* write({
      ...base,
      threadId: coordinator,
      runId: RunId.make("run:fresh"),
      payload: { ...payload, status: "running", completedAt: null },
    });
    assert.deepStrictEqual(yield* Queue.take(changes), {
      kind: "coordinator-context",
      threadId: coordinator,
      runId: RunId.make("run:fresh"),
      usedTokens: null,
      promptCacheExpiresAt: null,
      turnStartedAt: START,
    });
  }).pipe(Effect.provide(testLayer)),
);

const workPeer = {
  environmentId: EnvironmentId.make("work"),
  environmentLabel: "devbox · work",
  name: "Work",
  scope: { patterns: ["gitlab.sezzle.com/*"], unmatched: false },
  reachable: true,
  observedAt: START,
};

const decodeDirectory = Schema.decodeUnknownEffect(CoordinatorDirectoryResult);

it.effect("routes catch-up oversight only after the first peer refresh completes", () =>
  Effect.gen(function* () {
    const probing = yield* Deferred.make<void>();
    const reply = yield* Deferred.make<void>();
    const live = registryLayer.pipe(
      Layer.provideMerge(
        directoryLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(PeerLinks)({
                disabled: undefined,
                list: Effect.succeed([
                  {
                    environmentId: workPeer.environmentId,
                    label: workPeer.environmentLabel,
                    status: "reachable",
                    urls: ["https://example.com"],
                    access: "approval-required",
                    linkedAt: at(START),
                    expiresAt: DateTime.add(at(START), { days: 30 }),
                    lastReachedAt: null,
                    lastError: null,
                  },
                ]),
              }),
              Layer.mock(PeerMcpClient)({
                call: () =>
                  Deferred.succeed(probing, undefined).pipe(
                    Effect.andThen(Deferred.await(reply)),
                    Effect.andThen(
                      decodeDirectory({
                        environmentId: workPeer.environmentId,
                        environmentLabel: workPeer.environmentLabel,
                        threadId: ThreadId.make("thread:work-coordinator"),
                        profile: {
                          name: workPeer.name,
                          scope: { patterns: ["MOBILE-*"], unmatched: false },
                          providerInstanceId: provider,
                          model: "model",
                          dailyBudgetUsd: 50,
                          createdAt: START,
                        },
                      }),
                    ),
                    Effect.mapError(
                      (cause) =>
                        new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: cause.message,
                        }),
                    ),
                  ),
              }),
            ),
          ),
          Layer.provideMerge(infra),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const driver = ThreadId.make("thread:slow-peer-driver");
      const registry = yield* prepare;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putCursor("domain-events", 0, START);
      const thread = threadCreated(driver);
      yield* write(
        { ...thread, payload: { ...thread.payload, branch: "fix/MOBILE-42" } },
        commandItem(driver, "dp wave run"),
        userMessage(worker, "ingest progressed", START),
      );
      const changes = yield* watchChanges(registry);
      const routed = yield* registry.changes.pipe(
        Stream.filter((change) => change.kind === "record-changed" && change.threadId === driver),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* registry.start();
      yield* Deferred.await(probing);
      yield* TestClock.adjust("100 millis");
      assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, START));
      assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
      assert.isTrue(Option.isNone(yield* store.getRecord("remote-oversight", driver)));

      yield* Deferred.succeed(reply, undefined);
      yield* Fiber.join(routed);
      const remote = yield* store.getRecord("remote-oversight", driver);
      assert.strictEqual(Option.getOrThrow(remote).body.environmentId, workPeer.environmentId);
      assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
    }).pipe(Effect.provide(live));
  }),
);

it.effect.each(["dispatch", "scope", "unmatched"] as const)(
  "persists only the resolved oversight for %s",
  (kind) => {
    const driver = ThreadId.make("thread:remote");
    const subjectLayer = registryLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectService)({
            getShell: (id) => {
              assert.strictEqual(id, "project:coordinator");
              return Effect.succeedSome({
                repositoryIdentity: { canonicalKey: "gitlab.sezzle.com/team/app" },
              } as never);
            },
          }),
          Layer.mock(CoordinatorDirectory)({
            resolveFor: (subject) => {
              assert.deepStrictEqual(subject, {
                repository: "gitlab.sezzle.com/team/app",
                branch: "fix/MOBILE-42",
                title: "Title of thread:remote",
              });
              return Effect.succeed(
                kind === "unmatched"
                  ? { kind: "none", unreachable: [] }
                  : { kind: "peer", peer: workPeer },
              );
            },
          }),
        ),
      ),
      Layer.provideMerge(infra),
    );
    return Effect.gen(function* () {
      const { registry, changes } = yield* started;
      const event = threadCreated(
        driver,
        kind === "scope" ? { parent: coordinator, createdBy: "agent" } : {},
      );
      yield* write(
        { ...event, payload: { ...event.payload, branch: "fix/MOBILE-42" } },
        commandItem(driver, "dp wave run"),
        userMessage(worker, "after", START),
      );
      assert.deepStrictEqual(yield* Queue.take(changes), personMessage(worker, START));
      const store = yield* CoordinatorStore.CoordinatorStore;
      assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
      assert.deepStrictEqual(
        yield* store.getRecord("remote-oversight", driver),
        kind === "unmatched"
          ? Option.none()
          : Option.some({
              kind: "remote-oversight" as const,
              id: driver,
              threadId: driver,
              status: "active",
              createdAt: START,
              updatedAt: START,
              body: {
                environmentId: workPeer.environmentId,
                coordinatorName: "Work",
                matchedBy: kind,
                createdAt: START,
                releasedAt: null,
              } as const,
            }),
      );
    }).pipe(Effect.provide(subjectLayer));
  },
);
