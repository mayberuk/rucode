// oxlint-disable effecttsgo/node-builtin-import -- reads the eval case file the list mocks live in
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  MessageId,
  RunId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import type { ChiefCard, ChiefSnapshot } from "@t3tools/contracts/chief";
import {
  CoordinatorCallId,
  StandingOrderId,
  type CoordinatorCall,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
} from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { LoginReading, PromiseMode, ListEvent } from "@t3tools/contracts/promises";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { makeMessage, makeRun } from "../../../../testkit/PersistenceFixtures.ts";
import * as ChiefCards from "../../../chief/ChiefCards.ts";
import * as Chief from "../../../chief/ChiefService.ts";
import * as ChiefSettings from "../../../chief/ChiefSettings.ts";
import * as WorkState from "../../../chief/WorkState.ts";
import {
  ChiefCards as ChiefCardsService,
  ChiefDirectory,
  ChiefService,
} from "../../../chief/services.ts";
import * as Services from "../../../chief/services.ts";
import * as Coordinator from "../../../coordinator/CoordinatorService.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { ToolCallGate } from "../../../orchestration-v2/ToolCallGate.ts";
import * as CoordinatorStore from "../../../persistence/CoordinatorStore.ts";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import * as PromiseEntries from "../../../promises/PromiseEntries.ts";
import { PromiseList } from "../../../promises/PromiseList.ts";
import { listText, type ListInput } from "../../../promises/listText.ts";
import { trialReport } from "../../../promises/trialReport.ts";
import { WorkReading } from "../../../promises/WorkReading.ts";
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

const toolkitWith = (
  chief: Partial<ChiefService["Service"]>,
  cards: Layer.Layer<ChiefCardsService> = ChiefCards.layer,
  threads = McpToolAccessTestkit.liveThreadsLayer,
) =>
  McpHttpServer.layerChiefToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(threads),
    Layer.provide(Layer.mergeAll(WorkState.layer, cards, ChiefSettings.layer)),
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

const servers = (local: CoordinatorSnapshot, ...remotes: CoordinatorSnapshot[]) => {
  const answering = new Map(
    remotes.map((remote, index) => [
      index === 0 ? workstation : EnvironmentId.make(`linked-${index}`),
      remote,
    ]),
  );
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
      list: Effect.succeed([...answering.keys(), laptop].map((id) => peer(id, id)) as never),
    }),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- as above.
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      call: (input) => {
        const remote = answering.get(input.environmentId);
        return remote
          ? (Effect.succeed({
              environmentId: input.environmentId,
              environmentLabel: input.environmentId,
              profile: remote.profile,
              threadId: remote.coordinatorThreadId,
              snapshot: remote,
            }) as never)
          : Effect.fail("offline" as never);
      },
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
    leftOut?: { work: number; questions?: number; readWith: string };
  }>;
  leftOut?: Record<string, number>;
  shortened?: number;
  snapshot: Omit<ChiefSnapshot, "cards"> & {
    cards: Array<Pick<ChiefCard, "id" | "short"> & Record<string, unknown>>;
  };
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

/** Exactly `length` characters, ending in `end`. */
const long = (length: number, end = ".") =>
  `${"made up words ".repeat(length).slice(0, length - end.length)}${end}`;
const many = <A>(length: number, item: (index: number) => A) =>
  Array.from({ length }, (_, index) => item(index));
const uuid = (kind: number, index: number) =>
  `0000000${kind}-0000-4000-8000-${String(index).padStart(12, "0")}`;

/** Every text of a card at the length its contract allows. */
const fullCard = (index: number): ChiefCard => {
  const message = index % 2 === 1;
  return {
    id: uuid(1, index),
    kind: message ? "message" : "question",
    workspaceId: long(256),
    from: long(120),
    short: long(60),
    text: long(2000),
    why: long(2000),
    options: message
      ? []
      : many(4, (option) => ({
          key: `option-${option}`,
          label: long(40),
          means: many(8, () => long(280)),
          remind: { at, title: long(120) },
          tells: { who: long(120), text: long(2000) },
        })),
    otherwise: null,
    askAgainAt: at,
    irreversible: false,
    refs: many(20, () => ({
      environmentId: EnvironmentId.make(long(256)),
      kind: "thread" as const,
      id: long(256),
      url: long(2048),
    })),
    askedAt: at,
    status: "open",
    laterUntil: null,
    answer: null,
    always: { offer: long(120), remember: long(500) },
    draft: message ? { to: long(120), text: long(2000) } : null,
  };
};

const doneEntry = (index: number, why: string) => ({
  id: uuid(2, index),
  at,
  title: long(120),
  why,
  from: why,
  to: why,
  environmentId,
  undo: "none" as const,
});
const finishedEntry = (index: number) => ({
  id: uuid(3, index),
  at,
  title: long(120),
  environmentId,
  threadId: ThreadId.make(uuid(3, index)),
});
const handedOnEntry = (index: number) => ({
  messageId: MessageId.make(uuid(4, index)),
  at,
  threads: many(20, (at) => ({ environmentId, threadId: ThreadId.make(uuid(4, at)) })),
});
const memory = (index: number) => ({
  id: uuid(5, index),
  text: long(500),
  at,
  workspaceId: null,
  always: false,
});

const chiefOwn = (overrides: Partial<ChiefSnapshot> = {}): ChiefSnapshot => ({
  chiefThreadId: threadId,
  profile: null,
  cards: [],
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
  ...overrides,
});

