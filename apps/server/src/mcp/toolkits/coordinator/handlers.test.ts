import { DRIVER_START_CHECK } from "@t3tools/provider-core/server/runtimeInstructions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  type CoordinatorErrorReason,
  OverviewResult,
} from "@t3tools/contracts/coordinator";
import type { OrchestratorMcpThreadSendInput } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import { ChiefDirectory } from "../../../chief/services.ts";
import { requireRole } from "./callerRole.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../../../persistence/CoordinatorStore.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { WorkReading } from "../../../promises/WorkReading.ts";
import { advertisedJsonSchema } from "../../advertisedJsonSchema.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { ReadyToTry, type StoredReady } from "../../../questions/ReadyToTry.ts";
import * as CoordinatorHandlers from "./handlers.ts";
import * as CoordinatorHandover from "./handover.ts";
import { CoordinatorToolkit } from "./tools.ts";

type Service = CoordinatorService.CoordinatorService["Service"];
type Call = readonly [method: string, ...args: ReadonlyArray<unknown>];
type Script = Partial<Record<keyof Service, (...args: ReadonlyArray<never>) => unknown>>;

const coordinatorThread = ThreadId.make("coord-1");
const overseenThread = ThreadId.make("driver-1");
const otherThread = ThreadId.make("worker-1");
const strangerThread = ThreadId.make("stranger-1");

