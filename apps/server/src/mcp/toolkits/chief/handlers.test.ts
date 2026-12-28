import { expect, it } from "@effect/vitest";
import {
  CoordinatorCallId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  StandingOrderId,
  ThreadId,
  type ChiefSnapshot,
  type CoordinatorCall,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as ChiefCards from "../../../chief/ChiefCards.ts";
import * as Chief from "../../../chief/ChiefService.ts";
import * as ChiefSettings from "../../../chief/ChiefSettings.ts";
import * as WorkState from "../../../chief/WorkState.ts";
import { ChiefService } from "../../../chief/services.ts";
import * as Coordinator from "../../../coordinator/CoordinatorService.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { ToolCallGate } from "../../../orchestration-v2/ToolCallGate.ts";
import * as QuestionInbox from "../../../questions/QuestionInbox.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const environmentId = EnvironmentId.make("here");
const threadId = ThreadId.make("chief");
const thread = {
  threadId,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: "provider",
};
const local: McpInvocationScope = {
  environmentId,
  thread,
  chiefThreadId: threadId,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "chief",
};
const client = {
  sessionId: "linked",
  label: "Peer",
  access: "full-access" as const,
  linked: true,
  linkedEnvironmentId: EnvironmentId.make("there"),
};
const linked: McpInvocationScope = { ...local, thread: undefined, client };
const peerRef = { environmentId, kind: "thread", id: "driver" };
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "chief-handlers", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "chief-handlers", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const toolkitWith = (chief: Partial<ChiefService["Service"]>) =>
  McpHttpServer.layerChiefToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(Layer.mergeAll(WorkState.layer, ChiefCards.layer, ChiefSettings.layer)),
    Layer.provide(
      Layer.succeed(ChiefService, {
        ...Chief.unavailable,
        current: Effect.succeed({ environmentId, threadId, on: true }),
        ...chief,
      }),
    ),
  );
const toolkit = toolkitWith({});

