import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as BootService from "../cloud/bootService.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AdoptedBackgroundWork from "../orchestration-v2/AdoptedBackgroundWork.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SafeRestart from "../restart/SafeRestart.ts";
import type { ClaudeTaskProcess } from "../process/taskProcesses.ts";
import * as DispatchPairState from "./DispatchPairState.ts";
import * as DispatchPairStore from "./DispatchPairStore.ts";
import * as RestartGuard from "./RestartGuard.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

const layerProjections = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const addThread = Effect.fnUntraced(function* (
  name: string,
  statuses: ReadonlyArray<OrchestrationV2Run["status"]>,
  overrides: {
    readonly thread?: Partial<OrchestrationV2AppThread>;
    readonly run?: Partial<OrchestrationV2Run>;
  } = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${name}:thread`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:guard"),
      title: name,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...overrides.thread,
    },
  });
  for (const [index, status] of statuses.entries()) {
    const runId = RunId.make(`run:${name}:${index}`);
    const nodeId = NodeId.make(`node:${name}:${index}`);
    yield* store.apply({
      id: EventId.make(`event:${name}:run:${index}`),
      type: "run.created",
      threadId,
      runId,
      nodeId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: index + 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${name}:${index}`),
        rootNodeId: nodeId,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: status === "completed" ? now : null,
        completedAt: status === "completed" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
        ...overrides.run,
      },
    });
  }
  return threadId;
});

const putBackgroundItem = Effect.fnUntraced(function* (
  name: string,
  runIndex: number,
  kind: "shell" | "subagent",
  status: "running" | "completed" = "running",
  options: {
    readonly origin?: "app_owned" | "provider_native";
    readonly providerThreadId?: ProviderThreadId;
    readonly nativeId?: string;
  } = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  const runId = RunId.make(`run:${name}:${runIndex}`);
  const nodeId = NodeId.make(`node:${name}:${runIndex}`);
  yield* store.apply({
    id: EventId.make(`event:${name}:${kind}:${status}`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${name}:${kind}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: options.providerThreadId ?? null,
      providerTurnId: null,
      nativeItemRef:
        options.nativeId === undefined
          ? null
          : { driver, nativeId: options.nativeId, strength: "strong" },
      parentItemId: null,
      ordinal: kind === "shell" ? 1 : 2,
      title: kind,
      status,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      updatedAt: now,
      ...(kind === "shell"
        ? { type: "command_execution", input: "sleep 60" }
        : {
            type: "subagent",
            subagentId: NodeId.make(`node:${name}:subagent`),
            origin: options.origin ?? "app_owned",
            driver,
            providerInstanceId,
            childThreadId: ThreadId.make(`thread:${name}:subagent`),
            prompt: "Review",
            result: null,
          }),
    },
  });
});

const addProviderThread = Effect.fnUntraced(function* (
  threadId: ThreadId,
  pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  native?: { readonly driver: string; readonly sessionId: string },
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadDriver = native === undefined ? driver : ProviderDriverKind.make(native.driver);
  const providerThreadId = ProviderThreadId.make(`provider-${threadId}`);
  yield* store.apply({
    id: EventId.make(`event:${threadId}:provider`),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: providerThreadId,
      driver: threadDriver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef:
        native === undefined
          ? null
          : { driver: threadDriver, nativeId: native.sessionId, strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      pendingBackgroundTasks,
    },
  });
  return providerThreadId;
});

