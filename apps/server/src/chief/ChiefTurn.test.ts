import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeRun,
  makeMessage,
  messageUpdatedEvent,
  makeProviderThread,
  providerThreadUpdatedEvent,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { HardRulesSlot, layerInstall as hardRulesLayer } from "../coordinator/HardRules.ts";
import { ThreadRoleSlot, type ThreadRole } from "../coordinator/ThreadRole.ts";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ToolCallGate } from "../orchestration-v2/ToolCallGate.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { unavailable } from "./ChiefService.ts";
import * as ChiefTurn from "./ChiefTurn.ts";
import * as Services from "./services.ts";

const chiefId = ThreadId.make("chief");
const targetId = ThreadId.make("target");
const environmentId = EnvironmentId.make("here");
const now = DateTime.makeUnsafe("2026-12-30T12:00:00.000Z");
const run = makeRun(chiefId, RunId.make("chief:first"), now, { status: "running" });

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const folder = path.join(dir, "chief");
  const outside = path.join(dir, "outside");
  yield* fs.makeDirectory(folder);
  yield* fs.makeDirectory(outside);
  yield* fs.writeFileString(path.join(outside, "file"), "");
  yield* fs.symlink(outside, path.join(folder, "alias"));

  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const threads = Layer.unwrap(
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- uses the real shell projection without booting the provider runtime.
      return Layer.mock(ThreadManagementService)({
        getThreadShell: (id) => projection.getThreadShell(id).pipe(Effect.orDie),
        getThreadRecords: (id, fields, filter) =>
          projection.getThreadRecords(id, fields, filter).pipe(Effect.orDie),
        getMessagesById: (id, ids) => projection.getMessagesById(id, ids).pipe(Effect.orDie),
        streamReactorEvents: () => Stream.fromQueue(events),
      });
    }),
  );

  const live = ChiefTurn.layer.pipe(
    Layer.provideMerge(threads),
    Layer.provideMerge(
      Layer.mergeAll(
        ChiefTurn.toolGateLayer,
        ServerSettings.layerTest({ chiefThreadId: chiefId }),
        Layer.succeed(Services.ChiefService, {
          ...unavailable,
          current: Effect.succeed({ threadId: chiefId, environmentId, on: true }),
          folder: Effect.succeed(folder),
        }),
        Layer.succeed(ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        EventSink.layer,
        CoordinatorStore.layer,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeCrypto.layerDigest)),
  );
  return { live, events };
});

const withFixture = <A, E, R>(
  test: (fx: Effect.Success<typeof fixture>) => Effect.Effect<A, E, R>,
) => fixture.pipe(Effect.flatMap(test), Effect.provide(NodeServices.layer));

it.effect(
  "refuses the sixth look-up only in that run and leaves Chief's handoffs and helpers available",
  () =>
    withFixture(({ live }) =>
      Effect.gen(function* () {
        const gate = yield* ToolCallGate;
        const ask = (change: Partial<Parameters<typeof gate.check>[0]> = {}) =>
          Effect.succeed({
            threadId: chiefId,
            runId: run.id,
            toolName: "WebSearch",
            toolInput: { query: "news" },
            fromHelper: false,
            ...change,
          }).pipe(Effect.flatMap(gate.check), Effect.orDie);

        const gates = (threadId: ThreadId) =>
          Effect.succeed(threadId).pipe(Effect.flatMap(gate.gates), Effect.orDie);
        expect(yield* gates(chiefId)).toBe(true);
        expect(yield* gates(targetId)).toBe(false);
        for (const toolName of [
          "t3_environment_preferences_update",
          "mcp__t3-code__t3_mcp_server_update",
        ]) {
          expect(yield* ask({ toolName })).toEqual({
            allow: false,
            reason: expect.stringContaining("chief_change_setting"),
          });
          expect(yield* ask({ toolName, threadId: targetId })).toEqual({ allow: true });
        }
        for (const toolName of ["t3_project_update", "mcp__t3-code__t3_theme_set"]) {
          expect(yield* ask({ toolName })).toEqual({
            allow: false,
            reason: expect.stringContaining("Settings"),
          });
          expect(yield* ask({ toolName, threadId: targetId })).toEqual({ allow: true });
        }
        expect(
          yield* ask({
            toolName: "Read",
            toolInput: { file_path: "alias/file" },
            fromHelper: true,
          }),
        ).toEqual({ allow: true });
        const five = yield* Effect.all(
          Array.from({ length: 5 }, () => ask()),
          { concurrency: 5 },
        );
        expect(five).toEqual(Array.from({ length: 5 }, () => ({ allow: true })));
        expect(yield* ask()).toEqual({
          allow: false,
          reason:
            "Five look-ups used in this turn. Answer now, or hand the rest to a coordinator or a helper.",
        });
        for (const toolName of [
          "mcp__t3-code__chief_overview",
          "mcp__t3-code__t3_thread_send",
          "Agent",
        ]) {
          expect(yield* ask({ toolName })).toEqual({ allow: true });
        }
        expect(
          yield* ask({
            toolName: "Read",
            toolInput: { file_path: "alias/file" },
            fromHelper: true,
          }),
        ).toEqual({ allow: true });
        expect(yield* ask({ toolName: "Edit", toolInput: { file_path: "alias/file" } })).toEqual({
          allow: false,
          reason: "Chief doesn't change files. Hand this to a coordinator.",
        });
        expect(yield* ask({ threadId: targetId })).toEqual({ allow: true });
        const next = RunId.make("chief:next");
        for (let index = 0; index < 5; index++) {
          expect(yield* ask({ runId: next })).toEqual({ allow: true });
        }
        expect(yield* ask({ runId: next })).toMatchObject({ allow: false });
      }).pipe(Effect.provide(live)),
    ),
);