/** A coordinator holding only the given work and calls. */
const holding = (
  name: string,
  threads: CoordinatorThreadRecord[],
  calls: CoordinatorCall[] = [],
): CoordinatorSnapshot => ({
  ...desk(name),
  threads,
  threadTotal: threads.length,
  calls: {
    open: calls,
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: calls.length, toReview: 0 },
  },
});

const askWith = (
  own: ChiefSnapshot,
  ...coordinators: [CoordinatorSnapshot, ...CoordinatorSnapshot[]]
) =>
  ask.pipe(
    Effect.provide(
      Layer.mergeAll(toolkitWith({ snapshot: Stream.succeed(own) }), servers(...coordinators)),
    ),
  );

it.effect("shows the five newest of Chief's history, so it never pushes out running work", () =>
  Effect.gen(function* () {
    const own = chiefOwn({
      done: many(100, (index) => doneEntry(index, "Needed.")),
      finished: many(100, finishedEntry),
      handedOn: many(100, handedOnEntry),
    });
    const { text, answer } = yield* askWith(
      own,
      holding(
        "Home",
        many(10, (index) => thread_(`active-${index}`, `Active piece ${index}`)),
      ),
    );

    expect(text.length).toBeLessThanOrEqual(20_000);
    expect(answer.coordinators[0]!.work).toHaveLength(10);
    expect(answer.snapshot.done).toEqual(own.done.slice(0, 5));
    expect(answer.snapshot.finished).toEqual(own.finished.slice(0, 5));
    expect(answer.snapshot.handedOn).toEqual(own.handedOn.slice(0, 5));
    expect(answer.leftOut).toMatchObject({ done: 95, finished: 95, handedOn: 95 });
  }),
);

it.effect("sends waiting questions whole when they fit", () =>
  Effect.gen(function* () {
    const restart = long(219, " on the made-up workstation?");
    const label = long(80);
    const card = {
      ...callCard("call_restart", "waits-for-you", restart),
      options: [
        { key: "go", label },
        { key: "wait", label },
      ],
    };
    const fits = yield* oversized(
      desk("Home", { waiting: 10, question: long(270, " on devbox") }),
      holding("Office", [], [card]),
    );
    expect(fits.text.length).toBeLessThanOrEqual(20_000);
    expect(fits.answer.coordinators[0]!.questions.map(({ question }) => question)).toEqual(
      many(10, (index) => `${long(270, " on devbox")} ${index}?`),
    );
    expect(fits.answer.coordinators[1]!.questions[0]).toMatchObject({
      question: restart,
      options: card.options,
      recommended: "go",
    });
    expect(fits.answer.shortened).toBeUndefined();
  }),
);

it.effect("keeps blocked work ahead of work that is on track", () =>
  Effect.gen(function* () {
    const stuck = fact({
      stage: "blocked" as const,
      step: null,
      stageSource: "status-tool" as const,
    });
    const home = holding("Home", [
      ...many(90, (index) => thread_(`track-${index}`, `On track piece ${index}`)),
      thread_("blocked-here", "Blocked here", { stage: stuck }),
    ]);
    const { answer } = yield* oversized(
      {
        ...home,
        remoteThreads: [
          {
            environmentId: workstation,
            environmentLabel: "workstation",
            threadId: ThreadId.make("blocked-there"),
            title: "Blocked there",
            stage: "blocked",
            waitingOn: null,
            question: null,
            pullRequests: [],
            spendUsd: null,
            reportedAt: at,
          },
        ],
      },
      desk("Office"),
    );

    const [first] = answer.coordinators;
    expect(first!.leftOut!.work).toBeGreaterThan(0);
    expect(first!.work.map(({ title }) => title)).toEqual(
      expect.arrayContaining(["Blocked here", "Blocked there"]),
    );
  }),
);

it.effect("counts the work past the hundred threads a snapshot carries", () =>
  Effect.gen(function* () {
    const snapshot = holding(
      "Home",
      many(100, (index) => thread_(`open-${index}`, `Open piece ${index}`)),
    );
    const { answer } = yield* askWith(chiefOwn(), { ...snapshot, threadTotal: 130 });

    const [first] = answer.coordinators;
    expect(first!.work.length + first!.leftOut!.work).toBe(130);
  }),
);

const HISTORY = ["memories", "comingUp", "handedOn", "finished", "done"] as const;

/**
 * Checks an answer against its input: under the limit, every entry whole or in its short form, the
 * counts right, and nothing taken by a step while an earlier step still had something to take.
 */