const addRequest = Effect.fnUntraced(function* (
  name: string,
  runIndex: number,
  request: Pick<OrchestrationV2RuntimeRequest, "kind" | "status">,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  const nodeId = NodeId.make(`node:${name}:request`);
  yield* store.apply({
    id: EventId.make(`event:${name}:request-node`),
    type: "node.updated",
    threadId,
    nodeId,
    occurredAt: now,
    payload: {
      id: nodeId,
      threadId,
      runId: RunId.make(`run:${name}:${runIndex}`),
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${name}:request`),
    type: "runtime-request.updated",
    threadId,
    nodeId,
    occurredAt: now,
    payload: {
      id: RuntimeRequestId.make(`request:${name}`),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: request.status === "pending" ? null : now,
      ...request,
    },
  });
});

const addPullRequestWatch = Effect.fnUntraced(function* (threadId: ThreadId) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const { thread } = yield* store.getThreadProjection(threadId);
  const now = yield* DateTime.now;
  const timestamp = DateTime.formatIso(now);
  yield* store.apply({
    id: EventId.make(`event:${threadId}:linked`),
    type: "thread.pull-request-synced",
    threadId,
    occurredAt: now,
    payload: {
      ...thread,
      pullRequests: [
        {
          host: "github.com",
          repository: "owner/repository",
          number: 42,
          url: "https://github.com/owner/repository/pull/42",
          source: "manual",
          linkedAt: timestamp,
          snapshot: null,
          stack: null,
          watch: {
            startedAt: timestamp,
            headSha: null,
            failedChecks: [],
            passedChecks: [],
            passed: false,
            remarksThrough: timestamp,
            remarkIds: [],
            conflicting: false,
            wakes: 0,
            checksPending: true,
          },
        },
      ],
    },
  });
});

const addTask = Effect.fnUntraced(function* (input: {
  readonly id: string;
  readonly threadId: ThreadId | null;
  readonly status: string;
  readonly webhook?: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const at = DateTime.formatIso(now);
  const due = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));
  yield* sql`
    INSERT INTO scheduled_tasks (
      task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
      created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
      last_run_status, last_run_error, run_count
    ) VALUES (
      ${input.id}, 'task', 'prompt', 1, '{}', 'project:guard', ${input.threadId},
      '{}', '{}', 'full-access', 'default',
      'user', 'web', ${at}, ${at}, ${due}, NULL, ${input.status}, NULL, 0
    )
  `;
  if (input.webhook === undefined) return;
  yield* sql`
    INSERT INTO scheduled_task_webhook_pending (
      delivery_id, task_id, coalesce_key, due_at, state, task_json, request_json, delivery_ids_json
    ) VALUES (${`delivery:${input.id}`}, ${input.id}, 'key', 0, ${input.webhook}, '{}', '{}', '[]')
  `;
});

const addOutboxRow = Effect.fnUntraced(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO orchestration_v2_effect_outbox (
      effect_id, command_id, thread_id, effect_type, payload_json, status,
      available_at, created_at, updated_at
    ) VALUES (
      'effect:pending', 'command:pending', ${threadId}, 'provider-turn.start', '{}',
      'pending', ${at}, ${at}, ${at}
    )
  `;
});

const pair = (
  environmentId: string | null,
  partsRunning: number,
  lifecycle = "running",
  initiative = "run",
) => ({
  initiative,
  lifecycle,
  environmentId: environmentId === null ? null : EnvironmentId.make(environmentId),
  progress: { partsRunning },
});

const passOf = (pairs: ReadonlyArray<ReturnType<typeof pair>>, status: string) =>
  ({ snapshot: { status, pairs } }) as never;

/** `cached` is what `latest` holds, when it differs from what a read now would say. */
const guardWith = (
  pairs: ReadonlyArray<ReturnType<typeof pair>> | null,
  status = "ready",
  cached = pairs,
) =>
  RestartGuard.RestartGuard.pipe(
    Effect.provide(
      RestartGuard.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DispatchPairState.DispatchPairState)({
              latest: Effect.succeed(cached === null ? null : passOf(cached, status)),
              read: Effect.succeed(passOf(pairs ?? [], pairs === null ? "unreadable" : status)),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
            }),
          ),
        ),
      ),
    ),
  );

const workWith = (pairs: ReadonlyArray<ReturnType<typeof pair>> | null) =>
  guardWith(pairs).pipe(Effect.flatMap((guard) => guard.workInProgress));