it.effect("checks agent-run chats and native helpers while only gating Chief handoffs", () =>
  withFixture(({ live }) => {
    const roles = new Map<ThreadId, ThreadRole>([
      [chiefId, "chief"],
      [targetId, "agent-chat"],
      [ThreadId.make("coordinator"), "coordinator"],
      [ThreadId.make("helper"), "helper"],
      [ThreadId.make("own"), "own-chat"],
    ]);
    const unknown = ThreadId.make("unknown");
    const roleLayer = Layer.succeed(ThreadRoleSlot, {
      current: (thread) => Effect.succeed(roles.get(thread.id) ?? null),
    });
    const slotLayer = Layer.succeed(HardRulesSlot, { current: null });
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const gate = yield* ToolCallGate;
      yield* sink.write({
        events: [...roles.keys(), unknown].map((id) =>
          threadCreatedEvent(`thread:${id}`, makeThread(id, now)),
        ),
      });
      const ask = (threadId: ThreadId, fromHelper = false) =>
        Effect.succeed({
          threadId,
          runId: run.id,
          toolName: "Bash",
          toolInput: { command: "git worktree remove x" },
          fromHelper,
        }).pipe(Effect.flatMap(gate.check));

      for (const [id, role] of roles) {
        const verdict = yield* ask(id, role === "agent-chat");
        expect(verdict).toEqual(
          role === "own-chat"
            ? { allow: true }
            : { allow: false, reason: expect.stringContaining("agents do not delete worktrees") },
        );
        expect(yield* gate.gates(id)).toBe(role === "chief");
      }
      expect(yield* ask(unknown)).toEqual({ allow: true });

      const lookup = (threadId: ThreadId) =>
        gate.check({
          threadId,
          runId: run.id,
          toolName: "WebSearch",
          toolInput: { query: "news" },
          fromHelper: false,
        });
      for (let index = 0; index < 5; index++) {
        expect(yield* lookup(chiefId)).toEqual({ allow: true });
      }
      expect(yield* lookup(chiefId)).toMatchObject({ allow: false });
      expect(yield* lookup(targetId)).toEqual({ allow: true });
    }).pipe(
      Effect.provide(
        hardRulesLayer.pipe(
          Layer.provide(roleLayer),
          Layer.provideMerge(live),
          Layer.provideMerge(slotLayer),
        ),
      ),
    );
  }),
);

it.effect("allows a Chief shell call when the hard rules die or time out", () =>
  withFixture(({ live }) => {
    const slot: (typeof HardRulesSlot)["Service"] = {
      current: () => Effect.die("role source unavailable"),
    };
    const slotLayer = Layer.succeed(HardRulesSlot, slot);
    return Effect.gen(function* () {
      const gate = yield* ToolCallGate;
      const input = {
        threadId: chiefId,
        runId: run.id,
        toolName: "Bash",
        toolInput: { command: "git worktree remove x" },
        fromHelper: false,
      };
      expect(yield* gate.gates(chiefId)).toBe(true);
      expect(yield* gate.check(input)).toEqual({ allow: true });

      const reading = yield* Deferred.make<void>();
      slot.current = () => Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never));
      const pending = yield* gate.check(input).pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(pending)).toEqual({ allow: true });
    }).pipe(Effect.provide(live.pipe(Layer.provide(slotLayer))));
  }),
);

it.effect("stores each chat under the message Chief was answering when it called the tool", () =>
  withFixture(({ live }) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService;
      const turn = yield* Services.ChiefTurn;
      const gate = yield* ToolCallGate;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const next = makeRun(chiefId, RunId.make("chief:next"), now, {
        ordinal: 2,
        status: "running",
      });

      yield* sink.write({
        events: [
          threadCreatedEvent("chief:thread", makeThread(chiefId, now)),
          runEvent("chief:first-start", "run.created", run),
        ],
      });
      const record = yield* ChiefTurn.captureHandoff(gate, threads, turn, chiefId);
      if (record === undefined) return yield* Effect.die("Chief's running turn was not found");
      yield* sink.write({
        events: [
          runEvent("chief:first-end", "run.updated", {
            ...run,
            status: "completed",
            completedAt: now,
          }),
          runEvent("chief:next-start", "run.created", next),
        ],
      });

      const local = { environmentId, threadId: targetId };
      const linked = { environmentId: EnvironmentId.make("linked"), threadId: targetId };
      yield* Effect.all([record([local]), record([linked, local])], { concurrency: 2 });
      const saved = Option.getOrThrow(yield* store.getRecord("chief-handed-on", run.userMessageId));
      expect(saved.body.messageId).toBe(run.userMessageId);
      expect(saved.body.threads).toHaveLength(2);
      expect(saved.body.threads).toEqual(expect.arrayContaining([local, linked]));
      expect(yield* store.getRecord("chief-handed-on", next.userMessageId)).toEqual(Option.none());
    }).pipe(Effect.provide(live)),
  ),
);