const expectCutInOrder = (
  { text, answer }: { text: string; answer: Answer },
  own: ChiefSnapshot,
  coordinators: ReadonlyArray<CoordinatorSnapshot>,
) => {
  expect(text.length).toBeLessThanOrEqual(20_000);
  const entries = answer.coordinators.filter((entry) => entry.answered);
  expect(entries).toHaveLength(coordinators.length);
  const urgent = ({ title }: { title: string }) => title.startsWith("Urgent");
  const cards = { full: 0, short: 0, dropped: own.cards.length - answer.snapshot.cards.length };
  for (const [index, card] of answer.snapshot.cards.entries()) {
    const sent = own.cards[index]!;
    if ("text" in card) {
      cards.full++;
      expect(card).toEqual(sent);
    } else {
      cards.short++;
      expect(card).toEqual({
        id: sent.id,
        short: sent.short,
        options: sent.options.map(({ key, label }) => ({ key, label })),
      });
    }
  }
  expect(answer.leftOut?.cards ?? 0).toBe(cards.dropped);

  const questions = { full: 0, short: 0, sent: 0, dropped: 0 };
  const work = { calmCut: 0, calmSent: 0, urgentCut: 0, urgentSent: 0 };
  for (const [index, entry] of entries.entries()) {
    const input = coordinators[index]!;
    const waiting = input.calls.open.filter(({ status }) => status === "waits-for-you");
    for (const [at, question] of entry.questions.entries()) {
      const { id, question: asked, options, recommended, createdAt: since } = waiting[at]!;
      if (question.options === undefined) {
        questions.short++;
        expect(question).toEqual({ id, question: asked, recommended, since });
      } else {
        questions.full++;
        expect(question).toEqual({ id, question: asked, options, recommended, since });
      }
    }
    const dropped = waiting.length - entry.questions.length;
    expect(entry.leftOut?.questions ?? 0).toBe(dropped);
    questions.sent += entry.questions.length;
    questions.dropped += dropped;

    const titles = [...input.threads, ...(input.remoteThreads ?? [])];
    const urgentSent = entry.work.filter(urgent).length;
    expect(entry.work.length + (entry.leftOut?.work ?? 0)).toBe(titles.length);
    work.urgentSent += urgentSent;
    work.urgentCut += titles.filter(urgent).length - urgentSent;
    work.calmSent += entry.work.length - urgentSent;
    work.calmCut +=
      titles.filter((thread) => !urgent(thread)).length - (entry.work.length - urgentSent);
  }
  const shortened = cards.short + questions.short;
  expect(answer.shortened ?? 0).toBe(shortened);

  const history = { cut: 0, sent: 0 };
  for (const key of HISTORY) {
    const sent = answer.snapshot[key].length;
    expect(answer.snapshot[key]).toEqual(own[key].slice(0, sent));
    expect(sent + (answer.leftOut?.[key] ?? 0)).toBe(own[key].length);
    const shownAtMost =
      key === "memories" || key === "comingUp" ? own[key].length : Math.min(5, own[key].length);
    history.sent += sent;
    history.cut += shownAtMost - sent;
  }

  const steps = [
    { took: work.calmCut, left: work.calmSent },
    { took: history.cut, left: history.sent },
    { took: work.urgentCut, left: work.urgentSent },
    { took: cards.short + cards.dropped, left: cards.full },
    { took: questions.short, left: questions.full },
    { took: questions.dropped, left: questions.sent },
    { took: cards.dropped, left: cards.short },
  ];
  for (const [index, step] of steps.entries())
    if (step.took > 0)
      for (const [earlier, { left }] of steps.slice(0, index).entries())
        expect({ step: index, earlier, left }).toEqual({ step: index, earlier, left: 0 });
};

const askAndCheck = (
  own: ChiefSnapshot,
  ...coordinators: [CoordinatorSnapshot, ...CoordinatorSnapshot[]]
) =>
  Effect.map(askWith(own, ...coordinators), (result) => {
    expectCutInOrder(result, own, coordinators);
    return result.answer;
  });

const everydayCard = (
  index: number,
  { text = 700, why = 500, options = 3, means = 3, meaning = 120 } = {},
): ChiefCard => ({
  ...fullCard(2 * index),
  workspaceId: null,
  from: "Build",
  short: "Ship the made-up export?",
  text: long(text),
  why: long(why),
  options: many(options, (option) => ({
    key: `option-${option}`,
    label: "Ship it",
    means: many(means, () => long(meaning)),
  })),
  refs: [],
  always: null,
});

const asking = (name: string, count: number, length = 250) =>
  many(count, (index) => ({
    ...callCard(`call_${uuid(7, index)}-${name}`, "waits-for-you", long(length, " on devbox?")),
    options: many(3, (option) => ({ key: `option-${option}`, label: long(60) })),
    recommended: "option-0",
  }));
const calm = (name: string, count: number) =>
  many(count, (index) => thread_(`${name}-calm-${index}`, `Calm piece ${index}`));
const pressing = (name: string, count: number) =>
  many(count, (index) =>
    thread_(`${name}-urgent-${index}`, `Urgent piece ${index}`, { health: "failed" }),
  );
const shortMemory = (index: number) => ({ ...memory(index), text: long(100) });

it.effect("sends an ordinary day's cards and questions whole or short, never cut", () =>
  askAndCheck(
    chiefOwn({
      cards: many(4, (index) => everydayCard(index)),
      memories: many(30, shortMemory),
    }),
    holding("Home", calm("Home", 20), asking("Home", 18)),
  ),
);

it.effect("sends long cards with no questions whole or short, never cut", () =>
  askAndCheck(
    chiefOwn({
      cards: many(5, (index) =>
        everydayCard(index, { text: 1200, why: 800, options: 4, means: 5, meaning: 200 }),
      ),
      memories: many(30, shortMemory),
    }),
    holding("Home", calm("Home", 20)),
  ),
);

it.effect.each([0, 2, 4, 8, 16, 40, 100])("cuts in the written order with %i cards", (count) =>
  Effect.gen(function* () {
    const desk_ = (name: string) =>
      holding(
        name,
        [...pressing(name, 5), ...calm(name, 20)],
        asking(name, Math.min(50, count * 3)),
      );
    yield* askAndCheck(
      chiefOwn({
        cards: many(count, (index) => everydayCard(index)),
        memories: many(30, shortMemory),
        done: many(10, (index) => doneEntry(index, "Needed.")),
      }),
      desk_("Home"),
      desk_("Office"),
    );
  }),
);

