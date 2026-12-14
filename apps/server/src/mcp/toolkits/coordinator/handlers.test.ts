import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CoordinatorError,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type StandingOrder,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as CoordinatorService from "../../../coordinator/CoordinatorService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as CoordinatorHandlers from "./handlers.ts";
import { CoordinatorToolkit } from "./tools.ts";

const COORDINATOR = ThreadId.make("coordinator-thread");
const WORKER = ThreadId.make("worker-thread");
const OTHER_WORKER = ThreadId.make("other-worker-thread");
const STRANGER = ThreadId.make("stranger-thread");

const scopeFor = (
  threadId: ThreadId | undefined,
  coordinatorRole?: "coordinator" | "overseen",
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("coordinator-toolkit-environment"),
  requestNamespace: `session-${threadId ?? "outside"}`,
  thread:
    threadId === undefined
      ? undefined
      : {
          threadId,
          providerSessionId: `session-${threadId}`,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  ...(coordinatorRole === undefined ? {} : { coordinatorRole }),
});

const coordinatorScope = scopeFor(COORDINATOR, "coordinator");
const workerScope = scopeFor(WORKER, "overseen");

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "coordinator-toolkit-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "coordinator-toolkit-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

type Overrides = Partial<CoordinatorService.CoordinatorService["Service"]>;

const world: Overrides = {
  isCoordinatorThread: (threadId) => Effect.succeed(threadId === COORDINATOR),
  overseerOf: (threadId) =>
    Effect.succeed(threadId === WORKER ? { threadId: COORDINATOR, title: "Coordinator" } : null),
};

const serviceLayer = (overrides: Overrides) =>
  Layer.mock(CoordinatorService.CoordinatorService)({ ...world, ...overrides });

const registration = (service: Layer.Layer<CoordinatorService.CoordinatorService> | undefined) => {
  const base = McpHttpServer.toolkitRegistration(
    CoordinatorToolkit,
    CoordinatorHandlers.layer,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
  );
  return service === undefined ? base : base.pipe(Layer.provideMerge(service));
};

const call = (
  name: string,
  args: Record<string, unknown>,
  invocation: McpInvocationContext.McpInvocationScope,
) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      ),
  );

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  if (result.isError !== true || text?.type !== "text") return undefined;
  try {
    return JSON.parse(text.text);
  } catch {
    throw new Error(`non-JSON tool error: ${text.text}`);
  }
};

const offered = (invocation: McpInvocationContext.McpInvocationScope) =>
  Effect.map(McpServer.McpServer, (server) =>
    server.tools
      .filter(
        ({ annotations }) =>
          Context.getOrUndefined(annotations, McpSchema.EnabledWhen)?.(client.initializePayload) !==
          false,
      )
      .map(({ tool }) => tool.name)
      .toSorted(),
  ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, invocation));

const ALL_TOOLS = [
  "coordinator_report_status",
  "coordinator_overview",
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
].toSorted();

const OVERSEEN_ONLY = ["coordinator_report_status", "coordinator_attach_evidence"];
const EITHER = ["coordinator_set_hold", "coordinator_record_creation"];
const COORDINATOR_ONLY = ALL_TOOLS.filter(
  (name) => !OVERSEEN_ONLY.includes(name) && !EITHER.includes(name),
);

const source = { kind: "repo", ref: "docs/a.md", label: "Doc" };
const draft = {
  threadId: WORKER,
  class: "direction",
  question: "Ship the migration before the freeze?",
  options: [
    { key: "ship", label: "Ship" },
    { key: "wait", label: "Wait" },
  ],
  recommended: "ship",
  why: [
    { text: "The freeze is Friday.", source },
    { text: "The rollback is one command.", source },
  ],
  rejected: [{ option: "wait", text: "It slips a week." }],
  reverse: { reversible: true, how: "Revert the commit.", cost: "5 minutes", undoEstimate: null },
  evidence: [],
  evidenceNote: "none",
  comparison: null,
  dispatchDecision: null,
  grantRequest: null,
};
const validArguments: Record<string, Record<string, unknown>> = {
  coordinator_report_status: { update: "Tests pass", needs: "nothing" },
  coordinator_overview: {},
  coordinator_handover_context: {},
  coordinator_oversee: { threadId: WORKER, reason: "dispatch-driver" },
  coordinator_release: { threadId: WORKER },
  coordinator_set_stage: { threadId: WORKER, stage: "building" },
  coordinator_set_hold: { threadId: WORKER, clear: true },
  coordinator_estimate: { threadId: WORKER, label: "CI", dueAt: "2026-12-14T10:00:00.000Z" },
  coordinator_raise_call: draft,
  coordinator_complete_call: { callId: "call_1", answerWhy: "Because the freeze." },
  coordinator_check_grant: { request: { action: "restart-rucode" }, record: false },
  coordinator_record_creation: { kind: "branch", path: "feature/x" },
  coordinator_watch: {
    label: "CI",
    condition: "CI is green",
    dueAt: "2026-12-14T10:00:00.000Z",
  },
  coordinator_unwatch: { id: "watch_1" },
  coordinator_standing_order: { text: "Run the linter.", scope: { kind: "all-overseen" } },
  coordinator_gather_evidence: { question: "Is it safe?", workTools: false },
  coordinator_attach_evidence: { items: [], noWorkToolEvidence: true },
  coordinator_machine: {},
  coordinator_flags: {},
};

