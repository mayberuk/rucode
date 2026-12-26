import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, expectTypeOf, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { runOrchestratorV2Scenario } from "../../testkit/OrchestratorScenario.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { layerRuntimeCoreDependenciesBase } from "../server.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NightFinished from "./nightFinished.ts";
import * as ReadyToTry from "./ReadyToTry.ts";

const databaseLayer = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "night-finished" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:night");
const otherThread = ThreadId.make("thread:other");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

/** The server's own wall clock on 4 September 2026, or on the 5th from midnight to noon. */
const at = (time: string) => {
  const [hour, minute, second] = time.split(":").map(Number) as [number, number, number];
  return DateTime.toUtc(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 9, day: hour < 12 ? 5 : 4, hour, minute, second },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );
};
const iso = (time: string) => DateTime.formatIso(at(time));

const createThread = (id: ThreadId) =>
  runOrchestratorV2Scenario({
    name: `create ${id}`,
    commands: [
      {
        type: "thread.create",
        commandId: CommandId.make(`create:${id}`),
        threadId: id,
        projectId: ProjectId.make("project:night"),
        title: "CSV export",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      },
    ],
    projectionThreadIds: [id],
  });

let ordinal = 0;

/** Writes a run that ended at `time` and returns it. */
const endRun = Effect.fnUntraced(function* (
  time: string,
  options: {
    readonly status?: OrchestrationV2Run["status"];
    readonly prompt?: string;
    readonly thread?: ThreadId;
    readonly unfinished?: Pick<OrchestrationV2TurnItem, "type"> & Record<string, unknown>;
  } = {},
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const owner = options.thread ?? threadId;
  ordinal += 1;
  const runId = RunId.make(`run:night:${ordinal}`);
  const completedAt = at(time);
  const startedAt = DateTime.subtract(completedAt, { seconds: 1 });
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: owner,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`${runId}:prompt`),
    rootNodeId: null,
    activeAttemptId: null,
    status: options.status ?? "completed",
    requestedAt: startedAt,
    startedAt,
    completedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  const envelope = { threadId: owner, runId, occurredAt: completedAt };
  yield* eventSink.write({
    events: [
      {
        ...envelope,
        id: EventId.make(`${runId}:prompt`),
        type: "message.updated",
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: run.userMessageId,
          threadId: owner,
          runId,
          nodeId: null,
          role: "user",
          text: options.prompt ?? "Continue",
          attachments: [],
          streaming: false,
          createdAt: startedAt,
          updatedAt: startedAt,
        },
      },
      ...(options.unfinished === undefined
        ? []
        : [
            {
              ...envelope,
              id: EventId.make(`${runId}:item`),
              type: "turn-item.updated" as const,
              payload: {
                id: TurnItemId.make(`${runId}:item`),
                threadId: owner,
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "running",
                title: null,
                startedAt,
                completedAt: null,
                updatedAt: startedAt,
                ...options.unfinished,
              } as OrchestrationV2TurnItem,
            },
          ]),
      {
        ...envelope,
        id: EventId.make(`${runId}:finished`),
        type: "run.updated",
        payload: run,
      },
    ],
  });
  return run;
});

type Finish = readonly [ThreadId, string, boolean];

/** Starts the reactor over a store that hands each finish to `next`. */
const watch = Effect.fnUntraced(function* (
  settings: ReturnType<typeof ServerSettings.layerTest> = ServerSettings.layerTest(),
) {
  const finishes = yield* Queue.unbounded<Finish>();
  const layerStore = Layer.succeed(ReadyToTry.ReadyToTry, {
    ...(yield* ReadyToTry.ReadyToTry),
    noteFinished: (thread, completedAt, options) =>
      Queue.offer(finishes, [
        thread,
        DateTime.formatIso(completedAt),
        options?.failed ?? false,
      ]).pipe(Effect.asVoid),
  });
  const context = yield* Layer.build(
    NightFinished.layer.pipe(Layer.provide(Layer.merge(settings, layerStore))),
  );
  yield* Context.get(context, NightFinished.NightFinished).start();
  return { next: Queue.take(finishes) };
});

/** Quiet hours are off until they were read once. */
const layerOffAtFirst = Layer.effect(
  ServerSettings.ServerSettingsService,
  Effect.map(ServerSettings.ServerSettingsService, (settings) => ({
    ...settings,
    getSettings: settings.getSettings.pipe(
      Effect.tap(() => settings.updateSettings({ phoneQuietHoursEnabled: true })),
    ),
  })),
).pipe(Layer.provide(ServerSettings.layerTest({ phoneQuietHoursEnabled: false })));

it.effect("lists a finish and a failure in quiet hours", () =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    const { next } = yield* watch();
    yield* endRun("23:00:00");
    expect(yield* next).toEqual([threadId, iso("23:00:00"), false]);
    yield* endRun("03:00:00", { status: "failed" });
    expect(yield* next).toEqual([threadId, iso("03:00:00"), true]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists a finish less than 5 seconds before quiet hours, as its alert is held too", () =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    const { next } = yield* watch();
    yield* endRun("21:59:54");
    yield* endRun("21:59:56");
    expect(yield* next).toEqual([threadId, iso("21:59:56"), false]);
  }).pipe(Effect.provide(layerTest)),
);