it.effect("counts questions it cannot send when ten coordinators each have fifty", () =>
  Effect.gen(function* () {
    const [first, ...rest] = many(10, (index) =>
      holding(`Desk${index}`, calm(`Desk${index}`, 5), asking(`Desk${index}`, 50, 280)),
    );
    const answer = yield* askAndCheck(chiefOwn(), first!, ...rest);
    expect(answer.coordinators[0]!.leftOut).toMatchObject({ readWith: "ask that coordinator" });
  }),
);

it.effect.each([1, 2, 3])("stays under the limit with every list full, coordinators: %i", (count) =>
  Effect.gen(function* () {
    const full = (name: string): CoordinatorSnapshot => ({
      ...holding(
        name,
        many(100, (index) =>
          thread_(`${name}-${index}`, `Urgent ${long(1000)}`, {
            stage: fact({ stage: "building", step: long(120), stageSource: "status-tool" }),
            waitingOn: fact({ kind: "person", label: long(120), since: at }),
            nextExpected: fact({ label: long(120), dueAt: at, basis: "reported" }),
          }),
        ),
        many(50, (index) => ({
          ...callCard(
            `call_${uuid(count, index)}-${name}`,
            "waits-for-you",
            long(280, " on devbox (work)?"),
          ),
          options: many(4, (option) => ({
            key: `option-${option}-${"k".repeat(23)}`,
            label: long(80),
          })),
          recommended: `option-0-${"k".repeat(23)}`,
        })),
      ),
      remoteThreads: many(100, (index) => ({
        environmentId: workstation,
        environmentLabel: "workstation",
        threadId: ThreadId.make(`${name}-remote-${index}`),
        title: `Urgent ${long(290)}`,
        stage: "building" as const,
        waitingOn: long(280),
        question: long(280),
        pullRequests: [],
        spendUsd: 1,
        reportedAt: at,
      })),
    });
    const own = chiefOwn({
      cards: many(100, fullCard),
      comingUp: many(100, (index) => ({
        id: uuid(6, index),
        at,
        title: long(120),
        kind: "reminder" as const,
        cardId: null,
        workspaceId: null,
      })),
      done: many(100, (index) => doneEntry(index, long(2000))),
      finished: many(100, finishedEntry),
      handedOn: many(100, handedOnEntry),
      memories: many(200, memory),
    });
    const [first, ...rest] = ["Home", "Office", "Studio"].slice(0, count).map(full);
    yield* askAndCheck(own, first!, ...rest);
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

const promiseChief = ThreadId.make("mcp:launch:" + "a".repeat(64));
const promiseCaller = {
  ...local,
  chiefThreadId: promiseChief,
  thread: { ...thread, threadId: promiseChief },
};
const promiseToolkitFor = (threads?: typeof McpToolAccessTestkit.liveThreadsLayer) =>
  toolkitWith(
    { current: Effect.succeed({ environmentId, threadId: promiseChief, on: true }) },
    undefined,
    threads,
  );
const promiseToolkit = promiseToolkitFor();
const trackInput = {
  action: "add",
  name: "Sidebar",
  asks: [
    { text: "Add search" },
    { text: "Keep saved filters" },
    { text: "Remove the empty tab", remove: true },
  ],
};
const promisePiece = {
  environmentId,
  initiative: "sidebar",
  part: "show-saved-filters".repeat(10),
};
const entryId = "64e866a5-8c42-4015-bb1d-44b04dc23001";
const decideInput = { action: "decide", what: "drop", piece: promisePiece };
const undoInput = { action: "undo", entryId, decisionId: "64e866a5-8c42-4015-bb1d-44b04dc23002" };
const promiseRun = makeRun(
  promiseChief,
  RunId.make("active-promise-turn"),
  DateTime.makeUnsafe(at),
  { status: "running" },
);
const directoryFor = (mode: PromiseMode) =>
  Layer.succeed(ChiefDirectory, {
    find: Effect.die("Local Chief tools do not look up linked Chiefs"),
    here: Effect.succeed({
      thread: McpToolAccessTestkit.liveThreadShell(promiseChief, { activeRunId: promiseRun.id }),
      profile: {
        on: true,
        createdAt: at,
        maySettings: false,
        notify: "questions" as const,
        promises: mode,
      },
    }),
  });

const listFor = (owner: string | null, read: Partial<PromiseList["Service"]> = {}) =>
  Layer.succeed(PromiseList, {
    runsOn: Effect.succeed(owner),
    list: () => Effect.die("This call does not open the list"),
    trial: () => Effect.die("This call does not read the trial report"),
    turnText: Effect.die("This call does not build a turn entry"),
    forPost: Effect.die("This call does not post the list"),
    changes: Stream.empty,
    ...read,
  });

const entriesLayer = PromiseEntries.layer.pipe(
  Layer.provide(CoordinatorStore.layer.pipe(Layer.provide(Sqlite.layerMemory))),
  Layer.provide(NodeCrypto.layer),
);

const messageFor = (overrides: Partial<OrchestrationV2ConversationMessage>) =>
  makeMessage(promiseChief, promiseRun.userMessageId, promiseRun.requestedAt, {
    role: "user",
    runId: promiseRun.id,
    text:
      "Add search, keep saved filters, and remove the empty tab.\n" +
      "Keep this detail. ".repeat(50),
    ...overrides,
  });

const callingThreads = (message: OrchestrationV2ConversationMessage) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
      ...threads,
      getThreadShell: (id) =>
        Effect.succeed(McpToolAccessTestkit.liveThreadShell(id, { activeRunId: promiseRun.id })),
      getThreadRecords: (id, fields, filters) => {
        expect(id).toBe(promiseChief);
        expect(fields).toEqual(["runs", "messages"]);
        expect(filters).toEqual({ runIds: [promiseRun.id], messageRunIds: [promiseRun.id] });
        return Effect.succeed({
          ...McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
          runs: [promiseRun],
          messages: [message],
        });
      },
    })),
  ).pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer));