const scopeForTool = (name: string) =>
  OVERSEEN_ONLY.includes(name) ? workerScope : coordinatorScope;

it("declares exactly the nineteen coordinator tools and no message or handover tool", () => {
  expect(Object.keys(CoordinatorToolkit.tools).toSorted()).toEqual(ALL_TOOLS);
  expect(ALL_TOOLS).toHaveLength(19);
  expect(ALL_TOOLS).not.toContain("coordinator_message");
  expect(ALL_TOOLS).not.toContain("coordinator_handover");
  expect(Object.keys(validArguments).toSorted()).toEqual(ALL_TOOLS);
});

it.effect("an overseen thread's status report reaches the service under its own thread id", () => {
  const seen: Array<unknown> = [];
  let ignored: "done-needs-evidence" | "passed-needs-evidence" = "done-needs-evidence";
  return Effect.gen(function* () {
    for (const stageIgnored of ["done-needs-evidence", "passed-needs-evidence"] as const) {
      ignored = stageIgnored;
      const result = yield* call(
        "coordinator_report_status",
        { stage: "done", update: "All merged", needs: "review", step: "wrap up" },
        workerScope,
      );
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({
        recorded: true,
        overseer: { threadId: COORDINATOR, title: "Coordinator" },
        stageIgnored,
        woke: true,
      });
    }
    expect(seen).toEqual(
      Array.from({ length: 2 }, () => ({
        caller: { kind: "thread", threadId: WORKER },
        threadId: WORKER,
        report: { stage: "done", update: "All merged", needs: "review", step: "wrap up" },
      })),
    );
  }).pipe(
    Effect.provide(
      registration(
        serviceLayer({
          reportStatus: (caller, threadId, report) =>
            Effect.sync(() => {
              seen.push({ caller, threadId, report });
              return {
                recorded: true as const,
                overseer: { threadId: COORDINATOR, title: "Coordinator" },
                stageIgnored: ignored,
                woke: true,
              };
            }),
        }),
      ),
    ),
  );
});

it.effect(
  "a status report from a thread that is not overseen is refused before the service",
  () => {
    const seen: Array<unknown> = [];
    return Effect.gen(function* () {
      const stale = yield* call(
        "coordinator_report_status",
        { update: "Done", needs: "nothing" },
        scopeFor(STRANGER, "overseen"),
      );
      expect(failureOf(stale)).toMatchObject({
        _tag: "CoordinatorError",
        reason: "grant_refused",
        detail: "only a thread the coordinator oversees may call this",
      });
      const coordinator = yield* call(
        "coordinator_report_status",
        { update: "Done", needs: "nothing" },
        scopeFor(COORDINATOR, "overseen"),
      );
      expect(failureOf(coordinator)).toMatchObject({ reason: "grant_refused" });
      expect(seen).toEqual([]);
    }).pipe(
      Effect.provide(
        registration(
          serviceLayer({
            reportStatus: () => Effect.sync(() => seen.push("reportStatus")).pipe(Effect.die),
          }),
        ),
      ),
    );
  },
);