const call = (scope: McpInvocationScope, name: string, args: Record<string, unknown>) =>
  Effect.flatMap(McpServer.McpServer, (server) => server.callTool({ name, arguments: args })).pipe(
    Effect.provideService(McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const at = "2026-12-20T10:00:00.000Z";
const fact = <A>(value: A) => ({
  value,
  source: "rucode-events" as const,
  observedAt: at,
  budgetSeconds: null,
});

const thread_ = (
  id: string,
  title: string,
  overrides: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord => ({
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("project:made-up"),
  title,
  link: {
    threadId: ThreadId.make(id),
    overseerThreadId: ThreadId.make("coordinator"),
    reason: "launched-by-coordinator",
    createdAt: at,
    createdBy: "auto",
    releasedAt: null,
  },
  settledAt: null,
  provider: fact({ providerKind: "claude", model: "model-a" }),
  helpers: fact({ claude: 0, codex: 0 }),
  status: fact({ threadStatus: "running", update: "Working through it", needs: "nothing" }),
  stage: fact({ stage: "building", step: "Writing the tests first", stageSource: "status-tool" }),
  health: "ok",
  group: "on-track",
  waitingOn: fact({ kind: "pull-request-checks", label: "Checks on the change", since: at }),
  nextExpected: fact({
    label: "Draft pull request",
    dueAt: "2026-12-20T12:30:00.000Z",
    basis: "reported",
  }),
  spend: fact({
    usd: 3.2,
    ceilingUsd: 10,
    ceilingSource: "status-tool",
    driverUsd: 3,
    helpersUsd: 0.2,
    unpricedTurns: 0,
  }),
  run: fact(null),
  progress: fact([]),
  pullRequests: fact([
    {
      number: 41,
      title: "Made-up change",
      repository: "made-up/sample",
      state: "open",
      checks: "failing",
      url: "https://example.test/made-up/sample/pull/41",
    },
    {
      number: 40,
      title: "Older change",
      repository: "made-up/sample",
      state: "merged",
      checks: "passing",
      url: "https://example.test/made-up/sample/pull/40",
    },
  ]),
  stageClaim: null,
  hold: null,
  lastHeardAt: at,
  ...overrides,
});

const callCard = (id: string, status: CoordinatorCall["status"], question: string) =>
  ({
    id: CoordinatorCallId.make(id),
    createdAt: at,
    threadId: null,
    class: "direction",
    status,
    question,
    options: [
      { key: "go", label: "Go ahead with it" },
      { key: "wait", label: "Wait a week" },
    ],
    recommended: "go",
    chosen: null,
    why: ["It is ready", "It was asked for"].map((text) => ({
      text,
      source: { kind: "repo" as const, ref: "made-up", label: "Made-up file" },
    })),
    rejected: [{ option: "wait", text: "Nothing is gained by waiting" }],
    reverse: { reversible: true, how: "Undo", cost: "None", undoEstimate: null },
    evidence: [],
    evidenceNote: "none",
    grantEntryId: null,
    outsideGrant: false,
    comparison: null,
    actedAt: null,
    reviewedAt: null,
    previousStatus: null,
    askWhy: [],
    dispatchDecision: null,
    helperThreadId: null,
  }) satisfies CoordinatorCall;

const settledCount = 60;
const openCount = 40;
/** A long-running coordinator: mostly finished work, loud rules and a pile of decided calls. */
const desk = (
  name: string,
  { waiting = 10, question = "Should the made-up export ship" } = {},
): CoordinatorSnapshot => ({
  generatedAt: at,
  coordinatorThreadId: ThreadId.make(`coordinator-${name}`),
  profile: {
    name,
    scope: { patterns: [], unmatched: true },
    providerInstanceId: "claudeAgent",
    model: "model-a",
    dailyBudgetUsd: 100,
    createdAt: at,
  },
  runState: "on",
  spentTodayUsd: 12.5,
  sources: [],
  threadTotal: 400,
  threads: [
    ...Array.from({ length: settledCount }, (_, index) =>
      thread_(`${name}-settled-${index}`, `Settled chore ${index}`, { settledAt: at }),
    ),
    ...Array.from({ length: openCount - 2 }, (_, index) =>
      thread_(`${name}-open-${index}`, `${name} open piece ${index} of made-up work`),
    ),
    thread_(`${name}-failed`, `${name} broken import`, {
      settledAt: at,
      health: "failed",
      group: "done",
    }),
    thread_(`${name}-waiting`, `${name} needs a sign-off`, {
      group: "needs-you",
      waitingOn: fact({ kind: "person", label: "Your sign-off", since: at }),
    }),
  ],
  calls: {
    open: [
      ...Array.from({ length: 50 - waiting }, (_, index) =>
        callCard(`call_${name}_decided_${index}`, "to-review", `Decided already ${index}`),
      ),
      ...Array.from({ length: waiting }, (_, index) =>
        callCard(`call_${name}_${index}`, "waits-for-you", `${question} ${index}?`),
      ),
    ],
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: waiting, toReview: 50 - waiting },
  },
  rules: Array.from({ length: 17 }, () => ({
    id: "thread-failed" as const,
    effect: "now" as const,
    defaultEffect: "now" as const,
    snoozedUntil: null,
    firesToday: Array.from({ length: 100 }, (_, index) => ({
      at,
      threadId: null,
      summary: `Rule fired ${index}`,
    })),
    lastFiredAt: at,
  })),
  cacheWindow: fact(null),
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: [],
  standingOrders: Array.from({ length: 30 }, (_, index) => ({
    id: StandingOrderId.make(`order_${index}`),
    text: `Standing order text ${index} `.repeat(10),
    scope: { kind: "all-overseen" as const },
    createdAt: at,
    createdBy: "person" as const,
    retiredAt: null,
  })),
  host: fact(null),
  spend: fact(null),
  modelMix: fact(null),
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: fact(null),
});

const workstation = EnvironmentId.make("workstation");
const laptop = EnvironmentId.make("laptop");

const servers = (local: CoordinatorSnapshot, remote: CoordinatorSnapshot) => {
  const peer = (id: EnvironmentId, label: string) => ({
    environmentId: id,
    label,
    access: "full-access" as const,
    status: "reachable" as const,
  });
  return Layer.mergeAll(
    Layer.succeed(Coordinator.CoordinatorService, {
      ...Coordinator.unavailable,
      subscribe: () => Stream.succeed(local),
      directory: () =>
        Effect.succeed({
          environmentId,
          environmentLabel: "devbox",
          profile: local.profile ?? null,
          threadId: local.coordinatorThreadId,
        }),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- linked machines need live servers; only their answers are under test.
    Layer.mock(PeerLinks.PeerLinks)({
      disabled: undefined,
      list: Effect.succeed([peer(workstation, "workstation"), peer(laptop, "laptop")] as never),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- as above.
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      call: (input) =>
        input.environmentId === workstation
          ? (Effect.succeed({
              environmentId: workstation,
              environmentLabel: "workstation",
              profile: remote.profile,
              threadId: remote.coordinatorThreadId,
              snapshot: remote,
            }) as never)
          : Effect.fail("offline" as never),
    }),
  );
};

type Answer = {
  coordinators: Array<{
    machine: string;
    coordinator: string | null;
    answered: boolean;
    state: string | null;
    spentTodayUsd: number | null;
    work: Array<Record<string, unknown> & { title: string }>;
    questions: Array<Record<string, unknown> & { id: string }>;
    callsToReview: number;
    leftOut?: { work: number; readWith: string };
  }>;
  leftOut?: Record<string, unknown>;
  snapshot: ChiefSnapshot;
};

const ask = Effect.gen(function* () {
  const result = yield* call(local, "chief_overview", {});
  expect(result.isError, JSON.stringify(result.content).slice(0, 600)).toBe(false);
  const [content] = result.content;
  const text = content?.type === "text" ? content.text : "";
  return { text, answer: result.structuredContent as unknown as Answer };
});

const oversized = (local: CoordinatorSnapshot, remote: CoordinatorSnapshot) =>
  ask.pipe(Effect.provide(Layer.mergeAll(toolkit, servers(local, remote))));

it.effect("keeps the whole overview under 20,000 characters and counts what it cut", () =>
  Effect.gen(function* () {
    const home = desk("Home");
    const office = desk("Office");
    expect(JSON.stringify([home, office]).length).toBeGreaterThan(500_000);
    expect(home.threads).toHaveLength(100);
    const { text, answer } = yield* oversized(home, office);

    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(JSON.stringify(answer).length).toBeLessThanOrEqual(20_000);
    expect(answer.coordinators.map((entry) => [entry.coordinator, entry.machine])).toEqual([
      ["Home", "devbox"],
      ["Office", "workstation"],
      [null, "laptop"],
    ]);
    expect(answer.coordinators[2]?.answered).toBe(false);
    for (const [index, name] of ["Home", "Office"].entries()) {
      const entry = answer.coordinators[index]!;
      expect(entry).toMatchObject({ answered: true, state: "on", spentTodayUsd: 12.5 });
      expect(entry.work.length + (entry.leftOut?.work ?? 0)).toBe(openCount);
      expect(entry.leftOut!.work).toBeGreaterThan(0);
      expect(entry.leftOut!.readWith).not.toBe("");
      const titles = entry.work.map(({ title }) => title);
      expect(titles).toContain(`${name} broken import`);
      expect(titles).toContain(`${name} needs a sign-off`);
      expect(entry.callsToReview).toBe(40);
      expect(entry.questions.map(({ id }) => id)).toEqual(
        Array.from({ length: 10 }, (_, at) => `call_${name}_${at}`),
      );
      expect(entry.questions[0]).toMatchObject({
        question: "Should the made-up export ship 0?",
        options: [
          { key: "go", label: "Go ahead with it" },
          { key: "wait", label: "Wait a week" },
        ],
        recommended: "go",
        since: at,
      });
    }
    const signOff = answer.coordinators[0]!.work.find(({ title }) =>
      title.endsWith("needs a sign-off"),
    );
    expect(signOff).toMatchObject({
      threadId: "Home-waiting",
      state: "building: Writing the tests first",
      waitsFor: "Your sign-off",
      finish: "2026-12-20T12:30:00.000Z Draft pull request",
      money: "$3.20 of $10",
      pullRequests: ["sample#41 open, checks failing"],
    });
    for (const absent of ["Settled chore", "Rule fired", "Standing order", "Decided already"])
      expect(text).not.toContain(absent);
  }),
);

it.effect("never cuts a waiting question, however many there are", () =>
  Effect.gen(function* () {
    const question = "Should the made-up export ship before the made-up review ".repeat(4);
    const { text, answer } = yield* oversized(
      desk("Home", { waiting: 50, question }),
      desk("Office", { waiting: 50, question }),
    );

    expect(text.length).toBeLessThanOrEqual(20_000);
    for (const [index, name] of ["Home", "Office"].entries())
      expect(answer.coordinators[index]!.questions.map(({ id }) => id)).toEqual(
        Array.from({ length: 50 }, (_, at) => `call_${name}_${at}`),
      );
  }),
);

it.effect("drops Chief's oldest history when it alone is past the limit", () =>
  Effect.gen(function* () {
    const done = Array.from({ length: 100 }, (_, index) => ({
      id: `done-${index}`,
      at,
      title: `Made-up action ${index}`,
      why: "Because it was needed. ".repeat(20),
      from: null,
      to: null,
      environmentId,
      undo: "none" as const,
    }));
    const snapshot: ChiefSnapshot = {
      chiefThreadId: threadId,
      profile: null,
      cards: [],
      comingUp: [],
      done,
      finished: [],
      handedOn: [],
      memories: [],
    };
    const { text, answer } = yield* ask.pipe(
      Effect.provide(toolkitWith({ snapshot: Stream.succeed(snapshot) })),
    );

    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(answer.snapshot.done.length).toBeGreaterThan(0);
    expect(answer.snapshot.done).toEqual(done.slice(0, answer.snapshot.done.length));
    expect(answer.leftOut).toMatchObject({ done: 100 - answer.snapshot.done.length });
  }),
);

it.effect("checks a RuCode tool once before it runs and skips Claude's already counted call", () =>
  Effect.gen(function* () {
    const checked: unknown[] = [];
    const input = { text: "Something", workspaceId: null };
    const gate = Layer.succeed(ToolCallGate, {
      gates: (id) => {
        expect(id).toBe(threadId);
        return Effect.succeed(true);
      },
      check: (request) => {
        checked.push(request);
        return Effect.succeed({ allow: false, reason: "Look-up limit" });
      },
    });
    yield* Effect.gen(function* () {
      const refused = yield* call(local, "chief_remember", input);
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([{ type: "text", text: "Look-up limit" }]);
      const claude = {
        ...local,
        thread: { ...thread, providerInstanceId: ProviderInstanceId.make("claudeAgent") },
      };
      const allowed = yield* call(claude, "chief_overview", {});
      expect(allowed.structuredContent).toEqual({
        snapshot: {
          chiefThreadId: null,
          profile: null,
          cards: [],
          comingUp: [],
          done: [],
          finished: [],
          handedOn: [],
          memories: [],
        },
        coordinators: [],
      });
    }).pipe(Effect.provide(toolkit.pipe(Layer.provide(gate))));
    expect(checked).toEqual([
      {
        threadId,
        runId: "run:mcp-test",
        toolName: "chief_remember",
        toolInput: input,
        fromHelper: false,
      },
    ]);
  }),
);

it.effect.each(["gates", "check"] as const)("refuses a tool when %s fails", (stage) =>
  Effect.gen(function* () {
    const gate = Layer.succeed(ToolCallGate, {
      gates: (id) => {
        expect(id).toBe(threadId);
        return stage === "gates" ? Effect.fail("unavailable") : Effect.succeed(true);
      },
      check: (request) => {
        expect(stage).toBe("check");
        expect(request).toEqual({
          threadId,
          runId: "run:mcp-test",
          toolName: "chief_overview",
          toolInput: {},
          fromHelper: false,
        });
        return Effect.fail("unavailable");
      },
    });
    const refused = yield* call(local, "chief_overview", {}).pipe(
      Effect.provide(toolkit.pipe(Layer.provide(gate))),
    );
    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([{ type: "text", text: "Tool access could not be checked." }]);
  }),
);

it.effect("refuses another chat even when its discovery scope claims the Chief role", () =>
  Effect.gen(function* () {
    for (const scope of [
      {
        ...local,
        thread: { ...thread, threadId: ThreadId.make("other") },
        chiefThreadId: ThreadId.make("other"),
      },
      { ...local, thread: { ...thread, subagent: true } },
      { ...local, environmentId: EnvironmentId.make("elsewhere") },
    ]) {
      const response = yield* call(scope, "chief_remember", {
        text: "Something",
        workspaceId: null,
      });
      expect(response.isError).toBe(true);
      const content = response.content[0];
      expect(content?.type === "text" && JSON.parse(content.text)).toMatchObject({
        code: "capability_denied",
        message: "Only Chief can use this tool.",
      });
    }
  }).pipe(Effect.provide(toolkit)),
);

it.effect("refuses Chief reminders from a restricted linked chat with the Chief-only message", () =>
  Effect.gen(function* () {
    const scope = { ...local, thread: { ...thread, threadId: ThreadId.make("linked-chat") } };
    const response = yield* call(scope, "chief_remind", {
      at: "2026-11-02T10:00:00.000Z",
      title: "Check alerts",
      workspaceId: null,
    });
    expect(response.isError).toBe(true);
    const block = response.content[0];
    expect(block?.type === "text" && JSON.parse(block.text)).toMatchObject({
      code: "capability_denied",
      message: "Only Chief can use this tool.",
    });
  }).pipe(
    Effect.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
      ...threads,
      getThreadShell: (id) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" }),
          linkOrigin: { sessionId: "linked", label: "Peer", access: "auto" },
        }),
    })),
    Effect.provide(Layer.merge(toolkit, McpToolAccessTestkit.liveThreadsLayer)),
  ),
);