const expectRefusal = (response: Effect.Success<ReturnType<typeof call>>, message: string) => {
  expect(response.isError).toBe(true);
  const block = response.content[0];
  expect(block?.type).toBe("text");
  const data = JSON.parse(block?.type === "text" ? block.text : "{}");
  expect(data.detail ?? data.message).toBe(message);
};

it.effect.each([
  { tool: "chief_list", args: {} },
  { tool: "chief_track", args: trackInput },
])("refuses $tool from another chat or a restricted link", ({ tool, args }) =>
  Effect.gen(function* () {
    for (const scope of [
      {
        ...promiseCaller,
        thread: { ...thread, threadId: ThreadId.make("mcp:launch:" + "b".repeat(64)) },
      },
      { ...linked, client: { ...client, access: "read-only" as const } },
    ]) {
      expectRefusal(yield* call(scope, tool, args), "Only Chief can use this tool.");
    }
  }).pipe(Effect.provide(promiseToolkit)),
);

it.effect.each([
  { mode: "off", owner: null, message: "The list of promises is switched off." },
  {
    mode: "on",
    owner: "Workshop",
    message: "The list of promises runs on Workshop. Ask the Chief there.",
  },
] as const)(
  "reports why the list is unavailable in $mode with owner $owner",
  ({ mode, owner, message }) =>
    Effect.gen(function* () {
      expectRefusal(yield* call(promiseCaller, "chief_list", {}), message);
      expectRefusal(yield* call(promiseCaller, "chief_track", trackInput), message);
    }).pipe(Effect.provide(Layer.mergeAll(promiseToolkit, directoryFor(mode), listFor(owner)))),
);

it.effect.each(["trial", "on"] as const)(
  "returns the whole list with both logins on %s",
  (mode) => {
    const text =
      '1. Search: waits for you. "Use the old index?"\nRead 10:00 (home) and 09:59 (work). 2 more.';
    return Effect.gen(function* () {
      const result = yield* call(promiseCaller, "chief_list", {});
      expect(result.structuredContent).toEqual({ text, leftOut: 2 });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          promiseToolkit,
          directoryFor(mode),
          listFor(null, {
            list: (view) => {
              expect(view).toEqual({ view: "now" });
              return Effect.succeed({
                text,
                leftOut: 2,
                lines: [],
                coverage: text.split("\n")[1]!,
              });
            },
          }),
        ),
      ),
    );
  },
);

it.effect("returns the trial report for the requested dates", () => {
  const from = "2026-12-19T00:00:00.000Z";
  const to = "2026-12-20T00:00:00.000Z";
  const text = "# List of promises\n- Dec 19: 1/10 messages, 1 warning. No cuts.";
  return Effect.gen(function* () {
    const result = yield* call(promiseCaller, "chief_list", { view: "trial", from, to });
    expect(result.structuredContent).toEqual({ text, leftOut: 0 });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        promiseToolkit,
        directoryFor("trial"),
        listFor(null, {
          trial: (...dates) => {
            expect(dates).toEqual([from, to]);
            return Effect.succeed(text);
          },
        }),
      ),
    ),
  );
});

const localTime = (day: number, hour: number, minute = 0) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day, hour, minute },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );

const approvedLogin = (
  environment: EnvironmentId,
  readAt: string,
  approvedAt: string,
  work?: { readonly slug: string; readonly title: string; readonly part: string; name: string },
): ListInput["logins"][number] => ({
  environmentId: environment,
  label: environment,
  linked: true,
  readable: true,
  tooOld: false,
  kept: {
    linkedSince: approvedAt,
    receivedAt: readAt,
    failedSince: {},
    requests: {},
    reading: {
      environmentId: environment,
      label: environment,
      readAt,
      version: "1.10.0",
      initiatives: work
        ? [
            {
              slug: work.slug,
              title: work.title,
              lastEventAt: approvedAt,
              paused: "no",
              closed: false,
              pieces: [
                {
                  part: work.part,
                  title: work.name,
                  repo: "reviewdesk",
                  repoFound: true,
                  stage: 1,
                  status: "open",
                  dependsOn: [],
                  planned: true,
                  agreed: {
                    at: approvedAt,
                    by: "person",
                    text: "Go ahead with Search.",
                    outOfDate: false,
                  },
                  startedAt: null,
                  recorded: { at: approvedAt, what: "approved" },
                  ranAt: null,
                  finished: null,
                  request: null,
                  marks: {
                    built: { state: "no" },
                    merged: { state: "no" },
                    released: { state: "cannot-tell" },
                  },
                },
              ],
            },
          ]
        : [],
      closedEarlier: [],
      waits: [],
      chats: [],
      calls: [],
      ready: [],
      failed: [],
      readyLostBefore: null,
      leftOut: { chats: 0, calls: 0, ready: 0 },
    },
  },
});

