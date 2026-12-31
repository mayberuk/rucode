import { expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as McpSchema from "effect/ai/McpSchema";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import { McpInvocationContext, type McpInvocationScope } from "./McpInvocationContext.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

const chatScope = (runtimeMode: RuntimeMode) =>
  Effect.gen(function* () {
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(`chat-${runtimeMode}`);
    const now = yield* DateTime.now;
    yield* events.write({
      events: [
        {
          id: EventId.make(`seed:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project"),
            title: "Chat",
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
      ],
    });
    return {
      ...client,
      requestNamespace: `chat:${threadId}`,
      client: undefined,
      thread: {
        threadId,
        providerSessionId: `session:${threadId}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
    } satisfies McpInvocationScope;
  });

it.effect("only a full-access chat can give a scheduled task a check", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    // Below full access itself, so a supervised chat is not refused for the task's own modes.
    const [saved] = (yield* schedules.list()).tasks;
    yield* schedules.upsert({ ...saved!, runtimeMode: "approval-required" });
    const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));
    const set = (scope: McpInvocationScope, checkScript: string | null) =>
      mcp
        .updateScheduledTask(scope, { scheduledTaskId: id, checkScript })
        .pipe(Effect.result, Effect.map(Result.isSuccess));
    const check = Effect.map(schedules.list(), ({ tasks }) => ({
      script: tasks[0]?.gateScript,
      reportsBroken: tasks[0]?.gateReportsBroken,
    }));

    expect(yield* set(client, "exit 1")).toBe(false);
    const supervised = yield* chatScope("auto-accept-edits");
    expect(yield* set(supervised, "exit 1")).toBe(false);
    expect(yield* check).toEqual({ script: undefined, reportsBroken: undefined });
    const full = yield* chatScope("full-access");
    // The task still runs supervised, so a check saved now would be refused on every run.
    expect(yield* set(full, "exit 1")).toBe(false);
    yield* schedules.upsert({ ...saved!, runtimeMode: "full-access" });
    expect(yield* set(full, "exit 1")).toBe(true);
    expect(yield* check).toEqual({ script: "exit 1", reportsBroken: true });
    expect(yield* set(full, null)).toBe(true);
    expect(yield* check).toEqual({ script: undefined, reportsBroken: undefined });
  }).pipe(Effect.provide(layerCore)),
);

it.effect("only Chief or a full-access coordinator can change a scheduled check's mode", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const full = yield* chatScope("full-access");
    const coordinator = { ...full, coordinatorRole: "coordinator" as const };
    const chief = { ...full, chiefThreadId: full.thread.threadId };
    const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));
    const set = (scope: McpInvocationScope, checkMode: "compare" | null) =>
      mcp.updateScheduledTask(scope, { scheduledTaskId: id, checkMode });

    expect(Result.isFailure(yield* Effect.result(set(coordinator, "compare")))).toBe(true);
    yield* mcp.updateScheduledTask(full, { scheduledTaskId: id, checkScript: "hourly-check" });
    expect(Result.isFailure(yield* Effect.result(set(full, "compare")))).toBe(true);

    expect(yield* set(coordinator, "compare")).toMatchObject({
      checkScript: "hourly-check",
      checkMode: "compare",
    });
    expect((yield* schedules.list()).tasks[0]?.checkMode).toBe("compare");
    expect(yield* set(chief, null)).toMatchObject({ checkScript: "hourly-check" });
    expect((yield* schedules.list()).tasks[0]?.checkMode).toBeUndefined();
  }).pipe(Effect.provide(layerCore)),
);

it.effect("a coordinator's subagent cannot change the scheduled check mode", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const full = yield* chatScope("full-access");
    const [saved] = (yield* schedules.list()).tasks;
    yield* schedules.upsert({ ...saved!, gateScript: "hourly-check" });
    const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));
    const result = yield* mcp
      .updateScheduledTask(
        { ...full, thread: { ...full.thread, subagent: true }, coordinatorRole: "coordinator" },
        { scheduledTaskId: id, checkMode: "compare" },
      )
      .pipe(Effect.result);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { message: "Only a full-access Chief or coordinator can change the check mode." },
    });
  }).pipe(Effect.provide(layerCore)),
);

it.effect("a supervised coordinator cannot change the check mode of a supervised task", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const supervised = yield* chatScope("auto-accept-edits");
    const [saved] = (yield* schedules.list()).tasks;
    yield* schedules.upsert({
      ...saved!,
      runtimeMode: "approval-required",
      gateScript: "hourly-check",
    });
    const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));
    const result = yield* mcp
      .updateScheduledTask(
        { ...supervised, coordinatorRole: "coordinator" },
        { scheduledTaskId: id, checkMode: "compare" },
      )
      .pipe(Effect.result);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { message: "Only a full-access Chief or coordinator can change the check mode." },
    });
  }).pipe(Effect.provide(layerCore)),
);

it.effect(
  "a full-access coordinator cannot change the check mode for a supervised bound chat",
  () =>
    Effect.gen(function* () {
      const { schedules, id } = yield* fixture;
      const full = yield* chatScope("full-access");
      const supervised = yield* chatScope("auto-accept-edits");
      const [saved] = (yield* schedules.list()).tasks;
      yield* schedules.upsert({
        ...saved!,
        threadId: supervised.thread.threadId,
        threadMode: "continue",
        gateScript: "hourly-check",
      });
      const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));
      const result = yield* mcp
        .updateScheduledTask(
          { ...full, coordinatorRole: "coordinator" },
          { scheduledTaskId: id, checkMode: "compare" },
        )
        .pipe(Effect.result);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          message: expect.stringContaining("the chat it wakes has less than full access"),
        },
      });
    }).pipe(Effect.provide(layerCore)),
);

it.effect("a mode change is refused when the check script changes before saving", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const full = yield* chatScope("full-access");
    const [saved] = (yield* schedules.list()).tasks;
    yield* schedules.upsert({ ...saved!, gateScript: "first-check", checkMode: "compare" });
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      upsert: (input) =>
        schedules
          .upsert({ ...saved!, gateScript: "replacement-check" })
          .pipe(Effect.andThen(schedules.upsert(input))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(
          { ...full, coordinatorRole: "coordinator" },
          { scheduledTaskId: id, checkMode: "decide" },
        ),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining("The check script changed before saving") },
    });
    expect(yield* schedules.find(id)).toMatchObject({
      gateScript: "replacement-check",
      checkMode: "compare",
    });
  }).pipe(Effect.provide(layerCore)),
);

it.effect("an ordinary chat is not offered the scheduled check mode tool", () =>
  Effect.gen(function* () {
    const full = yield* chatScope("full-access");
    const enabled = Context.getOrUndefined(
      OrchestratorToolkit.tools.schedule_task_check_mode.annotations,
      McpSchema.EnabledWhen,
    );
    const offered = (scope: McpInvocationScope) =>
      Effect.sync(
        () => enabled?.({ protocolVersion: "2025-06-18", capabilities: {} }) ?? true,
      ).pipe(Effect.provideService(McpInvocationContext, scope));
    expect(yield* offered(full)).toBe(false);
    expect(yield* offered({ ...full, coordinatorRole: "coordinator" })).toBe(true);
  }).pipe(Effect.provide(layerCore)),
);

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);