it.effect("accepts linked work reads only from the server itself with full access", () =>
  Effect.gen(function* () {
    const input = { ref: peerRef };
    const allowed = yield* call(linked, "chief_work_state", input);
    expect(allowed.isError).not.toBe(true);
    expect(allowed.structuredContent).toEqual({ fingerprint: null });
    const denied: McpInvocationScope[] = [
      local,
      { ...linked, thread },
      {
        ...linked,
        client: {
          ...client,
          senderThread: { environmentId: client.linkedEnvironmentId, threadId, title: "Chief" },
        },
      },
      { ...linked, client: { ...client, linked: false } },
      { ...linked, client: { ...client, access: "read-only" } },
      { ...linked, client: { ...client, access: "auto" } },
      { ...linked, runtimeModeCeiling: "auto" },
      { ...linked, linkedEnvironments: false },
      {
        ...linked,
        client: { ...client, narrowedTo: { runtimeMode: "auto", interactionMode: "default" } },
      },
      {
        ...linked,
        client: { ...client, narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" } },
      },
    ];
    for (const scope of denied) {
      const result = yield* call(scope, "chief_work_state", input);
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining("capability_denied"),
      });
    }
  }).pipe(Effect.provide(toolkit)),
);

it.effect("binds the question to its sending link and the answer to the original server", () =>
  Effect.gen(function* () {
    const received: unknown[] = [];
    const answer = {
      by: "chief" as const,
      kind: "option" as const,
      optionKey: "wait",
      text: null,
      at: "2026-01-01T00:00:00.000Z",
    };
    const inbox = Layer.succeed(QuestionInbox.QuestionInbox, {
      state: Effect.die("unused"),
      changes: Stream.empty,
      older: Effect.succeed([]),
      refresh: Effect.void,
      showRefusals: () => Effect.void,
      holds: { read: Effect.die("unused"), changes: Stream.empty },
      chief: {
        receiveQuestion: (input) =>
          Effect.sync(() => {
            received.push(input);
          }),
        resolve: (input, from) =>
          Effect.sync(() => {
            received.push({ input, from });
            return answer;
          }),
        answerCoordinator: () => Effect.succeed(answer),
      },
    });
    const ref = { ...peerRef, environmentId: client.linkedEnvironmentId };
    const question = {
      ref,
      from: "Build",
      text: "Ship?",
      why: "Ready",
      options: [],
      irreversible: false,
    };
    yield* Effect.gen(function* () {
      expect((yield* call(linked, "chief_receive_question", question)).isError).not.toBe(true);
      expect(
        (yield* call(linked, "chief_receive_question", { ...question, ref: peerRef })).isError,
      ).toBe(true);
      expect((yield* call(linked, "chief_receive_answer", { ref, answer })).isError).toBe(true);
      const result = yield* call(linked, "chief_receive_answer", { ref: peerRef, answer });
      expect(result.structuredContent).toEqual({ answer });
      expect(received).toEqual([
        question,
        { input: { ref: peerRef, answer }, from: client.linkedEnvironmentId },
      ]);
    }).pipe(Effect.provide(toolkit.pipe(Layer.provide(inbox))));
  }),
);