it.effect("gives the ids that the detail views and chief_track take", () => {
  const login = approvedLogin(environmentId, localTime(28, 10), localTime(28, 5), {
    slug: "review",
    title: "Review desk",
    part: "desk",
    name: "Desk",
  });
  const piece = { environmentId, initiative: "review", part: "desk" };
  const realList = Layer.unwrap(
    Effect.map(PromiseEntries.PromiseEntries, (entries) =>
      listFor(null, {
        list: (view) =>
          Effect.map(entries.open, (open) =>
            listText(
              {
                now: Date.parse(localTime(28, 10)),
                told: new Map(),
                work: [],
                cards: [],
                since: 0,
                logins: [login],
                entries: open.map((entry) => ({ entry, open: true })),
                ...(typeof view === "object" ? view : {}),
              },
              { lines: 15 },
            ),
          ),
      }),
    ),
  );
  const read = (args: Record<string, unknown>) =>
    Effect.map(
      call(promiseCaller, "chief_list", args),
      (result) => result.structuredContent as { readonly refs?: unknown },
    );
  return Effect.gen(function* () {
    const entries = yield* PromiseEntries.PromiseEntries;
    const plan = { environmentId, initiative: "review" };
    expect((yield* read({ view: "all" })).refs).toEqual([{ line: 1, ...plan }]);
    yield* call(promiseCaller, "chief_track", {
      ...trackInput,
      links: [{ kind: "initiative", environmentId, id: "review" }],
    });
    const [entry] = yield* entries.open;
    expect((yield* read({})).refs).toEqual([{ line: 1, entryId: entry!.id }]);
    for (const view of [
      { view: "entry", entryId: entry!.id },
      { view: "initiative", environmentId, initiative: "review" },
    ])
      expect((yield* read(view)).refs).toEqual([{ title: "Desk", ...piece }]);
    const dropped = yield* call(promiseCaller, "chief_track", {
      action: "decide",
      what: "drop",
      piece,
    });
    expect(dropped.isError, JSON.stringify(dropped.content)).not.toBe(true);
    expect(yield* entries.standing).toMatchObject([{ what: "drop", piece }]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        promiseToolkitFor(callingThreads(messageFor({}))),
        directoryFor("on"),
        realList.pipe(Layer.provideMerge(entriesLayer)),
      ),
    ),
  );
});

const warningAt = (at: string): ListEvent => ({
  type: "warning",
  at,
  items: [
    {
      key: "desk",
      piece: { environmentId, initiative: "review", part: "desk" },
      quietSince: at,
      dueAt: at,
      line: "Desk",
      nth: 1,
    },
  ],
});

it.effect("counts the whole of each day named by a plain date in the trial report", () => {
  const events = [warningAt(localTime(27, 10)), warningAt(localTime(28, 23))];
  return Effect.gen(function* () {
    for (const [from, days] of [
      ["2026-12-27", ["Dec 27", "Dec 28"]],
      ["2026-12-28", ["Dec 28"]],
    ] as const) {
      const result = yield* call(promiseCaller, "chief_list", {
        view: "trial",
        from,
        to: "2026-12-28",
      });
      const { text } = result.structuredContent as { readonly text: string };
      expect(text.match(/^- Dec \d+: .*$/gmu)).toEqual(
        days.map((day) => `- ${day}: 1/10 messages, 1 warning. No cuts.`),
      );
    }
    for (const dates of [{ from: "last week" }, { to: "yesterday" }]) {
      expectRefusal(
        yield* call(promiseCaller, "chief_list", { view: "trial", ...dates }),
        "Give from and to as a date like 2026-12-27 or a full time.",
      );
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        promiseToolkit,
        directoryFor("trial"),
        listFor(null, {
          trial: (from, to) => Effect.succeed(trialReport(events, { from, to })),
        }),
      ),
    ),
  );
});

it.effect("mocks chief_list in the eval case with what the tool really returns", () => {
  const home = approvedLogin(EnvironmentId.make("home"), localTime(28, 10, 2), localTime(28, 8), {
    slug: "sidebar",
    title: "Sidebar",
    part: "search",
    name: "Search",
  });
  const work = approvedLogin(EnvironmentId.make("work"), localTime(28, 10, 1), localTime(28, 8));
  const cases = NodeFS.readFileSync(
    new URL("../../../../../../evals/mcp-tool-use/cases/chief-list.ndjson", import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const mocked = cases.find((row) => row.id === "chief-list-asked-is-not-started");
  const mocks = mocked.setup.mocks.chief_list.$byArgs as ReadonlyArray<{
    readonly args: Record<string, unknown>;
    readonly result: unknown;
  }>;
  const withoutTimes = (value: unknown) =>
    JSON.parse(JSON.stringify(value).replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/gu, "<time>"));
  return Effect.gen(function* () {
    for (const mock of mocks) {
      const result = yield* call(promiseCaller, "chief_list", mock.args);
      expect(withoutTimes(result.structuredContent)).toEqual(withoutTimes(mock.result));
    }
    expect(mocks).toHaveLength(3);
    expect(mocked.setup.chiefList.text).toBe((mocks[2]!.result as { text: string }).text);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        promiseToolkit,
        directoryFor("on"),
        listFor(null, {
          list: (view) =>
            Effect.succeed(
              listText(
                {
                  now: Date.parse(localTime(28, 10, 2)),
                  told: new Map(),
                  work: [],
                  cards: [],
                  since: 0,
                  entries: [],
                  logins: [home, work],
                  ...(typeof view === "object" ? view : {}),
                },
                { lines: 15 },
              ),
            ),
        }),
      ),
    ),
  );
});