// A thread's runs are handled in order, so the finish that ends each wait below also proves that
// the run before it was passed over.
it.effect.each([
  ["a finish in the day", "14:00:00", {}],
  ["a failure just before quiet hours, which alerted at once", "21:59:56", { status: "failed" }],
  ["a finish at the end of quiet hours", "07:00:00", {}],
  ["a stopped run", "23:00:00", { status: "interrupted" }],
  ["a compaction", "23:00:00", { prompt: "/compact" }],
  ["a compaction with a focus", "23:00:00", { prompt: " /compact keep the plan" }],
  ["a compaction that failed", "23:00:00", { prompt: "/compact", status: "failed" }],
] as const)("passes over %s", ([, time, options]) =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    const { next } = yield* watch();
    yield* endRun(time, options);
    yield* endRun("23:30:00");
    expect(yield* next).toEqual([threadId, iso("23:30:00"), false]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("passes over a finish while quiet hours are off", () =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    const { next } = yield* watch(layerOffAtFirst);
    yield* endRun("23:00:00");
    yield* endRun("23:30:00");
    expect(yield* next).toEqual([threadId, iso("23:30:00"), false]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("waits for background work, but not for a command such as a dev server", () =>
  Effect.gen(function* () {
    yield* createThread(threadId);
    yield* createThread(otherThread);
    const { next } = yield* watch();
    yield* endRun("23:00:00", {
      unfinished: { type: "dynamic_tool", toolName: "deep_research", input: {} },
    });
    yield* endRun("23:10:00", {
      thread: otherThread,
      unfinished: { type: "command_execution", input: "vp run dev" },
    });
    expect(yield* next).toEqual([otherThread, iso("23:10:00"), false]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("passes over a subagent, a deleted thread and a run that was rolled back", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread(threadId);
    const deleted = ThreadId.make("thread:deleted");
    yield* createThread(deleted);
    const child = ThreadId.make("thread:child");
    const { thread: parentThread } = yield* projections.getThreadRecords(threadId, []);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("child:created"),
          type: "thread.created",
          threadId: child,
          occurredAt: at("22:30:00"),
          payload: makeSubagentChildThread({
            parentThread,
            childThreadId: child,
            parentNodeId: NodeId.make("node:child"),
            activeProviderThreadId: null,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            title: "Child",
            now: at("22:30:00"),
            createdBy: "agent",
            creationSource: "mcp",
          }),
        },
      ],
    });
    // All of these are read again by the start, by which time two of them no longer count.
    yield* endRun("23:00:00", { thread: child });
    yield* endRun("23:01:00", { thread: deleted });
    yield* runOrchestratorV2Scenario({
      name: "delete a thread",
      commands: [
        {
          type: "thread.delete",
          commandId: CommandId.make("delete:thread"),
          threadId: deleted,
        },
      ],
      projectionThreadIds: [],
    });
    const undone = yield* endRun("23:02:00");
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("undone:rolled-back"),
          type: "run.updated",
          threadId,
          runId: undone.id,
          occurredAt: at("23:03:00"),
          payload: { ...undone, status: "rolled_back" },
        },
      ],
    });
    yield* endRun("23:30:00");
    const { next } = yield* watch();
    expect(yield* next).toEqual([threadId, iso("23:30:00"), false]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("still lists the night's finishes once after a restart, with one the stop cut off", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-night-" });
    yield* createThread(threadId);
    yield* createThread(otherThread);
    /** One server run: starts, does `during`, waits for one change to the list, and stops. */
    const serve = <E, R>(during: Effect.Effect<unknown, E, R>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(
            NightFinished.layer.pipe(
              Layer.provideMerge(ReadyToTry.layer),
              Layer.provide(ProcessRunner.layer),
              Layer.provide(ServerEnvironment.layer),
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provide(ServerConfig.ServerConfig.layerTest(process.cwd(), baseDir)),
            ),
          );
          const store = Context.get(context, ReadyToTry.ReadyToTry);
          const changed = yield* Queue.unbounded<ThreadId>();
          yield* store.changes.pipe(
            Stream.runForEach((id) => Queue.offer(changed, id)),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Context.get(context, NightFinished.NightFinished).start();
          yield* during;
          yield* Queue.take(changed);
          return (yield* store.list).map((entry) => [
            entry.threadId,
            entry.source,
            entry.reportedAt,
            entry.failed,
          ]);
        }),
      );

    expect(yield* serve(endRun("23:00:00"))).toEqual([[threadId, "night", iso("23:00:00"), false]]);
    yield* endRun("23:20:00", { thread: otherThread, status: "failed" });
    expect(yield* serve(Effect.void)).toEqual([
      [threadId, "night", iso("23:00:00"), false],
      [otherThread, "night", iso("23:20:00"), true],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

// Checked by the type check, not at run time. The store is a reference, which no layer type shows,
// so this looks for the listener that is wired in with it.
it("is wired into the composed server together with the store", () => {
  expectTypeOf<
    Extract<Layer.Success<typeof layerRuntimeCoreDependenciesBase>, NightFinished.NightFinished>
  >().not.toBeNever();
});

it.effect("does not stop the server when it cannot start", () =>
  Effect.gen(function* () {
    const layerBrokenLog = Layer.effect(
      EventSink.EventSinkV2,
      Effect.map(EventSink.EventSinkV2, (eventSink) => ({
        ...eventSink,
        latestSequence: () => Effect.die(new Error("no event log")),
      })),
    );
    const context = yield* Layer.build(
      NightFinished.layer.pipe(
        Layer.provide(Layer.merge(layerBrokenLog, ServerSettings.layerTest())),
      ),
    );
    const start = Context.get(context, NightFinished.NightFinished).start();
    expect(Exit.isSuccess(yield* Effect.exit(start))).toBe(true);
  }).pipe(Effect.provide(layerTest)),
);
