import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { WorkflowHook, WorkflowRun } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorkflowHandlers from "./handlers.ts";
import { WorkflowToolkit } from "./tools.ts";

const fullAccess = { sessionId: "session-1", label: "t3 CLI", access: "full-access" } as const;
const supervised = { sessionId: "session-2", label: "Bot", access: "approval-required" } as const;

const handlersWith = (
  workflows: Partial<Workflows.Workflows["Service"]>,
  scope: Partial<McpInvocationContext.McpInvocationScope> = {},
) =>
  McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:workflow"),
          requestNamespace: "client:workflow",
          thread: undefined,
          client: fullAccess,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...scope,
        }),
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        ),
      ),
    ),
  );

type WorkflowCallInput = { readonly [key: string]: Schema.Json };

const makeRun = (runId: string): WorkflowRun => ({
  runId,
  workflow: "review",
  version: 1,
  title: runId,
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: "2026-11-20T00:00:00.000Z",
});

const emptyRun = { run: makeRun("run-1"), steps: [], references: [], questions: [] };
const call = (input: WorkflowCallInput) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkflowToolkit;
    return yield* toolkit.handle("t3_workflow", input).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

const changes: ReadonlyArray<WorkflowCallInput> = [
  { action: "start", workflow: "release", idempotencyKey: "trial" },
  { action: "signal", runId: "run-1", wait: "review", value: { choice: "yes" } },
  { action: "resume", runId: "run-1" },
  { action: "cancel", runId: "run-1" },
  { action: "withdraw", runId: "run-1", wait: "review" },
  { action: "store_set", key: "switch", value: true },
  { action: "store_delete", key: "switch" },
];

it.effect("a caller below the broadest mode reads runs but does not start or change them", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    const reach = (name: string) => () => Effect.sync(() => void reached.push(name));
    const results = yield* Effect.forEach(
      [...changes, { action: "list" as const }, { action: "questions" as const }],
      call,
    ).pipe(
      Effect.provide(
        handlersWith(
          {
            start: () => Effect.sync(() => (reached.push("start"), { runId: "run-1" })),
            signal: () => Effect.sync(() => (reached.push("signal"), "delivered" as const)),
            resume: reach("resume"),
            cancel: reach("cancel"),
            withdraw: () => Effect.sync(() => (reached.push("withdraw"), "withdrawn" as const)),
            storeSet: reach("storeSet"),
            storeDelete: reach("storeDelete"),
            list: () => Effect.succeed([]),
            questions: Effect.succeed([]),
          },
          { client: supervised },
        ),
      ),
    );
    for (const result of results.slice(0, changes.length)) {
      expect(result).toMatchObject({ code: "capability_denied" });
    }
    expect(reached).toEqual([]);
    expect(results.slice(changes.length)).toEqual([
      { runs: [], leftOut: 0, more: false },
      { questions: [] },
    ]);
  }),
);

it.effect("hook paths go only to a caller at the broadest mode", () =>
  Effect.gen(function* () {
    const hooks: ReadonlyArray<WorkflowHook> = [
      { workflow: "release", name: "push", path: "/api/hooks/wf-release.push/token" },
    ];
    const read = (client: McpInvocationContext.McpClientCaller) =>
      call({ action: "hooks" }).pipe(
        Effect.provide(handlersWith({ hooks: Effect.succeed(hooks) }, { client })),
      );
    expect(yield* read(fullAccess)).toEqual({ hooks });
    const refused = yield* read(supervised);
    expect(refused).toMatchObject({ code: "capability_denied" });
    expect(JSON.stringify(refused)).not.toContain("token");
  }),
);

it.effect("under an administrator's ceiling, a caller at the ceiling starts runs", () =>
  Effect.gen(function* () {
    const start: WorkflowCallInput = {
      action: "start",
      workflow: "release",
      idempotencyKey: "trial",
    };
    const started: Array<string> = [];
    const workflows = {
      start: (name: string) => Effect.sync(() => (started.push(name), { runId: "run-1" })),
      get: () => Effect.succeed(emptyRun),
    };
    const narrowedTo = (runtimeMode: "auto" | "approval-required") => ({
      runtimeModeCeiling: "auto" as const,
      client: { ...fullAccess, narrowedTo: { runtimeMode, interactionMode: "default" as const } },
    });
    expect(
      yield* call(start).pipe(Effect.provide(handlersWith(workflows, narrowedTo("auto")))),
    ).toEqual(emptyRun);
    expect(started).toEqual(["release"]);
    expect(
      yield* call(start).pipe(
        Effect.provide(handlersWith(workflows, narrowedTo("approval-required"))),
      ),
    ).toMatchObject({ code: "capability_denied" });
    expect(started).toEqual(["release"]);
  }),
);