it.effect.each([
  {
    origin: "schedule",
    message: messageFor({ scheduledTaskId: ScheduledTaskId.make("schedule") }),
  },
  {
    origin: "agent",
    message: messageFor({ senderThreadId: ThreadId.make("mcp:launch:" + "b".repeat(64)) }),
  },
])("refuses a decision and an undo in a turn caused by a $origin", ({ message }) =>
  Effect.gen(function* () {
    for (const input of [decideInput, undoInput]) {
      expectRefusal(
        yield* call(promiseCaller, "chief_track", input),
        "Only the person's own message or button can decide this.",
      );
    }
    expect(yield* (yield* PromiseEntries.PromiseEntries).all()).toEqual([]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        promiseToolkitFor(callingThreads(message)),
        entriesLayer,
        directoryFor("on"),
        listFor(null),
      ),
    ),
  ),
);

it.effect(
  "tracks all asks, decides on the exact piece and undoes using the active run's whole message",
  () => {
    const message = messageFor({});
    const heard = [{ threadId: promiseChief, messageId: message.id, text: message.text, at }];
    return Effect.gen(function* () {
      const entries = yield* PromiseEntries.PromiseEntries;
      const tracked = yield* call(promiseCaller, "chief_track", trackInput);
      expect(tracked.isError, JSON.stringify(tracked.content)).not.toBe(true);
      expect(tracked.structuredContent).toEqual({
        say: "Tracked: Sidebar",
        entryId: expect.any(String),
        heard,
      });
      const [entry] = yield* entries.open;
      expect(entry?.asks).toEqual([
        { n: 1, text: "Add search", remove: false },
        { n: 2, text: "Keep saved filters", remove: false },
        { n: 3, text: "Remove the empty tab", remove: true },
      ]);
      expect(entry?.messages).toEqual(heard);
      const link = { kind: "thread", environmentId, id: "mcp:launch:" + "c".repeat(64), ask: 1 };
      const linkedWork = yield* call(promiseCaller, "chief_track", {
        action: "link",
        entryId: entry!.id,
        links: [link],
      });
      expect(linkedWork.structuredContent).toEqual({
        entryId: entry!.id,
        say: "Linked: Sidebar",
        heard: [],
      });
      expect((yield* entries.get(entry!.id))?.links).toEqual([link]);
      const pieceResult = yield* call(promiseCaller, "chief_track", decideInput);
      const [decision] = yield* entries.standing;
      expect(decision).toMatchObject({
        what: "drop",
        piece: promisePiece,
        links: [],
        messages: heard,
      });
      expect(pieceResult.structuredContent).toEqual({
        entryId: expect.any(String),
        say: "Dropped: " + promisePiece.part,
        heard,
      });
      const pieceEntry = (yield* entries.all()).find((row) => row.id !== entry?.id)!;
      const undone = yield* call(promiseCaller, "chief_track", {
        action: "undo",
        entryId: pieceEntry.id,
        decisionId: decision!.id,
      });
      expect(undone.structuredContent).toEqual({
        entryId: pieceEntry.id,
        say: "Undone: " + promisePiece.part,
        heard,
      });
      expect((yield* entries.get(pieceEntry.id))?.decisions[0]?.undone?.messages).toEqual(heard);
      expect(yield* entries.standing).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          promiseToolkitFor(callingThreads(message)),
          entriesLayer,
          directoryFor("trial"),
          listFor(null),
        ),
      ),
    );
  },
);