it.effect(
  "waits for background work and attributes the final automatic turn to the original launch",
  () =>
    withFixture(({ live, events }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.epochMilliseconds);
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* CoordinatorStore.CoordinatorStore;
        const providerThreadId = ProviderThreadId.make("worker");
        const target = makeThread(targetId, now, {
          createdBy: "agent",
          launchedFrom: { threadId: chiefId },
          activeProviderThreadId: providerThreadId,
        });
        const provider = makeProviderThread(targetId, providerThreadId, now);
        const first = makeRun(targetId, RunId.make("launch"), now, { providerThreadId });
        const end = DateTime.addDuration(now, "2 minutes");
        const last = makeRun(targetId, RunId.make("follow"), end, { ordinal: 2, providerThreadId });
        const complete = (turn: typeof first) => runEvent(turn.id, "run.updated", turn);
        yield* sink.write({
          events: [
            threadCreatedEvent("target", target),
            runEvent("start", "run.created", first),
            providerThreadUpdatedEvent("working", {
              ...provider,
              pendingBackgroundTasks: [
                { taskId: "build", kind: "command", awaited: true, runId: first.id },
              ],
            }),
          ],
        });
        const rows = store.listRecords({ kind: "chief-finished", limit: 100 });
        yield* Queue.offer(events, complete(first));
        yield* TestClock.adjust("1 minute");
        expect(yield* rows).toEqual([]);
        yield* sink.write({
          events: [
            providerThreadUpdatedEvent("settled", { ...provider, pendingBackgroundTasks: [] }),
            runEvent("wake", "run.created", last),
            messageUpdatedEvent(
              "notification",
              makeMessage(targetId, last.userMessageId, end, {
                runId: last.id,
                role: "user",
                createdBy: "agent",
                creationSource: "server",
                notification: {
                  source: { kind: "background_task" },
                  outcome: "updated",
                  summary: "Built",
                },
              }),
            ),
          ],
        });
        yield* Queue.offerAll(events, [complete(last), complete(last)]);
        yield* TestClock.adjust("1 minute");
        expect((yield* rows).map(({ body }) => body)).toEqual([
          expect.objectContaining({ threadId: targetId, at: DateTime.formatIso(end) }),
        ]);
      }).pipe(Effect.provide(live)),
    ),
);

it.effect(
  "records completed work launched by Chief or the coordinator once and expires old entries",
  () =>
    withFixture(({ live, events }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now.epochMilliseconds);
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* CoordinatorStore.CoordinatorStore;
        const turn = yield* Services.ChiefTurn;
        const coordinatorId = ThreadId.make("coordinator");
        const first = makeThread(targetId, now, {
          createdBy: "agent",
          launchedFrom: { threadId: chiefId },
        });
        const second = makeThread(ThreadId.make("coordinator-target"), now, {
          createdBy: "agent",
          launchedFrom: { threadId: coordinatorId },
        });
        yield* store.putSetting("coordinatorThreadId", coordinatorId, DateTime.formatIso(now));
        const ordinary = makeThread(ThreadId.make("ordinary"), now);
        yield* sink.write({
          events: [
            threadCreatedEvent("first", first),
            threadCreatedEvent("second", second),
            threadCreatedEvent("ordinary", ordinary),
          ],
        });

        const changes = yield* store.subscribeRecordChanges;
        const received = yield* Stream.runCollect(
          changes.pipe(
            Stream.filter((kind) => kind === "chief-finished"),
            Stream.take(2),
          ),
        ).pipe(Effect.forkScoped);
        const completed = [ordinary, first, second].map(({ id }) =>
          makeRun(id, RunId.make(`completed:${id}`), now),
        );
        yield* Queue.offerAll(
          events,
          completed.map((ended) => runEvent(ended.id, "run.updated", ended)),
        );
        yield* Fiber.join(received);
        const rows = yield* store.listRecords({ kind: "chief-finished", limit: 100 });
        expect(rows.map(({ body }) => body.threadId).toSorted()).toEqual(
          [first.id, second.id].toSorted(),
        );
        const body = rows.find(({ body }) => body.threadId === first.id)!.body;
        yield* turn.finished({ ...body, title: "Duplicate" });
        expect(yield* store.listRecords({ kind: "chief-finished", limit: 100 })).toEqual(rows);
        yield* TestClock.adjust("31 days");
        yield* turn.finished(body);
        expect(yield* store.listRecords({ kind: "chief-finished", limit: 100 })).toEqual([]);
      }).pipe(Effect.provide(live)),
    ),
);