it.effect(
  "the coordinator's set_stage returns a recorded claim unchanged and a source refusal as the error",
  () => {
    const seen: Array<unknown> = [];
    let refuse = false;
    return Effect.gen(function* () {
      const claimed = yield* call(
        "coordinator_set_stage",
        { threadId: WORKER, stage: "done" },
        coordinatorScope,
      );
      expect(claimed.isError).toBe(false);
      expect(claimed.structuredContent).toEqual({
        stage: {
          value: { stage: "building", step: null, stageSource: "coordinator" },
          source: "coordinator",
          observedAt: "2026-12-14T09:00:00.000Z",
          budgetSeconds: null,
        },
        claimRecorded: "done-needs-evidence",
      });
      refuse = true;
      const refused = yield* call(
        "coordinator_set_stage",
        { threadId: WORKER, stage: "building", step: "tests" },
        coordinatorScope,
      );
      expect(failureOf(refused)).toMatchObject({
        reason: "stage_owned_by_source",
        detail: "dispatch owns this stage",
      });
      expect(seen).toEqual([
        {
          caller: { kind: "thread", threadId: COORDINATOR },
          threadId: WORKER,
          input: { stage: "done" },
        },
        {
          caller: { kind: "thread", threadId: COORDINATOR },
          threadId: WORKER,
          input: { stage: "building", step: "tests" },
        },
      ]);
    }).pipe(
      Effect.provide(
        registration(
          serviceLayer({
            setStage: (caller, threadId, input) => {
              seen.push({ caller, threadId, input });
              return refuse
                ? Effect.fail(
                    new CoordinatorError({
                      reason: "stage_owned_by_source",
                      detail: "dispatch owns this stage",
                    }),
                  )
                : Effect.succeed({
                    stage: {
                      value: {
                        stage: "building" as const,
                        step: null,
                        stageSource: "coordinator" as const,
                      },
                      source: "coordinator" as const,
                      observedAt: "2026-12-14T09:00:00.000Z" as never,
                      budgetSeconds: null,
                    },
                    claimRecorded: "done-needs-evidence" as const,
                  });
            },
          }),
        ),
      ),
    );
  },
);

it.effect("raise_call returns the service's lint list as call_card_invalid detail, exactly", () => {
  const seen: Array<unknown> = [];
  return Effect.gen(function* () {
    const result = yield* call("coordinator_raise_call", draft, coordinatorScope);
    expect(failureOf(result)).toEqual({
      _tag: "CoordinatorError",
      reason: "call_card_invalid",
      detail: "question: too long\nreverse.how: missing",
    });
    expect(seen).toEqual([{ kind: "thread", threadId: COORDINATOR }]);
  }).pipe(
    Effect.provide(
      registration(
        serviceLayer({
          raiseCall: (caller) => {
            seen.push(caller);
            return Effect.fail(
              new CoordinatorError({
                reason: "call_card_invalid",
                detail: "question: too long\nreverse.how: missing",
              }),
            );
          },
        }),
      ),
    ),
  );
});

it.effect("a thread that is not the coordinator is refused every coordinator-only tool", () => {
  const seen: Array<string> = [];
  const track = (name: string) => () => Effect.sync(() => seen.push(name)).pipe(Effect.die);
  return Effect.gen(function* () {
    for (const [label, invocation] of [
      ["unlisted stranger", scopeFor(STRANGER, "coordinator")],
      ["overseen worker", scopeFor(WORKER, "coordinator")],
    ] as const) {
      for (const name of [
        "coordinator_overview",
        "coordinator_raise_call",
        "coordinator_check_grant",
      ]) {
        const result = yield* call(name, validArguments[name]!, invocation);
        expect(failureOf(result), `${label} ${name}`).toMatchObject({
          _tag: "CoordinatorError",
          reason: "grant_refused",
          detail: "only the coordinator thread may call this",
        });
      }
    }
    for (const name of COORDINATOR_ONLY) {
      const result = yield* call(name, validArguments[name]!, scopeFor(WORKER, "coordinator"));
      expect(failureOf(result), name).toMatchObject({ reason: "grant_refused" });
    }
    expect(seen).toEqual([]);
  }).pipe(
    Effect.provide(
      registration(
        serviceLayer({
          snapshot: track("snapshot"),
          raiseCall: track("raiseCall"),
          checkGrant: track("checkGrant"),
          handoverContext: track("handoverContext"),
          oversee: track("oversee"),
          release: track("release"),
          setStage: track("setStage"),
          estimate: track("estimate"),
          completeCall: track("completeCall"),
          watch: track("watch"),
          removeWatch: track("removeWatch"),
          upsertStandingOrder: track("upsertStandingOrder"),
          gatherEvidence: track("gatherEvidence"),
          machine: track("machine"),
          flags: track("flags"),
        }),
      ),
    ),
  );
});