it.effect(
  "returns the full work reading only to full-access servers, regardless of the list mode",
  () => {
    const reading: LoginReading = {
      environmentId,
      label: "Home",
      version: "0.1.0",
      readAt: at,
      failed: [],
      initiatives: [],
      closedEarlier: [],
      waits: [],
      calls: [],
      ready: [],
      chats: [{ threadId: promiseChief, title: "Sidebar", working: true, at }],
      readyLostBefore: null,
      leftOut: { chats: 0, calls: 0, ready: 0 },
    };
    return Effect.gen(function* () {
      expect((yield* call(linked, "chief_work_reading", {})).structuredContent).toEqual(reading);
      for (const scope of [
        promiseCaller,
        { ...linked, client: { ...client, access: "read-only" as const } },
      ]) {
        expectRefusal(
          yield* call(scope, "chief_work_reading", {}),
          "Only a linked server with full access can use this tool.",
        );
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          promiseToolkit,
          directoryFor("off"),
          Layer.succeed(WorkReading, { read: Effect.succeed(reading) }),
        ),
      ),
    );
  },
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

const copyArgs = {
  copiedFrom: {
    environmentId: client.linkedEnvironmentId,
    threadId: ThreadId.make("calendar"),
    messageId: MessageId.make("message"),
    title: "Calendar",
    notes: "",
    notesByAgent: false,
  },
  text: "@Chief ship?",
  context: { version: 1, records: [] },
  attachments: [],
  creationSource: "web",
};

it.effect("takes a message for Chief only from the server it was typed on", () =>
  Effect.gen(function* () {
    const calls: unknown[] = [];
    const copies = Layer.succeed(Services.ChiefCopies, {
      change: () => Effect.die("unused"),
      receive: ({ text }) =>
        Effect.sync(() => {
          calls.push(text);
          return { state: "queued" as const };
        }),
      stop: (messageId, from) =>
        Effect.sync(() => {
          calls.push([messageId, from]);
          return "stopped" as const;
        }),
      update: ({ state }, by) =>
        Effect.sync(() => {
          calls.push([state, by]);
        }),
    });
    yield* Effect.gen(function* () {
      const forged = {
        ...copyArgs,
        copiedFrom: { ...copyArgs.copiedFrom, environmentId: peerRef.environmentId },
      };
      expect((yield* call(linked, "chief_receive_copy", forged)).isError).toBe(true);
      yield* call(linked, "chief_receive_copy", copyArgs);
      yield* call(linked, "chief_stop_copy", { messageId: "message" });
      yield* call(linked, "chief_update_copy", { messageId: "message", state: "working" });
      expect(calls).toEqual([
        copyArgs.text,
        ["message", client.linkedEnvironmentId],
        ["working", client.linkedEnvironmentId],
      ]);
    }).pipe(Effect.provide(toolkit.pipe(Layer.provide(copies))));
  }),
);

const readyArgs = {
  threadId: ThreadId.make("driver"),
  name: "Export reports",
  firstStep: "Open Reports",
  how: "Choose Export.",
  picture: "reports.png",
};

it.effect("lets Chief mark linked work and only a full-access server apply it", () =>
  Effect.gen(function* () {
    const item: ReadyToTryItem = {
      ...readyArgs,
      threadTitle: "CSV export",
      source: "report",
      failed: false,
      what: readyArgs.name,
      link: null,
      installedOn: [],
      reportedAt: at,
      agedOutAt: null,
      doneAt: null,
      settled: false,
    };
    const marks: Array<Parameters<ChiefCardsService["Service"]["readyToTry"]>[0]> = [];
    const applied: Array<Parameters<ChiefCardsService["Service"]["applyReady"]>[0]> = [];
    const cards = Layer.succeed(ChiefCardsService, {
      ...ChiefCards.unavailable,
      readyToTry: (input) =>
        Effect.sync(() => {
          marks.push(input);
          return { item };
        }),
      applyReady: (input) =>
        Effect.sync(() => {
          applied.push(input);
          return { item };
        }),
    });
    yield* Effect.gen(function* () {
      const args = { ...readyArgs, environmentId: client.linkedEnvironmentId };
      const marked = yield* call(local, "chief_ready_to_try", args);
      expect(marked.structuredContent).toEqual({ item });
      expect(marks).toEqual([args]);

      const restricted = { ...linked, client: { ...client, access: "auto" as const } };
      expect((yield* call(restricted, "chief_apply_ready", readyArgs)).isError).toBe(true);
      expect(applied).toEqual([]);
      const accepted = yield* call(linked, "chief_apply_ready", readyArgs);
      expect(accepted.structuredContent).toEqual({ item });
      expect(applied).toEqual([readyArgs]);
    }).pipe(Effect.provide(toolkitWith({}, cards)));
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
      { name: "chief_receive_copy", args: copyArgs },
      { name: "chief_stop_copy", args: { messageId: "message" } },
      { name: "chief_update_copy", args: { messageId: "message", state: "working" } },
      { name: "chief_apply_ready", args: readyArgs },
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

it.effect("shows the finish time planned at launch until the thread reports one", () =>
  Effect.gen(function* () {
    const budget = {
      highMinutes: 60,
      highUsd: 8,
      activeMinutes: 5,
      spentUsd: 1,
      finishedShare: 0,
      finishBy: "2026-12-20T11:00:00.000Z",
    };
    const { answer } = yield* askWith(
      chiefOwn(),
      holding("Home", [
        thread_("quiet", "Quiet", { budget, nextExpected: fact(null) }),
        thread_("reporting", "Reporting", { budget }),
      ]),
    );
    const finish = Object.fromEntries(
      answer.coordinators[0]!.work.map((work) => [work.title, work.finish]),
    );
    expect(finish).toEqual({
      Quiet: "2026-12-20T11:00:00.000Z planned finish",
      Reporting: "2026-12-20T12:30:00.000Z Draft pull request",
    });
  }),
);

it.effect(
  "says merged only for a settled thread whose pull requests all merged after its stage",
  () =>
    Effect.gen(function* () {
      const review = { stage: "in-review", step: "Checks running", stageSource: "status-tool" };
      const reported = (observedAt: string) => ({
        ...fact(review as NonNullable<CoordinatorThreadRecord["stage"]["value"]>),
        observedAt,
      });
      const pullRequest = (number: number, mergedAt: string | null) => ({
        number,
        title: "Made-up change",
        repository: "made-up/sample",
        state: mergedAt === null ? ("open" as const) : ("merged" as const),
        mergedAt,
        checks: "passing" as const,
        url: `https://example.test/made-up/sample/pull/${number}`,
      });
      const first = pullRequest(1, "2026-12-20T09:00:00.000Z");
      const last = pullRequest(2, "2026-12-20T11:00:00.000Z");
      const work = (
        title: string,
        observedAt: string,
        pullRequests: ReadonlyArray<ReturnType<typeof pullRequest>>,
        settledAt: string | null = last.mergedAt,
      ) =>
        thread_(title, title, {
          settledAt,
          health: "attention",
          stage: reported(observedAt),
          pullRequests: fact(pullRequests),
        });
      const { answer } = yield* askWith(
        chiefOwn(),
        holding("Home", [
          work("Merged since", at, [first, last]),
          work("Moved on", "2026-12-20T11:30:00.000Z", [first, last]),
          work("One open", at, [last, pullRequest(3, null)]),
          work("Still building", at, [first, last], null),
        ]),
      );
      const state = Object.fromEntries(
        answer.coordinators[0]!.work.map((entry) => [entry.title, entry.state]),
      );
      expect(state).toEqual({
        "Merged since": "merged (attention)",
        "Moved on": "in-review: Checks running (attention)",
        "One open": "in-review: Checks running (attention)",
        "Still building": "in-review: Checks running (attention)",
      });
    }),
);