const threadScope = (
  threadId: ThreadId,
  coordinatorRole?: "coordinator" | "overseen",
  subagent?: true,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("coordinator-environment"),
  requestNamespace: `session-${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(subagent === undefined ? {} : { subagent }),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  ...(coordinatorRole === undefined ? {} : { coordinatorRole }),
});

const callers = {
  coordinator: threadScope(coordinatorThread, "coordinator"),
  overseen: threadScope(overseenThread, "overseen"),
  stranger: threadScope(strangerThread),
  coordinatorSubagent: threadScope(coordinatorThread, "coordinator", true),
  overseenSubagent: threadScope(overseenThread, "overseen", true),
  outsideClient: {
    ...threadScope(strangerThread),
    thread: undefined,
    client: { sessionId: "client-1", label: "Outside client", access: "full-access" as const },
  } satisfies McpInvocationContext.McpInvocationScope,
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "coordinator-handlers", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "coordinator-handlers", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const decodeOverview = Schema.decodeUnknownEffect(OverviewResult);
const declaredFailure = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const serviceError = (reason: CoordinatorErrorReason, detail: string) =>
  new CoordinatorError({ reason, detail });

const reached = { reason: "not_found", detail: "reached the service" } as const;

const METHODS = [
  "directory",
  "peerReport",
  "snapshot",
  "handoverContext",
  "oversee",
  "release",
  "reportStatus",
  "setStage",
  "setHold",
  "estimate",
  "raiseCall",
  "completeCall",
  "checkGrant",
  "recordCreation",
  "watch",
  "removeWatch",
  "upsertStandingOrder",
  "addStandingOrder",
  "activeStandingOrder",
  "retireStandingOrder",
  "gatherEvidence",
  "attachEvidence",
  "machine",
  "flags",
] as const;

const sendResult = (input: OrchestratorMcpThreadSendInput) => ({
  threadId: input.threadId,
  messageId: MessageId.make("message:sent"),
  runId: RunId.make(`run:${input.mode}`),
  status: "running" as const,
  delivery: input.mode === "steer" ? ("steered" as const) : ("started" as const),
});

// The testkit's layer builds a database-backed thread service, too slow for a harness per call.
const liveThreadsLayer = Layer.mock(ThreadManagement.ThreadManagementService)({
  getThreadShell: (threadId) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(threadId)),
});

// Every data method records its arguments and, unless a test scripts it, fails with `reached`, so
// "the role was accepted and the service was called" is observable without building large results.
const makeHarness = (script: Script = {}) => {
  const calls: Array<Call> = [];
  const sends: Array<OrchestratorMcpThreadSendInput> = [];
  const methods: Record<string, (...args: ReadonlyArray<unknown>) => unknown> = {
    remoteOversightOf: (threadId) =>
      Effect.succeed(
        threadId === otherThread
          ? {
              environmentId: "work",
              coordinatorName: "Work",
              matchedBy: "scope",
              createdAt: dueAt,
              releasedAt: null,
            }
          : null,
      ),
    isCoordinatorThread: (threadId) => Effect.succeed(threadId === coordinatorThread),
    // The coordinator also has a stale overseer link, which must not make it count as overseen.
    overseerOf: (threadId) =>
      Effect.succeed(
        threadId === overseenThread || threadId === coordinatorThread
          ? { threadId: coordinatorThread, title: "Coordinator" }
          : null,
      ),
  };
  for (const method of METHODS) {
    methods[method] = (...args) => {
      calls.push([method, ...args]);
      const scripted = script[method] as ((...a: ReadonlyArray<unknown>) => unknown) | undefined;
      return scripted === undefined
        ? Effect.fail(serviceError("not_found", reached.detail))
        : scripted(...args);
    };
  }
  const service = Layer.succeed(
    CoordinatorService.CoordinatorService,
    methods as unknown as Service,
  );
  const orchestrator = Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
    sendToThread: (_scope, input) => {
      sends.push(input);
      return Effect.succeed(sendResult(input));
    },
    readThread: () => Effect.succeed({ items: [], earlierPosition: null } as never),
  });
  const toolkit = McpHttpServer.toolkitRegistration(
    CoordinatorToolkit,
    CoordinatorHandlers.layer,
  ).pipe(
    Layer.provide(CoordinatorHandover.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(orchestrator),
    Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
    Layer.provide(liveThreadsLayer),
    Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
  );
  return {
    calls,
    sends,
    service,
    layer: toolkit.pipe(Layer.provide(service)),
    withoutCoordinator: toolkit,
  };
};

const withHarness = <A, E>(
  script: Script,
  body: (harness: {
    readonly calls: ReadonlyArray<Call>;
    readonly sends: ReadonlyArray<OrchestratorMcpThreadSendInput>;
    readonly service: Layer.Layer<CoordinatorService.CoordinatorService>;
  }) => Effect.Effect<A, E, McpServer.McpServer>,
) =>
  Effect.suspend(() => {
    const harness = makeHarness(script);
    return body(harness).pipe(Effect.provide(harness.layer));
  });

const call = (name: string, args: unknown, scope: McpInvocationContext.McpInvocationScope) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server.callTool({ name, arguments: args as Record<string, unknown> }),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

const visibleTools = (scope: McpInvocationContext.McpInvocationScope) =>
  Effect.forEach(Object.entries(CoordinatorToolkit.tools), ([name, tool]) => {
    const enabledWhen = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
    return Effect.provideService(
      Effect.sync(() => enabledWhen?.({ protocolVersion: "2025-06-18", capabilities: {} })),
      McpInvocationContext.McpInvocationContext,
      scope,
    ).pipe(Effect.map((visible) => [name, visible] as const));
  }).pipe(
    Effect.map((entries) =>
      entries
        .filter(([, visible]) => visible === true)
        .map(([name]) => name)
        .sort(),
    ),
  );

const dueAt = "2026-01-01T12:00:00.000Z";

const draft = {
  threadId: otherThread,
  class: "direction",
  question: "Ship the migration before the freeze?",
  options: [
    { key: "ship", label: "Ship now" },
    { key: "wait", label: "Wait for the freeze to lift" },
  ],
  recommended: "ship",
  why: [
    { text: "The migration is reversible.", source: { kind: "repo", ref: "a.ts", label: "a.ts" } },
    {
      text: "Nothing depends on it.",
      source: { kind: "common-sense", ref: "-", label: "judgment" },
    },
  ],
  rejected: [{ option: "wait", text: "Waiting costs a week." }],
  reverse: { reversible: true, how: "Revert the commit.", cost: "low", undoEstimate: null },
  evidence: [],
  evidenceNote: "none",
  comparison: null,
  dispatchDecision: null,
  grantRequest: null,
} as const;

// These do not fail with the service's error on a bare call, so they have their own tests.
type NewToolName =
  | "coordinator_peer_report"
  | "coordinator_directory"
  | "coordinator_message"
  | "coordinator_handover"
  | "coordinator_piece_wait";

const minimalArgs = {
  coordinator_report_status: { update: "Tests green.", needs: "nothing" },
  coordinator_overview: {},
  coordinator_handover_context: {},
  coordinator_oversee: { threadId: otherThread },
  coordinator_release: { threadId: otherThread },
  coordinator_set_stage: { threadId: otherThread, stage: "building" },
  coordinator_set_hold: { threadId: overseenThread, clear: true },
  coordinator_estimate: { threadId: otherThread, label: "CI done", dueAt },
  coordinator_raise_call: draft,
  coordinator_complete_call: { callId: "call_1", answerWhy: "Because." },
  coordinator_check_grant: { request: { action: "restart-rucode" }, record: false },
  coordinator_record_creation: { kind: "branch", path: "feature/x" },
  coordinator_watch: { label: "CI", condition: "CI finishes", dueAt },
  coordinator_unwatch: { id: "watch_1" },
  coordinator_standing_order: { text: "Always run tests.", scope: { kind: "all-overseen" } },
  coordinator_gather_evidence: { question: "Is it safe?", workTools: false },
  coordinator_attach_evidence: { items: [], noWorkToolEvidence: true },
  coordinator_machine: {},
  coordinator_flags: {},
} satisfies Record<Exclude<keyof typeof CoordinatorToolkit.tools, NewToolName>, unknown>;

const toolNames = Object.keys(minimalArgs) as ReadonlyArray<keyof typeof minimalArgs>;

const overseenTools = new Set(["coordinator_report_status", "coordinator_attach_evidence"]);
const eitherTools = new Set(["coordinator_set_hold", "coordinator_record_creation"]);
// Offered to every top-level thread, because a live session's tool list cannot change when the
// thread is put under a coordinator; the call itself still needs the overseen role.
const offeredToAnyThread = new Set(["coordinator_report_status"]);
const allowedCallers = (name: string): ReadonlyArray<keyof typeof callers> =>
  overseenTools.has(name)
    ? ["overseen"]
    : eitherTools.has(name)
      ? ["coordinator", "overseen"]
      : ["coordinator"];

const refusalDetail = (name: string) =>
  overseenTools.has(name)
    ? "only a thread the coordinator oversees may call this"
    : eitherTools.has(name)
      ? "only the coordinator thread or a thread the coordinator oversees may call this"
      : "only the coordinator thread may call this";

it("registers exactly the 24 coordinator tools", () => {
  expect(Object.keys(CoordinatorToolkit.tools).sort()).toEqual(
    [
      "coordinator_directory",
      "coordinator_peer_report",
      "coordinator_report_status",
      "coordinator_overview",
      "coordinator_piece_wait",
      "coordinator_handover_context",
      "coordinator_oversee",
      "coordinator_release",
      "coordinator_set_stage",
      "coordinator_set_hold",
      "coordinator_estimate",
      "coordinator_raise_call",
      "coordinator_complete_call",
      "coordinator_check_grant",
      "coordinator_record_creation",
      "coordinator_watch",
      "coordinator_unwatch",
      "coordinator_standing_order",
      "coordinator_gather_evidence",
      "coordinator_attach_evidence",
      "coordinator_machine",
      "coordinator_flags",
      "coordinator_message",
      "coordinator_handover",
    ].sort(),
  );
});

const visibleRole = (name: string) => (overseenTools.has(name) ? "overseen" : "coordinator");
const legitCaller = (name: string) =>
  overseenTools.has(name) ? callers.overseen : callers.coordinator;

const notFound = (name: string) => `Tool '${name}' not found`;

// Fails if a tool reaches the service for the wrong caller, refuses the right one, or is callable
// by a caller whose scope hides it. The scope role only hides tools (discovery); the handler
// re-checks the role against the service, so a forged or stale scope must still be refused.
it.effect("lets only the allowed roles reach the service", () =>
  Effect.forEach(
    toolNames,
    (name) =>
      Effect.gen(function* () {
        for (const [callerName, scope] of Object.entries(callers)) {
          if (!(allowedCallers(name) as ReadonlyArray<string>).includes(callerName)) continue;
          yield* withHarness({}, ({ calls }) =>
            Effect.gen(function* () {
              const result = yield* call(name, minimalArgs[name], scope);
              expect(declaredFailure(result), `${name} as ${callerName}`).toMatchObject(reached);
              expect(calls, `${name} as ${callerName}`).toHaveLength(1);
            }),
          );
        }
        const claimed = visibleRole(name);
        const forged: Array<readonly [string, McpInvocationContext.McpInvocationScope]> = [
          ["a stranger claiming the role", threadScope(strangerThread, claimed)],
          ...(overseenTools.has(name)
            ? ([
                ["the coordinator claiming overseen", threadScope(coordinatorThread, "overseen")],
              ] as const)
            : eitherTools.has(name)
              ? []
              : ([
                  [
                    "an overseen thread claiming coordinator",
                    threadScope(overseenThread, "coordinator"),
                  ],
                ] as const)),
        ];
        if (offeredToAnyThread.has(name)) {
          forged.push(
            ["a thread with no role", callers.stranger],
            ["the coordinator", callers.coordinator],
          );
        }
        for (const [label, scope] of forged) {
          yield* withHarness({}, ({ calls }) =>
            Effect.gen(function* () {
              const result = yield* call(name, minimalArgs[name], scope);
              expect(declaredFailure(result), `${name}: ${label}`).toMatchObject({
                reason: "grant_refused",
                detail: refusalDetail(name),
              });
              expect(calls, `${name}: ${label}`).toEqual([]);
            }),
          );
        }
        const hidden = offeredToAnyThread.has(name)
          ? [callers.coordinatorSubagent, callers.overseenSubagent, callers.outsideClient]
          : [
              callers.stranger,
              callers.coordinatorSubagent,
              callers.outsideClient,
              ...(overseenTools.has(name) ? [callers.coordinator] : [callers.overseen]),
            ].filter((scope) => !(eitherTools.has(name) && scope === callers.overseen));
        for (const scope of hidden) {
          yield* withHarness({}, ({ calls }) =>
            Effect.gen(function* () {
              const error = yield* Effect.flip(call(name, minimalArgs[name], scope));
              expect(error.message, name).toBe(notFound(name));
              expect(calls, name).toEqual([]);
            }),
          );
        }
      }),
    { discard: true },
  ),
);

it.effect(
  "records an overseen thread's status under its own id and returns the result unchanged",
  () =>
    Effect.forEach(
      [null, "dispatch-owns-stage", "done-needs-evidence", "passed-needs-evidence"] as const,
      (stageIgnored) =>
        withHarness(
          {
            reportStatus: () =>
              Effect.succeed({
                recorded: true,
                overseer: { threadId: coordinatorThread, title: "Coordinator" },
                stageIgnored,
                woke: true,
              }),
          },
          ({ calls }) =>
            Effect.gen(function* () {
              const result = yield* call(
                "coordinator_report_status",
                { stage: "done", step: "wrap up", update: "All merged.", needs: "review" },
                callers.overseen,
              );
              expect(result.isError).toBeFalsy();
              expect(result.structuredContent).toStrictEqual({
                recorded: true,
                overseer: { threadId: coordinatorThread, title: "Coordinator" },
                stageIgnored,
                woke: true,
              });
              expect(calls).toStrictEqual([
                [
                  "reportStatus",
                  { kind: "thread", threadId: overseenThread },
                  overseenThread,
                  { stage: "done", step: "wrap up", update: "All merged.", needs: "review" },
                ],
              ]);
            }),
        ),
      { discard: true },
    ),
);

it.effect("hands a coordinator's new limit to the service, and refuses it any other report", () =>
  withHarness({}, ({ calls }) =>
    Effect.gen(function* () {
      const report = { update: "Raised.", needs: "nothing" } as const;
      const limit = { ...report, spendCeilingUsd: 187, spendCeilingFor: overseenThread };
      yield* call("coordinator_report_status", limit, callers.coordinator);
      yield* Effect.flip(call("coordinator_report_status", report, callers.coordinator)).pipe(
        Effect.ignore,
      );
      expect(calls).toStrictEqual([
        ["reportStatus", { kind: "thread", threadId: coordinatorThread }, coordinatorThread, limit],
      ]);
    }),
  ),
);

it.effect("rejects a status report that names a thread other than the caller", () =>
  withHarness({}, ({ calls }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        call(
          "coordinator_report_status",
          { update: "Hi", needs: "nothing", threadId: otherThread },
          callers.overseen,
        ),
      );
      expect(error.message).toContain('Unknown argument "threadId"');
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect(
  "returns the evidence refusal on a coordinator stage claim and the service's ownership refusal",
  () =>
    Effect.gen(function* () {
      yield* withHarness(
        {
          setStage: () =>
            Effect.succeed({
              stage: {
                value: { stage: "building", step: null, stageSource: "status-tool" },
                source: "status-tool",
                observedAt: dueAt,
                budgetSeconds: null,
              },
              claimRecorded: "done-needs-evidence",
            }),
        },
        ({ calls }) =>
          Effect.gen(function* () {
            const result = yield* call(
              "coordinator_set_stage",
              { threadId: otherThread, stage: "done" },
              callers.coordinator,
            );
            expect(result.structuredContent).toStrictEqual({
              stage: {
                value: { stage: "building", step: null, stageSource: "status-tool" },
                source: "status-tool",
                observedAt: dueAt,
                budgetSeconds: null,
              },
              claimRecorded: "done-needs-evidence",
            });
            expect(calls).toStrictEqual([
              [
                "setStage",
                { kind: "thread", threadId: coordinatorThread },
                otherThread,
                { stage: "done" },
              ],
            ]);
          }),
      );
      yield* withHarness(
        {
          setStage: () =>
            Effect.fail(serviceError("stage_owned_by_source", "dispatch owns this stage")),
        },
        () =>
          Effect.gen(function* () {
            const result = yield* call(
              "coordinator_set_stage",
              { threadId: otherThread, stage: "testing", step: "unit" },
              callers.coordinator,
            );
            expect(declaredFailure(result)).toMatchObject({
              reason: "stage_owned_by_source",
              detail: "dispatch owns this stage",
            });
          }),
      );
    }),
);

it.effect(
  "tells the coordinator that Chief received a question without granting permission to act",
  () => {
    const { grantRequest: _, ...fields } = draft;
    const waiting = {
      ...fields,
      id: "call_chief",
      createdAt: dueAt,
      status: "waits-for-you",
      waitsForChief: true,
      chosen: null,
      grantEntryId: null,
      outsideGrant: true,
      actedAt: null,
      reviewedAt: null,
      previousStatus: null,
      askWhy: [],
      helperThreadId: null,
    };
    return withHarness(
      {
        raiseCall: () =>
          Effect.succeed({ call: waiting, mayAct: false, merged: false, repeats: 1 }),
      },
      () =>
        Effect.gen(function* () {
          const result = yield* call("coordinator_raise_call", draft, callers.coordinator);
          expect(result.structuredContent).toMatchObject({
            call: { waitsForChief: true },
            mayAct: false,
          });
        }),
    );
  },
);

it.effect("round-trips a merged call and an answer given in chat", () => {
  const { grantRequest: _request, ...card } = draft;
  const waiting = {
    ...card,
    id: "call_ship",
    createdAt: dueAt,
    status: "waits-for-you",
    chosen: null,
    grantEntryId: null,
    outsideGrant: true,
    actedAt: null,
    reviewedAt: null,
    previousStatus: null,
    askWhy: [],
    helperThreadId: null,
    repeats: 3,
  };
  const merged = { call: waiting, mayAct: false, merged: true, repeats: 3 };
  const answer = {
    done: "answered-in-chat",
    optionId: "wait",
    note: "Wait for the freeze to lift.",
  };
  const approved = {
    ...waiting,
    status: "approved",
    chosen: "wait",
    answeredIn: "chat",
    note: answer.note,
    reviewedAt: dueAt,
    previousStatus: "waits-for-you",
  };
  return withHarness(
    { raiseCall: () => Effect.succeed(merged), completeCall: () => Effect.succeed(approved) },
    ({ calls }) =>
      Effect.gen(function* () {
        const outsideGrantReason = "Release timing is a person decision.";
        const raised = yield* call(
          "coordinator_raise_call",
          { ...card, outsideGrantReason },
          callers.coordinator,
        );
        expect(raised.structuredContent).toStrictEqual(merged);
        const completed = yield* call(
          "coordinator_complete_call",
          { callId: waiting.id, ...answer },
          callers.coordinator,
        );
        expect(completed.structuredContent).toStrictEqual({ call: approved });
        const caller = { kind: "thread", threadId: coordinatorThread };
        expect(calls).toStrictEqual([
          ["raiseCall", caller, { ...draft, outsideGrantReason }],
          ["completeCall", caller, waiting.id, answer],
        ]);
      }),
  );
});

it.effect("returns an invalid call card with the lint list exactly as the service reports it", () =>
  withHarness(
    {
      raiseCall: () =>
        Effect.fail(
          serviceError("call_card_invalid", "question is not a question; why cites no source"),
        ),
    },
    ({ calls }) =>
      Effect.gen(function* () {
        const result = yield* call("coordinator_raise_call", draft, callers.coordinator);
        expect(declaredFailure(result)).toMatchObject({
          reason: "call_card_invalid",
          detail: "question is not a question; why cites no source",
        });
        expect(calls).toStrictEqual([
          ["raiseCall", { kind: "thread", threadId: coordinatorThread }, draft],
        ]);
      }),
  ),
);

it.effect("lets the coordinator hold any thread and an overseen thread hold only itself", () =>
  Effect.gen(function* () {
    const until = { until: dueAt, reason: "waiting on review", waitsFor: "person" as const };
    yield* withHarness({ setHold: () => Effect.void }, ({ calls }) =>
      Effect.gen(function* () {
        const own = yield* call(
          "coordinator_set_hold",
          { threadId: overseenThread, ...until },
          callers.overseen,
        );
        expect(own.structuredContent).toStrictEqual({});
        const cleared = yield* call(
          "coordinator_set_hold",
          { threadId: otherThread, clear: true },
          callers.coordinator,
        );
        expect(cleared.structuredContent).toStrictEqual({});
        expect(calls).toStrictEqual([
          [
            "setHold",
            { kind: "thread", threadId: overseenThread },
            { threadId: overseenThread, ...until },
          ],
          [
            "setHold",
            { kind: "thread", threadId: coordinatorThread },
            { threadId: otherThread, clear: true },
          ],
        ]);
      }),
    );
    yield* withHarness({ setHold: () => Effect.void }, ({ calls }) =>
      Effect.gen(function* () {
        for (const args of [
          { threadId: otherThread, ...until },
          { threadId: otherThread, clear: true },
          { threadId: coordinatorThread, clear: true },
        ]) {
          const result = yield* call("coordinator_set_hold", args, callers.overseen);
          expect(declaredFailure(result)).toMatchObject({
            reason: "grant_refused",
            detail: "A thread you oversee may hold only itself.",
          });
        }
        expect(calls).toEqual([]);
      }),
    );
  }),
);

it.effect("fails every tool as not configured when the coordinator service is absent", () =>
  Effect.forEach(
    toolNames,
    (name) =>
      Effect.gen(function* () {
        const result = yield* call(name, minimalArgs[name], legitCaller(name));
        expect(declaredFailure(result), name).toMatchObject({
          reason: "not_configured",
          detail: "The coordinator is not running here.",
        });
      }),
    { discard: true },
  ).pipe(
    Effect.provide(
      McpHttpServer.toolkitRegistration(CoordinatorToolkit, CoordinatorHandlers.layer).pipe(
        Layer.provide(CoordinatorHandover.layer),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({})),
        Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
        Layer.provide(liveThreadsLayer),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      ),
    ),
  ),
);

it.effect("lists only the tools the caller's role allows", () =>
  Effect.gen(function* () {
    const everything = Object.keys(CoordinatorToolkit.tools)
      .filter((name) => name !== "coordinator_directory" && name !== "coordinator_peer_report")
      .sort();
    expect(yield* visibleTools(callers.overseen)).toEqual([
      "coordinator_attach_evidence",
      "coordinator_record_creation",
      "coordinator_report_status",
      "coordinator_set_hold",
    ]);
    const forCoordinator = yield* visibleTools(callers.coordinator);
    expect(forCoordinator).toEqual(
      everything.filter((name) => !overseenTools.has(name) || offeredToAnyThread.has(name)),
    );
    expect(forCoordinator).toContain("coordinator_message");
    expect(forCoordinator).toContain("coordinator_handover");
    expect(yield* visibleTools(callers.stranger)).toEqual(["coordinator_report_status"]);
    expect(yield* visibleTools(callers.coordinatorSubagent)).toEqual([]);
    expect(yield* visibleTools(callers.outsideClient)).toEqual([]);
  }),
);

const delegated = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  ...threadScope(threadId, undefined, true),
  delegateMayReport: true,
});

it.effect("lets an overseen delegated thread report under its own id and nothing else", () =>
  withHarness({}, ({ calls, service }) =>
    Effect.gen(function* () {
      for (const threadId of [overseenThread, otherThread]) {
        const scope = delegated(threadId);
        expect(yield* visibleTools(scope)).toEqual(["coordinator_report_status"]);
        const result = yield* call(
          "coordinator_report_status",
          minimalArgs.coordinator_report_status,
          scope,
        );
        expect(declaredFailure(result)).toMatchObject(reached);
      }
      expect(calls.map(([method, caller, reported]) => [method, caller, reported])).toEqual(
        [overseenThread, otherThread].map((threadId) => [
          "reportStatus",
          { kind: "thread", threadId },
          threadId,
        ]),
      );

      // Called past discovery, so the role check alone has to refuse.
      for (const role of ["coordinator", "overseen", "coordinator-or-overseen"] as const) {
        const error = yield* Effect.flip(
          requireRole(role).pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              delegated(overseenThread),
            ),
            Effect.provide(service),
          ),
        );
        expect(error.reason, role).toBe("grant_refused");
      }
    }),
  ),
);

it.effect("refuses a status report from a listed delegated thread with no link of its own", () =>
  withHarness({}, ({ calls }) =>
    Effect.gen(function* () {
      const result = yield* call(
        "coordinator_report_status",
        minimalArgs.coordinator_report_status,
        delegated(strangerThread),
      );
      expect(declaredFailure(result)).toMatchObject({ reason: "grant_refused" });
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect(
  "retires a standing order it can see and answers the order with its retirement time",
  () =>
    Effect.gen(function* () {
      const order = {
        id: "order_1",
        text: "Always run tests.",
        scope: { kind: "all-overseen" },
        createdAt: "2026-01-01T00:00:00.000Z",
        createdBy: "coordinator",
        retiredAt: null,
      } as const;
      // Set before the layers build, or their timers replay every tick since 1970.
      yield* TestClock.setTime(Date.UTC(2026, 0, 2, 3, 4, 5));
      yield* withHarness(
        {
          snapshot: () => Effect.succeed({ standingOrders: [] }),
          activeStandingOrder: () => Effect.succeed(order),
          retireStandingOrder: () => Effect.void,
        },
        ({ calls }) =>
          Effect.gen(function* () {
            const result = yield* call(
              "coordinator_standing_order",
              { retire: "order_1" },
              callers.coordinator,
            );
            expect(result.structuredContent).toStrictEqual({
              order: { ...order, retiredAt: "2026-01-02T03:04:05.000Z" },
            });
            expect(calls.map(([method]) => method)).toEqual([
              "activeStandingOrder",
              "retireStandingOrder",
            ]);
            expect(calls[1]).toStrictEqual([
              "retireStandingOrder",
              { kind: "thread", threadId: coordinatorThread },
              "order_1",
            ]);
          }),
      );
      yield* withHarness(
        {
          activeStandingOrder: () => Effect.succeed(null),
          retireStandingOrder: () => Effect.void,
        },
        ({ calls }) =>
          Effect.gen(function* () {
            const result = yield* call(
              "coordinator_standing_order",
              { retire: "order_9" },
              callers.coordinator,
            );
            expect(declaredFailure(result)).toMatchObject({
              reason: "not_found",
              detail: "no active standing order order_9",
            });
            expect(calls.map(([method]) => method)).toEqual(["activeStandingOrder"]);
          }),
      );
    }),
);

it.effect("returns the service's standing-order warning and left-out orders to the caller", () => {
  const order = {
    id: "order_1",
    text: "Always run tests.",
    scope: { kind: "all-overseen" },
    createdAt: "2026-01-01T00:00:00.000Z",
    createdBy: "person",
    retiredAt: null,
  } as const;
  const report = {
    recorded: true,
    overseer: null,
    stageIgnored: null,
    woke: false,
    standingOrdersLeftOut: { count: 1, texts: [order.text] },
  } as const;
  return withHarness(
    {
      addStandingOrder: () => Effect.succeed({ order, warning: "order_1 is not shown" }),
      reportStatus: () => Effect.succeed(report),
    },
    ({ calls }) =>
      Effect.gen(function* () {
        const set = yield* call(
          "coordinator_standing_order",
          { text: order.text, scope: order.scope, forPerson: true },
          callers.coordinator,
        );
        expect(set.structuredContent).toStrictEqual({ order, warning: "order_1 is not shown" });
        expect(calls[0]).toMatchObject(["addStandingOrder", {}, { forPerson: true }]);
        // A replacement is one call: neither half may be dropped while the parameters decode.
        const replacements = [
          { text: order.text, scope: order.scope, retire: "order_0" },
          { text: order.text, retire: "order_0" },
        ];
        for (const replacement of replacements) {
          yield* call("coordinator_standing_order", replacement, callers.coordinator);
        }
        expect(calls.slice(1).map(([method, , input]) => [method, input])).toStrictEqual(
          replacements.map((replacement) => ["addStandingOrder", replacement]),
        );
        const read = yield* call(
          "coordinator_report_status",
          { update: "Reading orders", needs: "nothing" },
          callers.overseen,
        );
        expect(read.structuredContent).toStrictEqual(report);
      }),
  );
});

it.effect("refuses a standing order with a bad text or scope and changes nothing", () =>
  withHarness({}, ({ calls }) =>
    Effect.gen(function* () {
      const scope = { kind: "all-overseen" };
      const badScope = { kind: "everything" };
      const tooLong = "x".repeat(501);
      const refused = [
        { text: tooLong, retire: "order_1" },
        { text: tooLong, scope, retire: "order_1" },
        { text: "Rule.", scope: badScope, retire: "order_1" },
        { scope: badScope, retire: "order_1" },
        { text: tooLong, scope },
      ];
      for (const [index, args] of refused.entries()) {
        const result = yield* Effect.exit(
          call("coordinator_standing_order", args, callers.coordinator),
        );
        const reachedService = result._tag === "Success" && result.value.isError !== true;
        expect(reachedService, `case ${index}`).toBe(false);
      }
      expect(calls).toEqual([]);

      yield* call("coordinator_standing_order", { text: "Rule.", scope }, callers.coordinator);
      yield* call("coordinator_standing_order", { retire: "order_1" }, callers.coordinator);
      expect(calls.map(([method]) => method)).toEqual(["addStandingOrder", "activeStandingOrder"]);
    }),
  ),
);

it("does not offer the fields a standing order shape forbids", () => {
  const advertised = advertisedJsonSchema(CoordinatorToolkit.tools.coordinator_standing_order);
  expect(JSON.stringify(advertised)).not.toContain('"not"');
});

it.effect("shapes the plain results the tools wrap around the service's answer", () =>
  withHarness(
    {
      release: () => Effect.void,
      removeWatch: () => Effect.void,
      flags: () => Effect.succeed([]),
      recordCreation: () => Effect.succeed({ id: "made_1", extra: "dropped" }),
      completeCall: () => Effect.fail(serviceError("call_transition_refused", "already logged")),
      attachEvidence: () => Effect.succeed({ attached: 2 }),
      handoverContext: () => Effect.succeed({ text: "carry on" }),
      gatherEvidence: () => Effect.succeed({ helperThreadId: otherThread }),
    },
    ({ calls }) =>
      Effect.gen(function* () {
        const coordinator = callers.coordinator;
        const caller = { kind: "thread", threadId: coordinatorThread };
        const release = yield* call("coordinator_release", { threadId: otherThread }, coordinator);
        expect(release.structuredContent).toStrictEqual({});
        const unwatch = yield* call("coordinator_unwatch", { id: "watch_1" }, coordinator);
        expect(unwatch.structuredContent).toStrictEqual({});
        const flags = yield* call("coordinator_flags", { status: "open" }, coordinator);
        expect(flags.structuredContent).toStrictEqual({ flags: [] });
        const made = yield* call(
          "coordinator_record_creation",
          { kind: "folder", path: "/srv/x", threadId: otherThread },
          coordinator,
        );
        expect(made.structuredContent).toStrictEqual({ id: "made_1" });
        const handover = yield* call("coordinator_handover_context", {}, coordinator);
        expect(handover.structuredContent).toStrictEqual({ text: "carry on" });
        const gathered = yield* call(
          "coordinator_gather_evidence",
          { question: "Is it safe?", workTools: true, callId: "call_2" },
          coordinator,
        );
        expect(gathered.structuredContent).toStrictEqual({ helperThreadId: otherThread });
        const attached = yield* call(
          "coordinator_attach_evidence",
          { items: [], noWorkToolEvidence: true, callId: "call_2" },
          callers.overseen,
        );
        expect(attached.structuredContent).toStrictEqual({ attached: 2 });
        const completed = yield* call(
          "coordinator_complete_call",
          { callId: "call_3", done: "applied", note: "merged" },
          coordinator,
        );
        expect(declaredFailure(completed)).toMatchObject({
          reason: "call_transition_refused",
          detail: "already logged",
        });
        expect(calls).toStrictEqual([
          ["release", caller, otherThread],
          ["removeWatch", caller, "watch_1"],
          ["flags", caller, { status: "open" }],
          ["recordCreation", caller, { kind: "folder", path: "/srv/x", threadId: otherThread }],
          ["handoverContext", caller],
          [
            "gatherEvidence",
            caller,
            { question: "Is it safe?", workTools: true, callId: "call_2" },
          ],
          [
            "attachEvidence",
            { kind: "thread", threadId: overseenThread },
            { items: [], noWorkToolEvidence: true, callId: "call_2" },
          ],
          ["completeCall", caller, "call_3", { done: "applied", note: "merged" }],
        ]);
      }),
  ),
);

it.effect.each([
  { allowed: true, entryId: "grant_start" },
  { allowed: false, reason: "outside-grant", entryId: null, needsCallCard: true },
])(
  "sends the check of a driver's start with the grant answer $allowed, and with no other",
  (verdict) =>
    withHarness({ checkGrant: () => Effect.succeed(verdict) }, () =>
      Effect.gen(function* () {
        const ask = (request: object) =>
          call("coordinator_check_grant", { request, record: true }, callers.coordinator);
        const start = yield* ask({
          action: "start-driver",
          briefPath: "/srv/plan.md",
          briefApproved: true,
        });
        expect(start.structuredContent).toStrictEqual({
          ...verdict,
          beforeStart: DRIVER_START_CHECK,
        });
        const restart = yield* ask({ action: "restart-rucode" });
        expect(restart.structuredContent).toStrictEqual(verdict);
      }),
    ),
);

const none = { value: null, source: "coordinator", observedAt: dueAt, budgetSeconds: null };

const listed = (id: string, fields: object) => ({
  threadId: ThreadId.make(id),
  projectId: "project-1",
  title: id,
  link: {
    threadId: ThreadId.make(id),
    overseerThreadId: coordinatorThread,
    reason: "dispatch-driver",
    createdAt: dueAt,
    createdBy: "auto",
    releasedAt: null,
  },
  settledAt: null,
  provider: none,
  helpers: none,
  status: none,
  stage: none,
  health: "ok",
  group: "on-track",
  waitingOn: none,
  nextExpected: none,
  spend: none,
  run: none,
  progress: none,
  pullRequests: none,
  stageClaim: null,
  hold: null,
  lastHeardAt: null,
  ...fields,
});

const card = (id: string, fields: object) => ({
  ...draft,
  grantRequest: undefined,
  id,
  createdAt: dueAt,
  status: "to-review",
  chosen: "ship",
  reverse: { reversible: true, how: "Revert it.", cost: "None", undoEstimate: null },
  evidence: [],
  evidenceNote: "none",
  grantEntryId: null,
  outsideGrant: false,
  comparison: null,
  dispatchDecision: null,
  actedAt: null,
  reviewedAt: null,
  previousStatus: null,
  askWhy: [],
  helperThreadId: null,
  repeats: 1,
  ...fields,
});

it.effect("cuts the overview down and says what it left out", () => {
  const fired = { at: dueAt, threadId: null, summary: "idle" };
  const asked = [{ at: dueAt, question: "Why?", answer: null, answeredAt: null }];
  const snapshot = {
    generatedAt: dueAt,
    coordinatorThreadId: coordinatorThread,
    sources: [],
    threads: [
      listed("open", {}),
      listed("finished", { settledAt: dueAt }),
      listed("broken", { settledAt: dueAt, health: "failed" }),
      listed("warned", { settledAt: dueAt, health: "attention" }),
    ],
    threadTotal: 132,
    calls: {
      open: [
        card("call_waiting", { status: "waits-for-you", chosen: null }),
        card("call_asked", { askWhy: asked }),
        card("call_review", {}),
      ],
      reviewedToday: [],
      implementationToday: [],
      counts: { waitsForYou: 1, toReview: 2 },
    },
    rules: [
      {
        id: "thread-failed",
        effect: "now",
        defaultEffect: "now",
        snoozedUntil: null,
        firesToday: [fired, fired],
        lastFiredAt: dueAt,
      },
    ],
    cacheWindow: none,
    nextBatchAt: null,
    pendingBatch: 0,
    watches: [],
    grant: [],
    standingOrders: [],
    host: none,
    spend: none,
    modelMix: none,
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: none,
  };
  return withHarness({ snapshot: () => Effect.succeed(snapshot) }, () =>
    Effect.gen(function* () {
      const result = yield* call("coordinator_overview", {}, callers.coordinator);
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();

      const resultBlock = result.content[0];
      if (resultBlock?.type !== "text") throw new Error("Expected the model's overview text");
      expect(resultBlock.text.length).toBeLessThanOrEqual(12_000);
      const answer = yield* decodeOverview(JSON.parse(resultBlock.text));
      if (!("chats" in answer)) throw new Error("Expected a short overview");
      expect(answer.chats.lines.map((line) => line.split(" ")[0])).toEqual([
        "broken",
        "open",
        "finished",
        "warned",
      ]);
      expect(answer.chats.leftOut).toBe(128);
      expect(answer.calls).toEqual({
        lines: [
          {
            id: "call_waiting",
            threadId: otherThread,
            question: draft.question,
            status: "waits-for-you",
            since: dueAt,
          },
        ],
        leftOut: 0,
      });
      expect(answer.problems.lines).toEqual([
        "Can't read work: the work reading is unavailable",
        "Failed chat broken: broken",
      ]);
      expect(answer.pieces).toEqual({ lines: [], leftOut: 0 });

      const cases = [
        [{ part: "calls" }, snapshot.calls],
        [
          { part: "rules" },
          {
            rules: snapshot.rules,
            sources: snapshot.sources,
            cacheWindow: snapshot.cacheWindow,
            nextBatchAt: snapshot.nextBatchAt,
            pendingBatch: snapshot.pendingBatch,
          },
        ],
        [{ threadId: "open" }, snapshot.threads[0]],
        [
          { part: "problems" },
          ["Can't read work: the work reading is unavailable", "Failed chat broken: broken"],
        ],
      ] as const;
      for (const [input, expected] of cases) {
        const result = yield* call("coordinator_overview", input, callers.coordinator);
        const detail = yield* decodeOverview(result.structuredContent);
        if (!("text" in detail)) throw new Error("Expected detail");
        expect(detail).toEqual({ asOf: dueAt, page: 1, hasMore: false, text: expect.any(String) });
        expect(JSON.parse(detail.text)).toEqual(JSON.parse(JSON.stringify(expected)));
      }
    }),
  );
});

it.effect(
  "an overseen chat cannot record a wait even with a stale coordinator role in its session",
  () => {
    const harness = makeHarness();
    const storeLayer = CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory));
    return Effect.gen(function* () {
      const result = yield* call(
        "coordinator_piece_wait",
        {
          action: "set",
          initiative: "invoices",
          part: "export",
          reason: "our-piece",
          need: "Invoice import rows",
          until: dueAt,
        },
        threadScope(overseenThread, "coordinator"),
      );
      expect(declaredFailure(result)).toMatchObject({
        reason: "grant_refused",
        detail: "only the coordinator thread may call this",
      });
      const store = yield* CoordinatorStore.CoordinatorStore;
      expect(yield* store.listRecords({ kind: "piece-wait", limit: -1 })).toEqual([]);
    }).pipe(Effect.provide(harness.layer.pipe(Layer.provideMerge(storeLayer))));
  },
);

it.effect("records a wait through the coordinator tool while its initiative cannot be read", () => {
  const harness = makeHarness();
  const storeLayer = CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory));
  const reading = Layer.succeed(WorkReading, {
    read: Effect.succeed({
      environmentId: EnvironmentId.make("coordinator-environment"),
      label: "Home",
      readAt: dueAt,
      version: "1",
      failed: [{ source: "initiative:invoices", why: "ledger unreadable" }],
      initiatives: [],
      closedEarlier: [],
      waits: [],
      chats: [],
      calls: [],
      ready: [],
      readyLostBefore: null,
      leftOut: { chats: 0, calls: 0, ready: 0 },
    }),
  });
  return Effect.gen(function* () {
    const now = "2026-01-01T10:00:00.000Z";
    yield* TestClock.setTime(Date.parse(now));
    const result = yield* call(
      "coordinator_piece_wait",
      {
        action: "set",
        initiative: "invoices",
        part: "export",
        reason: "our-piece",
        need: "Invoice import rows",
        until: dueAt,
      },
      callers.coordinator,
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      say: `Recorded a wait for invoices/export (our-piece, needs Invoice import rows) until ${dueAt}. Could not read the work completely. The wait limit was not reset.`,
    });
    const store = yield* CoordinatorStore.CoordinatorStore;
    expect(
      (yield* store.listRecords({ kind: "piece-wait", limit: -1 })).map(({ body }) => body),
    ).toEqual([
      {
        initiative: "invoices",
        part: "export",
        firstSetAt: now,
        waits: [
          {
            setAt: now,
            setBy: coordinatorThread,
            reason: "our-piece",
            need: "Invoice import rows",
            until: dueAt,
          },
        ],
      },
    ]);
  }).pipe(
    Effect.provide(harness.layer.pipe(Layer.provideMerge(storeLayer), Layer.provide(reading))),
  );
});

const overseenRecord = (threadId: ThreadId, overseerThreadId: ThreadId) => ({
  threadId,
  link: { threadId, overseerThreadId, releasedAt: null },
});

const directive = {
  threadId: overseenThread,
  kind: "directive",
  text: "Rebase now.",
} as const;

it.effect("steers an overseen thread when the coordinator sends a directive over MCP", () =>
  withHarness(
    {
      snapshot: () =>
        Effect.succeed({ threads: [overseenRecord(overseenThread, coordinatorThread)] }),
    },
    ({ calls, sends }) =>
      Effect.gen(function* () {
        const result = yield* call("coordinator_message", directive, callers.coordinator);
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
        expect(result.structuredContent).toStrictEqual({
          kind: "directive",
          delivery: "steered",
          runId: "run:steer",
          steerFellBack: false,
        });
        expect(sends).toHaveLength(1);
        expect(sends[0]).toMatchObject({
          threadId: overseenThread,
          mode: "steer",
          message: "Coordinator directive (act on it now, then carry on):\nRebase now.",
        });
        expect(calls).toStrictEqual([
          ["snapshot", { kind: "thread", threadId: coordinatorThread }],
        ]);
      }),
  ),
);

it.effect("refuses a message to a thread the coordinator does not oversee", () =>
  withHarness(
    {
      snapshot: () => Effect.succeed({ threads: [overseenRecord(overseenThread, strangerThread)] }),
    },
    ({ sends }) =>
      Effect.gen(function* () {
        const result = yield* call("coordinator_message", directive, callers.coordinator);
        expect(declaredFailure(result)).toMatchObject({
          reason: "not_found",
          detail: "not-overseen",
        });
        expect(sends).toEqual([]);
      }),
  ),
);

it.effect("refuses a message and a handover from a caller that is not the coordinator", () =>
  Effect.forEach(
    [
      ["coordinator_message", directive],
      ["coordinator_handover", { note: "Carry on.", when: "now" }],
    ] as const,
    ([name, args]) =>
      withHarness({}, ({ calls, sends }) =>
        Effect.gen(function* () {
          for (const scope of [
            threadScope(strangerThread, "coordinator"),
            threadScope(overseenThread, "coordinator"),
          ]) {
            const result = yield* call(name, args, scope);
            expect(declaredFailure(result), name).toMatchObject({
              reason: "grant_refused",
              detail: "only the coordinator thread may call this",
            });
          }
          for (const scope of [callers.overseen, callers.stranger, callers.coordinatorSubagent]) {
            const error = yield* Effect.flip(call(name, args, scope));
            expect(error.message, name).toBe(notFound(name));
          }
          expect(calls, name).toEqual([]);
          expect(sends, name).toEqual([]);
        }),
      ),
    { discard: true },
  ),
);

it.effect("holds a handover asked for now while the coordinator's own turn runs", () =>
  withHarness({}, ({ sends }) =>
    Effect.gen(function* () {
      const result = yield* call(
        "coordinator_handover",
        { note: "Merge the two open parts first.", when: "now" },
        callers.coordinator,
      );
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toStrictEqual({
        armed: true,
        sendAt: null,
        sentMessageId: null,
      });
      expect(sends).toEqual([]);
    }),
  ),
);

it.effect("drops an armed handover on cancel without sending anything", () =>
  withHarness({}, ({ sends }) =>
    Effect.gen(function* () {
      const result = yield* call("coordinator_handover", { cancel: true }, callers.coordinator);
      expect(result.structuredContent).toStrictEqual({
        armed: false,
        sendAt: null,
        sentMessageId: null,
      });
      expect(sends).toEqual([]);
    }),
  ),
);

const linkedScope = {
  ...callers.outsideClient,
  client: { ...callers.outsideClient.client, linked: true, access: "read-only" as const },
};
it.effect.each([
  null,
  {
    name: "Work",
    scope: { patterns: ["gitlab.sezzle.com/*"], unmatched: false },
    model: "model",
    providerInstanceId: "codex",
    dailyBudgetUsd: 120,
    createdAt: dueAt,
  },
])("returns only this server's directory to a read-only link with profile %j", (profile) => {
  const entry = {
    environmentId: linkedScope.environmentId,
    environmentLabel: "Work server",
    threadId: profile === null ? null : coordinatorThread,
    profile,
  };
  return withHarness({ directory: () => Effect.succeed(entry) }, ({ calls }) =>
    Effect.gen(function* () {
      expect(yield* visibleTools(linkedScope)).toEqual([
        "coordinator_directory",
        "coordinator_peer_report",
      ]);
      const result = yield* call("coordinator_directory", {}, linkedScope);
      expect(result.structuredContent).toStrictEqual(entry);
      expect(calls).toEqual([["directory"]]);
    }),
  );
});
it.effect.each([
  ["on", true, { chief: { createdAt: dueAt } }],
  ["off", false, {}],
] as const)(
  "tells a linked server about a Chief here only while it is on: %s",
  ([_, on, extra]) => {
    const entry = {
      environmentId: linkedScope.environmentId,
      environmentLabel: "Work server",
      threadId: null,
      profile: null,
    };
    const { service, withoutCoordinator } = makeHarness({ directory: () => Effect.succeed(entry) });
    const directory = Layer.mock(ChiefDirectory)({
      here: Effect.succeed({
        thread: McpToolAccessTestkit.liveThreadShell(otherThread),
        profile: { on, createdAt: dueAt, maySettings: true, notify: "never" },
      }),
    });
    return Effect.gen(function* () {
      const result = yield* call("coordinator_directory", {}, linkedScope);
      expect(result.structuredContent).toStrictEqual({ ...entry, ...extra });
    }).pipe(
      Effect.provide(withoutCoordinator.pipe(Layer.provide(Layer.merge(service, directory)))),
    );
  },
);
it.effect.each(Object.entries(callers))("hides and refuses directory reads by %s", ([_, scope]) =>
  withHarness({}, ({ calls }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(call("coordinator_directory", {}, scope));
      expect(error.message).toBe(notFound("coordinator_directory"));
      expect(calls).toEqual([]);
    }),
  ),
);

const peerReport = {
  environmentId: EnvironmentId.make("laptop"),
  environmentLabel: "Laptop",
  threadId: otherThread,
  title: "Ship",
  stage: "blocked",
  waitingOn: "decision",
  question: "Ship it?",
  pullRequests: [],
  spendUsd: 2,
  reportedAt: dueAt,
} as const;
const paired = {
  ...linkedScope,
  client: {
    ...linkedScope.client,
    access: "auto" as const,
    linkedEnvironmentId: peerReport.environmentId,
  },
};

it.effect.each(
  Object.entries({
    ...callers,
    threadWithLink: { ...callers.overseen, client: paired.client },
    unlinkedWithId: { ...paired, client: { ...paired.client, linked: false } },
  }),
)("hides and refuses peer reports by %s", ([_, scope]) =>
  withHarness({}, ({ calls }) =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(call("coordinator_peer_report", peerReport, scope))).message).toBe(
        notFound("coordinator_peer_report"),
      );
      expect(calls).toEqual([]);
    }),
  ),
);
it.effect.each([
  [
    "a second link claiming the first link's id",
    { ...paired.client, sessionId: "second", linkedEnvironmentId: EnvironmentId.make("desktop") },
  ],
  ["a legacy link without a bound id", { ...linkedScope.client, access: "auto" as const }],
] as const)("refuses a peer report from %s", ([_, caller]) =>
  withHarness({}, ({ calls }) =>
    Effect.gen(function* () {
      const result = yield* call("coordinator_peer_report", peerReport, {
        ...paired,
        client: caller,
      });
      expect(declaredFailure(result)).toMatchObject({
        reason: "grant_refused",
        detail:
          "Report only for the environment paired with this link. Link the machines again if the link predates remote oversight.",
      });
      expect(calls).toEqual([]);
    }),
  ),
);
it.effect("refuses reports on read-only links even when the id matches", () =>
  withHarness({}, ({ calls }) =>
    Effect.gen(function* () {
      const result = yield* call("coordinator_peer_report", peerReport, {
        ...paired,
        client: { ...paired.client, access: "read-only" },
      });
      expect(declaredFailure(result)).toMatchObject({ code: "capability_denied" });
      expect(calls).toEqual([]);
    }),
  ),
);
it.effect(
  "passes an authenticated peer's whole report to the upsert and returns its wake outcome",
  () =>
    withHarness({ peerReport: () => Effect.succeed({ woke: true }) }, ({ calls }) =>
      Effect.gen(function* () {
        const result = yield* call("coordinator_peer_report", peerReport, paired);
        expect(result.structuredContent).toStrictEqual({ woke: true });
        expect(calls).toStrictEqual([["peerReport", peerReport]]);
      }),
    ),
);
it.effect(
  "routes a remotely overseen thread's own status without a local role and returns the forward failure",
  () => {
    const response = {
      recorded: true,
      stageIgnored: null,
      overseer: null,
      woke: false,
      message: "Recorded here; Work on Box is unreachable, so it has not seen this yet.",
    };
    return withHarness({ reportStatus: () => Effect.succeed(response) }, ({ calls }) =>
      Effect.gen(function* () {
        const input = { update: "Building", needs: "nothing" };
        const result = yield* call("coordinator_report_status", input, threadScope(otherThread));
        expect(result.structuredContent).toStrictEqual(response);
        expect(calls).toStrictEqual([
          ["reportStatus", { kind: "thread", threadId: otherThread }, otherThread, input],
        ]);
      }),
    );
  },
);
it.effect("passes the remote environment through release without routing the command there", () =>
  withHarness({ release: () => Effect.void }, ({ calls }) =>
    Effect.gen(function* () {
      const result = yield* call(
        "coordinator_release",
        { threadId: otherThread, environmentId: "laptop" },
        callers.coordinator,
      );
      expect(result.structuredContent).toStrictEqual({});
      expect(calls).toStrictEqual([
        ["release", { kind: "thread", threadId: coordinatorThread }, otherThread, "laptop"],
      ]);
    }),
  ),
);

const readyToTry = {
  name: "CSV export for reports",
  firstStep: "Open Reports",
  how: "Open Reports and press Export.",
  link: "https://acme.test/reports",
  installedOn: [{ place: "Staging", item: "acme-reports", version: "1.8.0", readBack: "1.8.0" }],
};
const statusOnly = { stage: "done", update: "Merged and installed.", needs: "nothing" } as const;
const withReady = { ...statusOnly, readyToTry };
const recordedStatus = {
  recorded: true,
  overseer: { threadId: coordinatorThread, title: "Coordinator" },
  stageIgnored: null,
  woke: false,
};
const chiefThread = ThreadId.make("chief");
const savedReady = (threadId: ThreadId): StoredReady => ({
  threadId,
  source: "report",
  failed: false,
  what: "Export reports",
  name: "Export reports",
  firstStep: "Open Reports",
  how: "Choose Export.",
  link: null,
  picture: "reports.png",
  installedOn: [],
  reportedAt: "2026-12-20T10:00:00.000Z",
  doneAt: null,
  agedOutAt: null,
});

const reportWith = Effect.fnUntraced(function* (
  args: unknown,
  scope: McpInvocationContext.McpInvocationScope,
  options: {
    readonly result?: object;
    readonly coordinator?: false;
    readonly chiefOn?: boolean;
  } = {},
) {
  const calls: Array<Call> = [];
  const harness = makeHarness({
    reportStatus: (...input) => {
      calls.push(["reportStatus", ...input]);
      return Effect.succeed({ ...recordedStatus, ...options.result });
    },
  });
  const entry = savedReady(scope.thread?.threadId ?? overseenThread);
  let entries = [entry];
  const defaultReady = yield* ReadyToTry;
  const readyService: typeof defaultReady = {
    ...defaultReady,
    list: Effect.sync(() => entries),
    report: (id, report) =>
      Effect.sync(() => {
        calls.push(["ready", id, report]);
        entries = [{ ...savedReady(id), name: report.name }];
      }),
    withdraw: (...input) => {
      calls.push(["withdraw", ...input]);
      return Effect.void;
    },
  };
  const directory = Layer.succeed(ChiefDirectory, {
    here: Effect.succeed(
      options.chiefOn === undefined
        ? null
        : {
            thread: McpToolAccessTestkit.liveThreadShell(chiefThread),
            profile: {
              on: options.chiefOn,
              createdAt: entry.reportedAt,
              maySettings: true,
              notify: "never" as const,
            },
          },
    ),
    find: Effect.succeed(options.chiefOn === undefined ? null : { place: "here" as const }),
  });
  const layer = options.coordinator === false ? harness.withoutCoordinator : harness.layer;
  const result = yield* call("coordinator_report_status", args, scope).pipe(
    Effect.provide(layer.pipe(Layer.provide(directory))),
    Effect.provideService(ReadyToTry, readyService),
  );
  return { calls, result, entries };
});

const statusCall = (threadId: ThreadId): Call => [
  "reportStatus",
  { kind: "thread", threadId },
  threadId,
  statusOnly,
];

const onlyChief =
  "Only Chief can mark something ready to try. Tell your coordinator what is finished and how to try it, with coordinator_report_status.";

it.effect.each([
  ["a watched chat", callers.overseen, overseenThread, onlyChief, true],
  ["a chat with a linked coordinator", threadScope(otherThread), otherThread, onlyChief, true],
  ["an unwatched chat", callers.stranger, strangerThread, onlyChief, false],
  [
    "the coordinator",
    callers.coordinator,
    coordinatorThread,
    "Only Chief can mark something ready to try. Send it to Chief.",
    false,
  ],
  ["Chief", threadScope(chiefThread), chiefThread, "Use chief_ready_to_try.", false],
] as const)(
  "refuses a ready mark from %s and preserves status handling",
  ([, scope, id, message, recorded]) =>
    Effect.gen(function* () {
      for (const chiefOn of [true, false]) {
        const { calls, result, entries } = yield* reportWith(withReady, scope, { chiefOn });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toStrictEqual(
          recorded
            ? { ...recordedStatus, message }
            : { recorded: false, overseer: null, stageIgnored: null, woke: false, message },
        );
        expect(calls).toStrictEqual(recorded ? [statusCall(id)] : []);
        expect(entries).toEqual([savedReady(id)]);
      }
    }),
);

it.effect("refuses the mark without a reachable Chief or configured coordinator", () =>
  Effect.gen(function* () {
    const { calls, result, entries } = yield* reportWith(withReady, callers.stranger, {
      coordinator: false,
    });
    expect(result.structuredContent).toStrictEqual({
      recorded: false,
      overseer: null,
      stageIgnored: null,
      woke: false,
      message: onlyChief,
    });
    expect(calls).toEqual([]);
    expect(entries).toEqual([savedReady(strangerThread)]);
  }),
);

it.effect("retains the status result when the ready mark is refused", () =>
  Effect.gen(function* () {
    const status = { stage: "blocked", update: "Need the release owner.", needs: "decision" };
    const { calls, result } = yield* reportWith({ ...status, readyToTry }, callers.overseen, {
      result: { woke: true, message: "Status recorded." },
    });
    expect(calls).toEqual([
      ["reportStatus", { kind: "thread", threadId: overseenThread }, overseenThread, status],
    ]);
    expect(result.structuredContent).toEqual({
      ...recordedStatus,
      woke: true,
      message: `Status recorded. ${onlyChief}`,
    });
  }),
);

it.effect("refuses a status without a ready report where no coordinator runs", () =>
  Effect.gen(function* () {
    const { calls, result } = yield* reportWith(statusOnly, callers.stranger, {
      coordinator: false,
    });
    expect(declaredFailure(result)).toMatchObject({
      reason: "not_configured",
      detail: "The coordinator is not running here.",
    });
    expect(calls).toEqual([]);
  }),
);

it.effect("takes back the ready item and records the status", () =>
  Effect.gen(function* () {
    const args = { ...statusOnly, readyToTry: { withdrawn: "Nothing to try." } };
    const { calls, result } = yield* reportWith(args, callers.overseen);
    expect(result.structuredContent).toStrictEqual(recordedStatus);
    expect(calls).toStrictEqual([
      ["withdraw", overseenThread, "Nothing to try."],
      statusCall(overseenThread),
    ]);
  }),
);

const [installedCopy] = readyToTry.installedOn;

it.effect.each([
  ["a link that is not http or https", { link: "javascript:alert(1)" }, ["link"]],
  ["no installed copy", { installedOn: [] }, ["installedOn"]],
  [
    "nine installed copies",
    { installedOn: Array.from({ length: 9 }, () => installedCopy) },
    ["installedOn"],
  ],
  ["no name", { name: " " }, ["name"]],
  ["a name of seven words", { name: "Export every report to CSV right away" }, ["name"]],
  ["no first step", { firstStep: " " }, ["firstStep"]],
  ["a first step that says there is none", { firstStep: "Nothing to try" }, ["firstStep"]],
  ["281 characters of how", { how: "x".repeat(281) }, ["how"]],
] as const)("refuses a ready report with %s", ([, fields, [field]]) =>
  Effect.gen(function* () {
    const args = { ...statusOnly, readyToTry: { ...readyToTry, ...fields } };
    const error = yield* Effect.flip(reportWith(args, callers.overseen));
    expect(error.message).toContain(`at ["readyToTry"]["${field}"]`);
  }),
);