it.effect("refuses every linked write when a chat calls it directly", () =>
  Effect.gen(function* () {
    const writes = [
      {
        name: "chief_receive_question",
        args: {
          ref: peerRef,
          from: "Build",
          text: "Start?",
          why: "Ready",
          options: [],
          irreversible: false,
        },
      },
      {
        name: "chief_receive_answer",
        args: {
          ref: peerRef,
          answer: {
            by: "person",
            kind: "typed",
            optionKey: null,
            text: "Yes",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      {
        name: "chief_apply_setting",
        args: { setting: "notify", valueJson: '"questions"', why: "Fewer interruptions" },
      },
    ];
    for (const { name, args } of writes) {
      for (const scope of [local, { ...linked, client: { ...client, access: "auto" as const } }]) {
        const result = yield* call(scope, name, args);
        expect(result.isError, name).toBe(true);
        const block = result.content[0];
        expect(block?.type === "text" && JSON.parse(block.text), name).toMatchObject({
          code: "capability_denied",
          message: "Only a linked server with full access can use this tool.",
        });
      }
      const accepted = yield* call(linked, name, args);
      const block = accepted.content[0];
      expect(block?.type === "text" && JSON.parse(block.text), name).toMatchObject({
        _tag: "ChiefError",
        reason: "not-available",
      });
    }
  }).pipe(Effect.provide(toolkit)),
);