it.effect.each(["preparing", "starting", "running", "waiting"] as const)(
  "counts a thread with a %s run",
  (status) =>
    Effect.gen(function* () {
      yield* addThread("busy", [status]);
      expect(yield* workWith([])).toEqual({ workingThreads: 1, runningParts: 0 });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect.each(["queued", "completed", "interrupted", "failed", "cancelled"] as const)(
  "does not count a thread whose only run is %s",
  (status) =>
    Effect.gen(function* () {
      yield* addThread("quiet", [status]);
      expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect("counts working threads, not their runs", () =>
  Effect.gen(function* () {
    yield* addThread("two-runs", ["running", "waiting"]);
    yield* addThread("second", ["completed", "running"]);
    yield* addThread("done", ["completed"]);
    expect(yield* workWith([])).toEqual({ workingThreads: 2, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each(["shell", "subagent"] as const)("counts a completed run's pending %s item", (kind) =>
  Effect.gen(function* () {
    yield* addThread(kind, ["queued", "completed"]);
    yield* putBackgroundItem(kind, 1, kind);
    expect(yield* workWith([])).toEqual({ workingThreads: 1, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("counts a completed run's pending provider monitor", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("monitor", ["completed"]);
    yield* addProviderThread(threadId, [{ kind: "monitor", taskId: "monitor" }]);
    expect(yield* workWith([])).toEqual({ workingThreads: 1, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each([
  { active: "waiting", statuses: ["waiting"] },
  { active: "running", statuses: ["running", "completed"] },
] as const)(
  "counts a thread whose runs include $active only once even with pending work",
  ({ statuses }) =>
    Effect.gen(function* () {
      const threadId = yield* addThread("busy", statuses);
      yield* addProviderThread(threadId, [{ kind: "monitor", taskId: "monitor" }]);
      yield* putBackgroundItem("busy", 0, "shell");
      expect(yield* workWith([])).toEqual({ workingThreads: 1, runningParts: 0 });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect("counts multiple background items on one completed thread once across reads", () =>
  Effect.gen(function* () {
    yield* addThread("busy", ["completed"]);
    yield* putBackgroundItem("busy", 0, "shell");
    yield* putBackgroundItem("busy", 0, "subagent");
    yield* addThread("active", ["running"]);
    const monitorThreadId = yield* addThread("monitor", ["completed"]);
    yield* addProviderThread(monitorThreadId, [{ kind: "monitor", taskId: "monitor" }]);
    const guard = yield* guardWith([]);
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 3, runningParts: 0 });
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 3, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("stops counting a completed thread when its last background item finishes", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("finishing", ["queued", "completed"]);
    yield* addProviderThread(threadId, []);
    yield* putBackgroundItem("finishing", 1, "shell");
    const guard = yield* guardWith([]);
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 1, runningParts: 0 });
    yield* putBackgroundItem("finishing", 1, "shell", "completed");
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("uses the greatest run ordinal even when that run is queued", () =>
  Effect.gen(function* () {
    yield* addThread("queued", ["completed", "queued"]);
    yield* putBackgroundItem("queued", 0, "shell");
    expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("does not count a pending item from a rolled-back run", () =>
  Effect.gen(function* () {
    yield* addThread("rollback", ["queued", "rolled_back", "completed"]);
    yield* putBackgroundItem("rollback", 1, "shell");
    expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("does not count a provider roster when there is no latest run", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("no-run", []);
    yield* addProviderThread(threadId, [{ kind: "monitor", taskId: "monitor" }]);
    expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("does not count a completed thread that only has a pull request watch", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("watch", ["queued", "completed"]);
    yield* addPullRequestWatch(threadId);
    expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("sums the running parts of this environment's pairs only", () =>
  Effect.gen(function* () {
    const work = yield* workWith([
      pair("env-1", 2),
      pair("env-2", 5),
      pair(null, 7),
      pair("env-1", 1),
    ]);
    expect(work).toEqual({ workingThreads: 0, runningParts: 3 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("counts no parts before the first dp read, and still counts threads", () =>
  Effect.gen(function* () {
    yield* addThread("busy", ["running"]);
    expect(yield* workWith(null)).toEqual({ workingThreads: 1, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("still counts running parts when the threads cannot be read", () =>
  Effect.gen(function* () {
    expect(yield* workWith([pair("env-1", 2)])).toEqual({ workingThreads: 0, runningParts: 2 });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () =>
            Effect.fail(new ProjectionStore.ProjectionStoreSetupError({ cause: "unreadable" })),
        }),
        SqlitePersistence.layerMemory,
      ),
    ),
  ),
);

it.effect("discards the thread count when one recovery projection cannot be read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addThread("busy", ["running"]);
    const missingThreadId = ThreadId.make("thread:missing");
    const work = yield* workWith([pair("env-1", 2)]).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        ...store,
        getRecoveryThreadIds: () => Effect.succeed([threadId, missingThreadId]),
      }),
    );
    expect(work).toEqual({ workingThreads: 0, runningParts: 2 });
  }).pipe(Effect.provide(layerProjections)),
);

const blockersWith = (pairs: ReadonlyArray<ReturnType<typeof pair>> | null = [], status?: string) =>
  guardWith(pairs, status).pipe(Effect.flatMap((guard) => guard.restartBlockers));

const blocks = (kind: RestartGuard.RestartBlocker["kind"], name: string) => ({
  kind,
  threadId: ThreadId.make(`thread:${name}`),
  title: name,
});

const part = { kind: "dispatch_part", threadId: null, title: "run" };
const none = { blockers: [], unreadable: [] };

const withProcesses = (processes: ReadonlyArray<Pick<ClaudeTaskProcess, "sessionId" | "taskId">>) =>
  Effect.provideService(AdoptedBackgroundWork.TaskProcessFinder, {
    find: Effect.succeed(
      processes.map((process, index) => ({
        ...process,
        pid: 4100 + index,
        startTime: "777",
        outputPath: `/tmp/claude/project/${process.sessionId}/tasks/${process.taskId}.output`,
        scopeUnit: "t3code-claude-aaaa1111.scope",
      })),
    ),
    isAlive: () => Effect.die("listing blockers only searches for processes"),
    stopScope: () => Effect.die("listing blockers must not stop a scope"),
    readOutputTail: () => Effect.die("listing blockers must not read output"),
  });

it.effect.each(["preparing", "starting", "running"] as const)(
  "lists a thread with a %s run as a turn, whatever else it has open",
  (status) =>
    Effect.gen(function* () {
      yield* addThread("busy", ["completed", status]);
      yield* addRequest("busy", 1, { kind: "user_input", status: "pending" });
      yield* putBackgroundItem("busy", 0, "shell");
      yield* addThread("done", ["completed"]);
      expect(yield* blockersWith()).toEqual({
        blockers: [blocks("turn", "busy")],
        unreadable: [],
      });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect.each([
  { request: "an open question", kind: "user_input", status: "pending", runIndex: 1, listed: true },
  { request: "an open approval", kind: "command", status: "pending", runIndex: 1, listed: true },
  {
    request: "an answered question",
    kind: "user_input",
    status: "resolved",
    runIndex: 1,
    listed: false,
  },
  {
    request: "an open question of an ended run",
    kind: "user_input",
    status: "pending",
    runIndex: 0,
    listed: false,
  },
] as const)(
  "a waiting run with $request is a question blocker: $listed",
  ({ kind, status, runIndex, listed }) =>
    Effect.gen(function* () {
      yield* addThread("asking", ["completed", "waiting"]);
      yield* addRequest("asking", runIndex, { kind, status });
      expect(yield* blockersWith()).toEqual({
        blockers: listed ? [blocks("question", "asking")] : [],
        unreadable: [],
      });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect.each(["completed", "waiting"] as const)(
  "lists a native subagent that outlives its %s run",
  (status) =>
    Effect.gen(function* () {
      yield* addThread("item", [status]);
      yield* putBackgroundItem("item", 0, "subagent", "running", { origin: "provider_native" });
      const rosterThreadId = yield* addThread("roster", [status]);
      yield* addProviderThread(rosterThreadId, [{ kind: "subagent", taskId: "agent" }]);
      expect(yield* blockersWith()).toEqual({
        blockers: [blocks("subagent", "item"), blocks("subagent", "roster")],
        unreadable: [],
      });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect("lists a delegated child and never the parent that waits on it", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* addThread("parent", ["waiting"]);
    yield* putBackgroundItem("parent", 0, "subagent");
    const childThreadId = yield* addThread("parent:subagent", ["running"]);
    const guard = yield* guardWith([]);
    expect(yield* guard.restartBlockers).toEqual({
      blockers: [blocks("turn", "parent:subagent")],
      unreadable: [],
    });

    const child = (yield* store.getThreadProjection(childThreadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make("event:child:ended"),
      type: "run.updated",
      threadId: childThreadId,
      runId: child.id,
      occurredAt: now,
      payload: { ...child, status: "completed", completedAt: now },
    });
    expect(yield* guard.restartBlockers).toEqual(none);

    yield* putBackgroundItem("parent", 0, "subagent", "completed");
    expect(yield* guard.restartBlockers).toEqual(none);
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("lists a parent for its own shell while it also waits on a delegated task", () =>
  Effect.gen(function* () {
    yield* addThread("parent", ["waiting"]);
    yield* putBackgroundItem("parent", 0, "subagent");
    yield* putBackgroundItem("parent", 0, "shell");
    expect(yield* blockersWith()).toEqual({
      blockers: [blocks("background_shell", "parent")],
      unreadable: [],
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("lists a thread once per kind of background work", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("busy", ["completed"]);
    yield* addProviderThread(threadId, [
      { kind: "command", taskId: "first" },
      { kind: "monitor", taskId: "second" },
      { kind: "subagent", taskId: "agent" },
    ]);
    expect(yield* blockersWith()).toEqual({
      blockers: [blocks("background_shell", "busy"), blocks("subagent", "busy")],
      unreadable: [],
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("still lists an ended run's shell when a queued run comes after it", () =>
  Effect.gen(function* () {
    yield* addThread("queued-after", ["completed", "queued"]);
    yield* putBackgroundItem("queued-after", 0, "shell");
    expect(yield* blockersWith()).toEqual({
      blockers: [blocks("background_shell", "queued-after")],
      unreadable: [],
    });
  }).pipe(Effect.provide(layerProjections)),
);

const claudeSession = { driver: "claudeAgent", sessionId: "session" };
const at = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");
const shellCases: ReadonlyArray<{
  readonly shell: string;
  readonly kind?: "command" | "monitor" | "background_task";
  readonly driver?: string;
  readonly process?: Pick<ClaudeTaskProcess, "sessionId" | "taskId">;
  readonly thread?: Partial<OrchestrationV2AppThread>;
  readonly listed: boolean;
}> = [
  { shell: "a command the finder finds", listed: false },
  { shell: "a monitor the finder finds", kind: "monitor", listed: false },
  {
    shell: "a command found under another session",
    process: { sessionId: "other", taskId: "shell" },
    listed: true,
  },
  {
    shell: "a command when only another task is found",
    process: { sessionId: "session", taskId: "other" },
    listed: true,
  },
  { shell: "a command of a provider without adoption", driver: "codex", listed: true },
  { shell: "a background tool, which is never adopted", kind: "background_task", listed: true },
  { shell: "a command on an archived thread", thread: { archivedAt: at }, listed: true },
  { shell: "a command on a settled thread", thread: { settledAt: at }, listed: true },
  {
    shell: "a command on a thread marked settled",
    thread: { settledOverride: "settled" },
    listed: true,
  },
];

it.effect.each(shellCases)(
  "$shell is a blocker: $listed",
  ({
    kind = "command",
    driver: threadDriver = "claudeAgent",
    process = { sessionId: "session", taskId: "shell" },
    thread = {},
    listed,
  }) =>
    Effect.gen(function* () {
      const threadId = yield* addThread("shell", ["completed"], { thread });
      yield* addProviderThread(threadId, [{ kind, taskId: "shell" }], {
        driver: threadDriver,
        sessionId: "session",
      });
      const { blockers, unreadable } = yield* blockersWith().pipe(withProcesses([process]));
      expect(blockers.map((blocker) => [blocker.kind, blocker.threadId])).toEqual(
        listed ? [["background_shell", threadId]] : [],
      );
      expect(unreadable).toEqual([]);
    }).pipe(Effect.provide(layerProjections)),
);

it.effect.each([
  { link: "its task id", nativeId: "shell", task: {} },
  { link: "its native item id", nativeId: "tool-use", task: { nativeItemId: "tool-use" } },
  {
    link: "its item id",
    nativeId: "tool-use",
    task: { itemId: TurnItemId.make("item:linked:shell") },
  },
  {
    link: "its item id as native",
    nativeId: "tool-use",
    task: { nativeItemId: "item:linked:shell" },
  },
])("leaves out an adoptable shell's open item, matched by $link", ({ nativeId, task }) =>
  Effect.gen(function* () {
    const threadId = yield* addThread("linked", ["waiting"]);
    const providerThreadId = yield* addProviderThread(
      threadId,
      [{ kind: "command", taskId: "shell", ...task }],
      claudeSession,
    );
    yield* putBackgroundItem("linked", 0, "shell", "running", { nativeId, providerThreadId });
    expect(
      yield* blockersWith().pipe(withProcesses([{ sessionId: "session", taskId: "shell" }])),
    ).toEqual(none);
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each([
  { item: "of another command", nativeId: "unrelated", owner: "provider-thread:mixed" },
  { item: "of another provider thread", nativeId: "shell", owner: "provider-other" },
])("still lists an open shell item $item beside an adoptable shell", ({ nativeId, owner }) =>
  Effect.gen(function* () {
    const threadId = yield* addThread("mixed", ["completed"]);
    yield* addProviderThread(threadId, [{ kind: "command", taskId: "shell" }], claudeSession);
    yield* putBackgroundItem("mixed", 0, "shell", "running", {
      nativeId,
      providerThreadId: ProviderThreadId.make(owner),
    });
    expect(
      yield* blockersWith().pipe(withProcesses([{ sessionId: "session", taskId: "shell" }])),
    ).toEqual({ blockers: [blocks("background_shell", "mixed")], unreadable: [] });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("leaves out work that is stored: watches, queued and held runs, wakes, the outbox", () =>
  Effect.gen(function* () {
    yield* addPullRequestWatch(yield* addThread("watch", ["completed"]));
    const rosterThreadId = yield* addThread("roster-watch", ["completed"]);
    yield* addProviderThread(rosterThreadId, [
      { kind: "monitor", taskId: "pull-request-watch:github.com/owner/repository#42" },
    ]);
    yield* addThread("queued", ["queued"]);
    yield* addThread("held", ["queued"], { run: { queueHeld: true } });
    const owedThreadId = yield* addThread("owed", ["completed"], {
      run: {
        delegatedCompletion: {
          disposition: "open",
          nextGeneration: 2,
          delivery: {
            generation: 1,
            messageId: MessageId.make("message:owed:delivery"),
            taskIds: [NodeId.make("node:owed:task")],
          },
        },
      },
    });
    yield* addOutboxRow(owedThreadId);
    expect(yield* blockersWith()).toEqual(none);
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("lists running scheduled tasks and webhooks once each, and not ones only due", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("scheduled", ["completed"]);
    const webhookThreadId = yield* addThread("webhook", ["completed"]);
    yield* addTask({ id: "task:1", threadId, status: "running" });
    yield* addTask({ id: "task:2", threadId: null, status: "running", webhook: "running" });
    yield* addTask({
      id: "task:3",
      threadId: webhookThreadId,
      status: "idle",
      webhook: "running",
    });
    yield* addTask({ id: "task:4", threadId, status: "idle" });
    yield* addTask({ id: "task:5", threadId, status: "idle", webhook: "pending" });
    yield* addTask({ id: "task:6", threadId, status: "succeeded", webhook: "dispatching" });
    expect(yield* blockersWith()).toEqual({
      blockers: [
        blocks("scheduled_task", "scheduled"),
        { kind: "scheduled_task", threadId: null, title: null },
        blocks("scheduled_task", "webhook"),
      ],
      unreadable: [],
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("lists each running part of this environment's pairs without a thread", () =>
  Effect.gen(function* () {
    expect(
      yield* blockersWith([pair("env-1", 2), pair("env-2", 5), pair(null, 7), pair("env-1", 0)]),
    ).toEqual({ blockers: [part, part], unreadable: [] });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each(["stopped", "settled", "declined"])(
  "leaves out the parts a %s pair still counts as running",
  (lifecycle) =>
    Effect.gen(function* () {
      const pairs = [pair("env-1", 6, lifecycle, "closed"), pair("env-1", 1, "paused", "open")];
      expect(yield* blockersWith(pairs)).toEqual({
        blockers: [{ kind: "dispatch_part", threadId: null, title: "open" }],
        unreadable: [],
      });
      expect(yield* workWith(pairs)).toEqual({ workingThreads: 0, runningParts: 1 });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect("reads dp afresh only when nothing else blocks", () =>
  Effect.gen(function* () {
    let reads = 0;
    const guard = yield* RestartGuard.RestartGuard.pipe(
      Effect.provide(
        RestartGuard.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(DispatchPairState.DispatchPairState)({
                latest: Effect.succeed(passOf([pair("env-1", 1, "running", "cached")], "ready")),
                read: Effect.sync(() => {
                  reads++;
                  return passOf([], "ready");
                }),
              }),
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
              }),
            ),
          ),
        ),
      ),
    );
    yield* addThread("busy", ["running"]);
    expect((yield* guard.restartBlockers).blockers).toEqual([
      blocks("turn", "busy"),
      { kind: "dispatch_part", threadId: null, title: "cached" },
    ]);
    expect(reads).toBe(0);

    const store = yield* ProjectionStore.ProjectionStoreV2;
    const [run] = (yield* store.getRuntimeRecoveryProjection(ThreadId.make("thread:busy"))).runs;
    yield* store.apply({
      id: EventId.make("event:busy:done"),
      type: "run.updated",
      threadId: ThreadId.make("thread:busy"),
      runId: run!.id,
      occurredAt: yield* DateTime.now,
      payload: { ...run!, status: "completed", completedAt: yield* DateTime.now },
    });
    expect((yield* guard.restartBlockers).blockers).toEqual([]);
    expect((yield* guard.restartBlockers).blockers).toEqual([]);
    expect(reads).toBe(2);
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each([
  { code: "unknown_command", exit: 64, line: 'dp: unknown command "pair"' },
  { code: "unknown_verb", exit: 1, line: 'dp: unknown verb "state" for pair' },
])("says dp is too old when dp answers $code to the pair commands", ({ code, exit, line }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "restart-guard-dp-" });
    yield* fs.writeFileString(path.join(home, "dp"), "");
    yield* fs.chmod(path.join(home, "dp"), 0o755);
    const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) => {
      const catalog = input.args[0] === "catalog";
      return Effect.succeed({
        stdout: catalog ? JSON.stringify({ version: "99.0.0" }) : "",
        stderr: catalog ? "" : `${line}\nERROR_CODE=${code}\n`,
        code: ChildProcessSpawner.ExitCode(catalog ? 0 : exit),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      });
    };
    const environment = Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
    });
    const dpState = DispatchPairState.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          environment,
          DispatchPairStore.layerMemory,
          Layer.succeed(ProcessRunner.ProcessRunner, { run }),
          Layer.succeed(HostProcess.HomeDirectory, home),
          Layer.succeed(HostProcess.Environment, { PATH: home }),
        ),
      ),
    );
    const guard = yield* RestartGuard.RestartGuard.pipe(
      Effect.provide(RestartGuard.layer.pipe(Layer.provide(Layer.merge(dpState, environment)))),
    );
    expect(yield* guard.dpTooOld).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerProjections, NodeServices.layer))),
);

it.effect.each([
  { status: "unreadable", unreadable: ["dispatch_parts"] },
  { status: "dp-incompatible", unreadable: ["dispatch_parts"] },
  { status: "dp-missing", unreadable: [] },
])("keeps the last known parts when dp is $status, unreadable: $unreadable", (row) =>
  Effect.gen(function* () {
    expect(yield* blockersWith([pair("env-1", 1)], row.status)).toEqual({
      blockers: [part],
      unreadable: row.unreadable,
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("reports the parts unreadable when the dp read fails with nothing cached", () =>
  Effect.gen(function* () {
    expect(yield* blockersWith(null)).toEqual({ blockers: [], unreadable: ["dispatch_parts"] });
  }).pipe(Effect.provide(layerProjections)),
);

const unreadable = () =>
  Effect.fail(new ProjectionStore.ProjectionStoreSetupError({ cause: "unreadable" }));

it.effect("keeps the other blockers when the working threads cannot be read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addThread("scheduled", ["running"]);
    yield* addTask({ id: "task:1", threadId, status: "running" });
    expect(
      yield* blockersWith([pair("env-1", 1)]).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          ...store,
          getRecoveryThreadIds: unreadable,
        }),
      ),
    ).toEqual({
      blockers: [blocks("scheduled_task", "scheduled"), part],
      unreadable: ["threads"],
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("keeps the other threads when one thread cannot be read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addThread("busy", ["running"]);
    expect(
      yield* blockersWith().pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          ...store,
          getRecoveryThreadIds: () => Effect.succeed([ThreadId.make("thread:missing"), threadId]),
        }),
      ),
    ).toEqual({ blockers: [blocks("turn", "busy")], unreadable: ["threads"] });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("keeps a blocker whose title cannot be read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* addThread("busy", ["running"]);
    expect(
      yield* blockersWith().pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, {
          ...store,
          getThreadShell: unreadable,
        }),
      ),
    ).toEqual({
      blockers: [{ ...blocks("turn", "busy"), title: null }],
      unreadable: ["thread_titles"],
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each(["scheduled_task_webhook_pending", "scheduled_tasks"])(
  "keeps the threads when %s cannot be read",
  (table) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* addThread("busy", ["running"]);
      yield* sql.unsafe("DROP TABLE scheduled_task_webhook_pending");
      if (table === "scheduled_tasks") yield* sql.unsafe("DROP TABLE scheduled_tasks");
      expect(yield* blockersWith()).toEqual({
        blockers: [blocks("turn", "busy")],
        unreadable: ["scheduled_tasks"],
      });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect("lists a part that started after the cached dp read", () =>
  Effect.gen(function* () {
    const guard = yield* guardWith([pair("env-1", 1)], "ready", []);
    expect(yield* guard.restartBlockers).toEqual({ blockers: [part], unreadable: [] });
  }).pipe(Effect.provide(layerProjections)),
);

const addStartEffect = Effect.fnUntraced(function* (name: string, status: "pending" | "running") {
  const sql = yield* SqlClient.SqlClient;
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO orchestration_v2_effect_outbox (
      effect_id, command_id, thread_id, effect_type, payload_json, status,
      available_at, created_at, updated_at
    ) VALUES (
      ${`effect:start:${name}`}, ${`command:start:${name}`}, ${`thread:${name}`},
      'provider-turn.start', ${`{"runId":"run:${name}:1"}`}, ${status}, ${at}, ${at}, ${at}
    )
  `;
});

const addMessage = Effect.fnUntraced(function* (
  name: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${name}:message`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: MessageId.make(`message:${name}:1`),
      threadId,
      runId: RunId.make(`run:${name}:1`),
      nodeId: null,
      createdBy: "user",
      creationSource: "web",
      role: "user",
      text: "Go on",
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    },
  });
});

it.effect.each([
  { sent: "a person", effect: "pending", listed: false, message: {} },
  { sent: "a person", effect: "running", listed: true, message: {} },
  {
    sent: "an agent",
    effect: "pending",
    listed: true,
    message: { createdBy: "agent", creationSource: "mcp" },
  },
  {
    sent: "a scheduled task",
    effect: "pending",
    listed: true,
    message: { scheduledTaskId: ScheduledTaskId.make("task:nightly") },
  },
  {
    sent: "a watch",
    effect: "pending",
    listed: true,
    message: {
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Checks passed" },
    },
  },
] as const)("a $effect start of a prompt from $sent is a turn blocker: $listed", (row) =>
  Effect.gen(function* () {
    yield* addThread("deferred", ["completed", "starting"]);
    yield* addMessage("deferred", row.message);
    yield* addStartEffect("deferred", row.effect);
    expect(yield* blockersWith()).toEqual({
      blockers: row.listed ? [blocks("turn", "deferred")] : [],
      unreadable: [],
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("still lists an earlier run's shell when the next start is pending", () =>
  Effect.gen(function* () {
    yield* addThread("deferred", ["completed", "starting"]);
    yield* addMessage("deferred");
    yield* putBackgroundItem("deferred", 0, "shell");
    yield* addStartEffect("deferred", "pending");
    expect(yield* blockersWith()).toEqual({
      blockers: [blocks("background_shell", "deferred")],
      unreadable: [],
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each([
  { status: "dp-incompatible", tooOld: true },
  { status: "unreadable", tooOld: false },
  { status: "dp-missing", tooOld: false },
  { status: "ready", tooOld: false },
])("says dp is too old when its read is $status: $tooOld", (row) =>
  Effect.gen(function* () {
    const guard = yield* guardWith([], row.status);
    expect(yield* guard.dpTooOld).toBe(row.tooOld);
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("logs an unreadable source when its readability changes, not on every read", () => {
  const lines: Array<string> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    const text = String((message as ReadonlyArray<unknown>)[0]);
    if (text.includes("cut off")) lines.push(`${logLevel} ${text}`);
  });
  const failure = "Warn Could not read work a restart would cut off";
  return Effect.gen(function* () {
    let status = "unreadable";
    const guard = yield* RestartGuard.RestartGuard.pipe(
      Effect.provide(
        RestartGuard.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(DispatchPairState.DispatchPairState)({
                read: Effect.sync(() => passOf([], status)),
              }),
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
              }),
            ),
          ),
        ),
      ),
    );
    yield* guard.restartBlockers;
    yield* guard.restartBlockers;
    expect(lines).toEqual([failure]);
    status = "ready";
    yield* guard.restartBlockers;
    yield* guard.restartBlockers;
    expect(lines).toEqual([failure, "Info Work a restart would cut off can be read again"]);
    status = "unreadable";
    yield* guard.restartBlockers;
    expect(lines.slice(2)).toEqual([failure]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(layerProjections, Logger.layer([logger], { mergeWithExisting: false })),
    ),
  );
});

it.effect.each([
  { hold: null, listed: true },
  { hold: { state: "closed", reason: "restarting" }, listed: false },
] as const)("a status read counts a person's unstarted prompt: $listed", (row) =>
  Effect.gen(function* () {
    yield* addThread("deferred", ["completed", "starting"]);
    yield* addMessage("deferred");
    yield* addStartEffect("deferred", "pending");
    const guard = yield* guardWith([]);
    const restarts = yield* SafeRestart.SafeRestart.pipe(
      Effect.provide(
        SafeRestart.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RestartGuard.RestartGuard, guard),
              Layer.succeed(LaunchFence.LaunchFence, {
                enforced: false,
                read: Effect.succeed(row.hold),
              }),
              Layer.mock(BootService.BootService)({ runningInsideService: false }),
              Layer.mock(ServiceLauncherClient.ServiceLauncherClient)({
                managed: true,
                protocol: undefined,
              }),
              Layer.succeed(HostProcess.Platform, "linux"),
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-restart-cut-off-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
          ),
        ),
      ),
    );
    expect(yield* restarts.cutOff).toEqual({
      blockers: row.listed ? [blocks("turn", "deferred")] : [],
      unreadable: [],
    });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("lists nothing for the idle guard", () =>
  Effect.gen(function* () {
    expect(yield* RestartGuard.idle.restartBlockers).toEqual(none);
  }),
);