it.effect(
  "the server refuses a thread's call, so no answer sent through the tool lacks a client",
  () =>
    Effect.gen(function* () {
      const named: Array<string | undefined> = [];
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:workflow"),
        requestNamespace: "client:workflow",
        thread: undefined,
        client: fullAccess,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      };
      const thread = {
        threadId: ThreadId.make("thread:triage"),
        providerSessionId: "provider:triage",
        providerInstanceId: ProviderInstanceId.make("codex"),
      };
      const result = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const answer = (invocation: McpInvocationContext.McpInvocationScope) =>
          server
            .callTool({
              name: "t3_workflow",
              arguments: {
                action: "signal",
                runId: "run-1",
                wait: "review",
                value: { choice: "Yes" },
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(
                McpSchema.McpServerClient,
                McpSchema.McpServerClient.of({
                  clientId: 1,
                  protocolVersion: "2025-06-18",
                  clientCapabilities: {},
                  clientInfo: { name: "workflow-test", version: "1" },
                  initializePayload: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "workflow-test", version: "1" },
                  },
                  getClient: Effect.die("unused"),
                }),
              ),
            );
        // A full-access thread with every capability, and with or without a client beside it.
        const refusals = yield* Effect.forEach(
          [
            { ...scope, client: undefined, thread },
            { ...scope, thread },
          ],
          (invocation) => answer(invocation).pipe(Effect.flip),
        );
        const sent = yield* answer(scope);
        return { refusals: refusals.map((error) => error.message), sent: sent.isError };
      }).pipe(
        Effect.provide(
          McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provide(
              Layer.succeed(
                Workflows.Workflows,
                Workflows.Workflows.of({
                  ...Workflows.disabled,
                  signal: (_address, _value, options) =>
                    Effect.sync(() => (named.push(options.answeredBy), "delivered" as const)),
                }),
              ),
            ),
          ),
        ),
      );
      expect(result.refusals).toEqual([
        "Tool 't3_workflow' not found",
        "Tool 't3_workflow' not found",
      ]);
      expect(result.sent).toBe(false);
      expect(named).toEqual(["t3 CLI"]);
    }),
);

it.effect("a status filter lists only that status in store order and passes through before", () =>
  Effect.gen(function* () {
    const runs = ["r1", "r2", "r3"].map((id) => ({ ...makeRun(id), status: "skipped" as const }));
    const workflows: Partial<Workflows.Workflows["Service"]> = {
      list: (filter) =>
        Effect.sync(() => {
          expect(filter).toEqual({
            status: "skipped",
            tag: "review",
            subject: "thread-1",
            before: "r0",
            limit: 501,
          });
          return runs;
        }),
      get: () => Effect.die("The status-filtered list validates its own cursor"),
    };
    const listed = yield* call({
      action: "list",
      status: "skipped",
      tag: "review",
      subject: "thread-1",
      before: "r0",
      limit: 2,
    }).pipe(Effect.provide(handlersWith(workflows)));
    expect(listed).toEqual({ runs: runs.slice(0, 2), leftOut: 1, more: true });
  }),
);

it.effect("an unknown before fails with the run lookup error", () =>
  Effect.gen(function* () {
    const result = yield* call({ action: "list", before: "unknown" }).pipe(
      Effect.provide(
        handlersWith({
          get: (id) => {
            expect(id).toBe("unknown");
            return Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId: id }));
          },
          list: () => Effect.die("An unknown cursor cannot list any runs"),
        }),
      ),
    );
    expect(result).toMatchObject({
      code: "invalid_request",
      message: "Workflow run unknown was not found.",
    });
  }),
);

it.effect("a status-filtered list returns the service's cursor error", () =>
  Effect.gen(function* () {
    const result = yield* call({ action: "list", status: "paused", before: "unknown" }).pipe(
      Effect.provide(
        handlersWith({
          get: () => Effect.die("The status-filtered list validates its own cursor"),
          list: (filter) => {
            expect(filter).toEqual({ status: "paused", before: "unknown", limit: 501 });
            return Effect.fail(
              new Workflows.WorkflowInputError({
                problem: "No run unknown to list after.",
              }),
            );
          },
        }),
      ),
    );
    expect(result).toMatchObject({
      code: "invalid_request",
      message: "No run unknown to list after.",
    });
  }),
);