it.effect("an overseen thread cannot see or call a coordinator-only tool", () => {
  const seen: Array<string> = [];
  return Effect.gen(function* () {
    const result = yield* call("coordinator_overview", {}, workerScope).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(JSON.stringify(result)).toContain("coordinator_overview");
    expect(seen).toEqual([]);
  }).pipe(
    Effect.provide(
      registration(
        serviceLayer({ snapshot: () => Effect.sync(() => seen.push("snapshot")).pipe(Effect.die) }),
      ),
    ),
  );
});

it.effect("an overseen thread may hold only itself; the coordinator may hold any thread", () => {
  const seen: Array<unknown> = [];
  return Effect.gen(function* () {
    const hold = {
      threadId: OTHER_WORKER,
      until: "2026-12-14T12:00:00.000Z",
      reason: "waiting on CI",
    };
    const refused = yield* call("coordinator_set_hold", hold, workerScope);
    expect(failureOf(refused)).toMatchObject({
      _tag: "CoordinatorError",
      reason: "grant_refused",
    });
    expect(seen).toEqual([]);

    const own = yield* call("coordinator_set_hold", { ...hold, threadId: WORKER }, workerScope);
    expect(own.isError).toBe(false);
    expect(own.structuredContent).toEqual({});
    const cleared = yield* call(
      "coordinator_set_hold",
      { threadId: WORKER, clear: true },
      workerScope,
    );
    expect(cleared.isError).toBe(false);
    const byCoordinator = yield* call("coordinator_set_hold", hold, coordinatorScope);
    expect(byCoordinator.isError).toBe(false);
    expect(seen).toEqual([
      { caller: { kind: "thread", threadId: WORKER }, input: { ...hold, threadId: WORKER } },
      { caller: { kind: "thread", threadId: WORKER }, input: { threadId: WORKER, clear: true } },
      { caller: { kind: "thread", threadId: COORDINATOR }, input: hold },
    ]);

    const unrelated = yield* call(
      "coordinator_set_hold",
      { ...hold, threadId: STRANGER },
      scopeFor(STRANGER, "overseen"),
    );
    expect(failureOf(unrelated)).toMatchObject({ reason: "grant_refused" });
    expect(seen).toHaveLength(3);
  }).pipe(
    Effect.provide(
      registration(
        serviceLayer({
          setHold: (caller, input) => Effect.sync(() => void seen.push({ caller, input })),
        }),
      ),
    ),
  );
});

it.effect("with the service absent every coordinator tool fails with not_configured", () =>
  Effect.gen(function* () {
    for (const name of ALL_TOOLS) {
      const result = yield* call(name, validArguments[name]!, scopeForTool(name));
      expect(failureOf(result), name).toMatchObject({
        _tag: "CoordinatorError",
        reason: "not_configured",
      });
    }
  }).pipe(Effect.provide(registration(undefined))),
);

it.effect("a thread lists only the coordinator tools its role allows", () =>
  Effect.gen(function* () {
    expect(yield* offered(workerScope)).toEqual([...OVERSEEN_ONLY, ...EITHER].toSorted());
    expect(yield* offered(coordinatorScope)).toEqual([...COORDINATOR_ONLY, ...EITHER].toSorted());
    expect(yield* offered(scopeFor(STRANGER))).toEqual([]);
    expect(yield* offered(scopeFor(undefined))).toEqual([]);
    expect(
      yield* offered({
        ...workerScope,
        thread: { ...workerScope.thread!, subagent: true },
      }),
    ).toEqual([]);
  }).pipe(Effect.provide(registration(serviceLayer({})))),
);

it.effect(
  "a coordinator tool maps each parameter shape to the service call of the same meaning",
  () => {
    const seen: Array<unknown> = [];
    const caller = { kind: "thread", threadId: COORDINATOR };
    const note = (name: string, ...args: ReadonlyArray<unknown>) => {
      seen.push([name, ...args]);
      return Effect.fail(new CoordinatorError({ reason: "not_found", detail: name }));
    };
    return Effect.gen(function* () {
      const failures: Array<unknown> = [];
      const run = (name: string, args: Record<string, unknown>, scope = coordinatorScope) =>
        call(name, args, scope).pipe(
          Effect.map((result) => failures.push(failureOf(result)?.detail)),
        );
      yield* run("coordinator_complete_call", {
        callId: "call_1",
        done: "applied",
        note: "Merged",
      });
      yield* run("coordinator_complete_call", { callId: "call_2", answerWhy: "Freeze" });
      yield* run("coordinator_check_grant", {
        request: { action: "restart-rucode" },
        record: true,
      });
      yield* run("coordinator_oversee", { threadId: WORKER });
      yield* run("coordinator_release", { threadId: WORKER });
      yield* run("coordinator_estimate", {
        threadId: WORKER,
        label: "CI",
        dueAt: "2026-12-14T10:00:00.000Z",
      });
      yield* run("coordinator_watch", {
        label: "CI",
        condition: "green",
        dueAt: "2026-12-14T10:00:00.000Z",
      });
      yield* run("coordinator_unwatch", { id: "watch_1" });
      yield* run("coordinator_flags", {});
      yield* run("coordinator_flags", { status: "open" });
      yield* run(
        "coordinator_attach_evidence",
        { items: [], noWorkToolEvidence: true },
        workerScope,
      );
      yield* run("coordinator_record_creation", { kind: "worktree", path: "/tmp/w" }, workerScope);
      expect(seen).toEqual([
        ["completeCall", caller, "call_1", { done: "applied", note: "Merged" }],
        ["completeCall", caller, "call_2", { answerWhy: "Freeze" }],
        ["checkGrant", caller, { request: { action: "restart-rucode" }, record: true }],
        ["oversee", caller, { threadId: WORKER }],
        ["release", caller, WORKER],
        ["estimate", caller, WORKER, { label: "CI", dueAt: "2026-12-14T10:00:00.000Z" }],
        ["watch", caller, { label: "CI", condition: "green", dueAt: "2026-12-14T10:00:00.000Z" }],
        ["removeWatch", caller, "watch_1"],
        ["flags", caller, {}],
        ["flags", caller, { status: "open" }],
        [
          "attachEvidence",
          { kind: "thread", threadId: WORKER },
          { items: [], noWorkToolEvidence: true },
        ],
        [
          "recordCreation",
          { kind: "thread", threadId: WORKER },
          { kind: "worktree", path: "/tmp/w" },
        ],
      ]);
      expect(failures).toHaveLength(12);
    }).pipe(
      Effect.provide(
        registration(
          serviceLayer({
            completeCall: (c, id, input) => note("completeCall", c, id, input),
            checkGrant: (c, input) => note("checkGrant", c, input),
            oversee: (c, input) => note("oversee", c, input),
            release: (c, id) => note("release", c, id),
            estimate: (c, id, input) => note("estimate", c, id, input),
            watch: (c, input) => note("watch", c, input),
            removeWatch: (c, id) => note("removeWatch", c, id),
            flags: (c, input) => note("flags", c, input),
            attachEvidence: (c, input) => note("attachEvidence", c, input),
            recordCreation: (c, input) => note("recordCreation", c, input),
          }),
        ),
      ),
    );
  },
);

it.effect("a standing order is added, and retiring one returns it with its retirement time", () => {
  const order: StandingOrder = {
    id: "order_1" as never,
    text: "Run the linter.",
    scope: { kind: "all-overseen" },
    createdAt: "2026-12-14T08:00:00.000Z" as never,
    createdBy: "coordinator",
    retiredAt: null,
  };
  const seen: Array<unknown> = [];
  return Effect.gen(function* () {
    const added = yield* call(
      "coordinator_standing_order",
      { text: "Run the linter.", scope: { kind: "all-overseen" } },
      coordinatorScope,
    );
    expect(added.structuredContent).toEqual({ order });
    const retired = yield* call(
      "coordinator_standing_order",
      { retire: "order_1" },
      coordinatorScope,
    );
    expect(retired.structuredContent).toEqual({
      order: { ...order, retiredAt: "1970-01-01T00:00:00.000Z" },
    });
    const missing = yield* call(
      "coordinator_standing_order",
      { retire: "order_9" },
      coordinatorScope,
    );
    expect(failureOf(missing)).toMatchObject({
      reason: "not_found",
      detail: "no standing order order_9",
    });
    expect(seen).toEqual([
      ["upsert", { text: "Run the linter.", scope: { kind: "all-overseen" } }],
      ["retire", "order_1"],
    ]);
  }).pipe(
    Effect.provide(
      registration(
        serviceLayer({
          upsertStandingOrder: (_caller, input) =>
            Effect.sync(() => {
              seen.push(["upsert", input]);
              return order;
            }),
          snapshot: () => Effect.succeed({ standingOrders: [order] } as never),
          retireStandingOrder: (_caller, id) => Effect.sync(() => void seen.push(["retire", id])),
        }),
      ),
    ),
  );
});
