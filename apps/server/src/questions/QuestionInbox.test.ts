import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, expectTypeOf, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard } from "@t3tools/contracts/chief";
import { type CoordinatorCall, CoordinatorCallId } from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { QuestionInboxState } from "@t3tools/contracts/questionInbox";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { type AccountAsk, AccountAsks } from "../accounts/ask/AccountAsks.ts";
import * as ChiefCards from "../chief/ChiefCards.ts";
import * as Chief from "../chief/ChiefService.ts";
import * as Services from "../chief/services.ts";
import { type CallChange, CoordinatorCalls } from "../coordinator/CoordinatorCalls.ts";
import { CoordinatorRegistry, type RegistryChange } from "../coordinator/CoordinatorRegistry.ts";
import * as WakeScheduler from "../coordinator/WakeScheduler.ts";
import * as PluginCards from "../pluginCards/core/PluginCards.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import {
  type DispatchDecisionRecord,
  listDecisionRecords,
} from "../pluginCards/dispatch/decisionRecord.ts";
import { callQuestion, detectAsks, recordAsks } from "../orchestration-v2/needsYouQuestions.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { layerQuestions, layerRuntimeCoreDependenciesBase } from "../server.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { type QuestionAnswerProgress, QuestionAnswers } from "./questionAnswers.ts";
import * as QuestionInbox from "./QuestionInbox.ts";
import { ReadyToTry, type StoredReady } from "./ReadyToTry.ts";

const FAKE_DP = `${import.meta.dirname}/fixtures/fake-dp-question.sh`;
const SAMPLE_LIST = `${import.meta.dirname}/fixtures/question-list.json`;
const LIST_CALL = "question\tlist\t--all\t--json";

const START = "2026-03-09T12:00:00.000Z";
const startMs = Date.parse(START);
const after = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(startMs + ms));
const MINUTE = 60_000;

const KITE = ThreadId.make("thread-kite");
const COORDINATOR = ThreadId.make("thread-coordinator");
const STRING = ThreadId.make("thread-string");
const BOAT = ThreadId.make("thread-boat");

const question = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  question: "Which colour should the sample kite be?",
  for: "person",
  places: [KITE],
  raisedAt: "2026-03-09T11:00:00Z",
  state: "open",
  ...overrides,
});
const Q1 = "111111111111-1";
const Q2 = "222222222222-2";

const card = (id: string, overrides: Partial<CoordinatorCall> = {}): CoordinatorCall => ({
  id: CoordinatorCallId.make(id),
  createdAt: "2026-03-09T10:00:00.000Z",
  threadId: KITE,
  class: "direction",
  status: "waits-for-you",
  question: "Paint the sample fence?",
  options: [
    { key: "yes", label: "Paint it" },
    { key: "no", label: "Leave it" },
  ],
  recommended: "yes",
  chosen: null,
  why: [],
  rejected: [],
  reverse: { reversible: true, how: "Paint it back", cost: "One tin", undoEstimate: null },
  evidence: [],
  evidenceNote: "none",
  grantEntryId: null,
  outsideGrant: true,
  comparison: null,
  actedAt: null,
  reviewedAt: null,
  previousStatus: null,
  askWhy: [],
  dispatchDecision: null,
  helperThreadId: null,
  ...overrides,
});

const ready = (
  threadId: ThreadId,
  reportedAt: string,
  overrides: Partial<StoredReady> = {},
): StoredReady => ({
  threadId,
  source: "report",
  failed: false,
  what: "Kite export",
  how: "Press Export.",
  link: null,
  installedOn: [],
  reportedAt,
  doneAt: null,
  agedOutAt: null,
  ...overrides,
});

const instanceId = ProviderInstanceId.make("codex");
const createdAt = DateTime.makeUnsafe("2026-03-01T00:00:00Z");
const appThread = (
  id: ThreadId,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  id,
  projectId: ProjectId.make("project"),
  title: `Title of ${id}`,
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  createdAt,
  updatedAt: createdAt,
  archivedAt: null,
  settledAt: null,
  settledOverride: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

/** What a thread keeps of the questions its agent's answer ends on. */
const askedInThread = (...texts: ReadonlyArray<string>) =>
  recordAsks(
    { openQuestions: [], dismissedQuestionKeys: [], possibleQuestionAt: null },
    detectAsks(
      texts.map((text, index) => `**Needs your call — ${index + 1}. ${text}**`).join("\n"),
    ),
    { runId: RunId.make("run-1"), completedAt: createdAt, answered: false },
  ).openQuestions;

const pullRequest = (
  number: number,
  state: "merged" | null,
  source: ThreadPullRequestLink["source"] = "created",
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/kite",
  number,
  url: `https://github.com/acme/kite/pull/${number}`,
  source,
  linkedAt: START,
  snapshot:
    state === null
      ? null
      : {
          state,
          title: "Add export",
          headBranch: "export",
          baseBranch: "main",
          isDraft: false,
          updatedAt: START,
          syncedAt: START,
        },
  stack: null,
});

interface Options {
  readonly questions?: ReadonlyArray<Record<string, unknown>>;
  /** What dp prints on the first read instead of `questions`. */
  readonly out?: string;
  readonly installed?: boolean;
  readonly threads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly cards?: ReadonlyArray<CoordinatorCall>;
  readonly chiefCards?: ReadonlyArray<ChiefCard>;
  readonly ready?: ReadonlyArray<StoredReady>;
  readonly overseen?: ReadonlyArray<ThreadId>;
  readonly settings?: Partial<ServerSettings>;
  /** Folders under the scratch home that exist before the server starts. */
  readonly folder?: string;
  readonly refuseDismissIn?: ThreadId;
  /** A wake whose message id ends with this is refused. */
  readonly refuseWake?: string;
  readonly coordinatorSwitch?: "on" | "off";
  /** Holds the first dp call. */
  readonly gate?: Deferred.Deferred<void>;
  readonly accountAsks?: ReadonlyArray<AccountAsk>;
}

const makeHarness = Effect.fnUntraced(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-question-inbox-" });
  const dpPath = path.join(root, "bin", "dp");
  yield* fs.makeDirectory(path.dirname(dpPath));
  const install = fs.symlink(FAKE_DP, dpPath);
  if (options.installed !== false) yield* install;
  const openFolder = path.join(root, "initiatives", ".questions", "open");
  yield* fs.makeDirectory(path.join(root, options.folder ?? "initiatives/.questions/open"), {
    recursive: true,
  });

  const script = Effect.fnUntraced(function* (out: string, err = "", code = 0) {
    yield* fs.writeFileString(path.join(root, "out"), out);
    yield* fs.writeFileString(path.join(root, "err"), err);
    yield* fs.writeFileString(path.join(root, "code"), `${code}\n`);
  });
  const list = (...questions: ReadonlyArray<Record<string, unknown>>) =>
    script(JSON.stringify(questions));
  yield* script(options.out ?? JSON.stringify(options.questions ?? []));

  const databases = yield* Layer.build(
    ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(SqlitePersistence.layerMemory),
    ),
  );
  const projections = Context.get(databases, ProjectionStore.ProjectionStoreV2);
  const putThread = (thread: OrchestrationV2AppThread) =>
    projections.apply({
      id: EventId.make(`created:${thread.id}`),
      type: "thread.created",
      threadId: thread.id,
      occurredAt: createdAt,
      payload: thread,
    });
  yield* Effect.forEach(options.threads ?? [appThread(KITE)], putThread, { discard: true });

  const world = {
    cards: options.cards ?? [],
    ready: options.ready ?? [],
    overseen: options.overseen ?? [],
    progress: new Map<string, QuestionAnswerProgress>(),
    /** Holds dp calls that start while it is set. */
    gate: options.gate ?? null,
  };
  const callChanges = yield* PubSub.unbounded<CallChange>();
  const readyChanges = yield* PubSub.unbounded<ThreadId>();
  const registryChanges = yield* PubSub.unbounded<RegistryChange>();
  const answerChanges = yield* PubSub.unbounded<void>();
  const dispatched: Array<OrchestrationV2Command> = [];
  const asks: Array<{
    readonly threadId: ThreadId;
    readonly messageId: string;
    readonly text: string;
  }> = [];
  /** Folders a chat or a project is in. */
  const checkouts: Array<string> = [];
  const unowned: Array<DispatchDecisionRecord> = [];
  const runs = { active: 0, mostAtOnce: 0 };
  const runStarted = yield* Queue.unbounded<void>();

  const countingRunner = Layer.effect(
    ProcessRunner.ProcessRunner,
    Effect.map(ProcessRunner.ProcessRunner, (real) => ({
      ...real,
      run: (input: Parameters<typeof real.run>[0]) =>
        Effect.gen(function* () {
          runs.active += 1;
          runs.mostAtOnce = Math.max(runs.mostAtOnce, runs.active);
          const { gate } = world;
          yield* Queue.offer(runStarted, undefined);
          if (gate !== null) yield* Deferred.await(gate);
          return yield* real.run(input);
        }).pipe(Effect.ensuring(Effect.sync(() => void (runs.active -= 1)))),
    })),
  ).pipe(Layer.provide(ProcessRunner.layer));

  const accounts = { asks: options.accountAsks ?? [] };
  const askChanges = yield* PubSub.unbounded<void>();

  const context = yield* Layer.build(
    Layer.provideMerge(
      QuestionInbox.layer,
      Layer.mergeAll(
        options.accountAsks
          ? Layer.succeed(AccountAsks, {
              open: Effect.sync(() => accounts.asks),
              changes: Stream.fromPubSub(askChanges),
            } satisfies Pick<
              AccountAsks["Service"],
              "open" | "changes"
            > as unknown as AccountAsks["Service"])
          : Layer.empty,
        options.chiefCards
          ? Layer.merge(
              Layer.succeed(Services.ChiefService, {
                ...Chief.unavailable,
                current: Effect.succeed({
                  threadId: BOAT,
                  environmentId: EnvironmentId.make("desk"),
                  on: true,
                }),
              }),
              Layer.succeed(Services.ChiefCards, {
                ...ChiefCards.unavailable,
                open: Effect.succeed(options.chiefCards),
              }),
            )
          : Layer.empty,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(Services.StopSwitch, {
          state: Effect.succeed(options.coordinatorSwitch ?? "on"),
        } as unknown as Services.StopSwitch["Service"]),
        Layer.succeed(PluginThreadIndex, {
          checkouts: Effect.sync(() => [...checkouts]),
        } satisfies Pick<
          PluginThreadIndex["Service"],
          "checkouts"
        > as unknown as PluginThreadIndex["Service"]),
        Layer.succeed(PluginCards.PluginCards, {
          ...PluginCards.unavailable,
          unownedDecisions: Effect.sync(() => [...unowned]),
        }),
        Layer.succeed(WakeScheduler.WakeDelivery, {
          deliver: ({ threadId, messageId, text }) =>
            options.refuseWake !== undefined && messageId.endsWith(options.refuseWake)
              ? Effect.fail(new WakeScheduler.WakeDeliveryError({ detail: "refused" }))
              : Effect.sync(() => void asks.push({ threadId, messageId, text })),
          queued: () => Effect.succeed(new Map()),
          withdraw: () => Effect.void,
        }),
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          dispatch: (command: OrchestrationV2Command) =>
            Effect.suspend(() => {
              dispatched.push(command);
              return "threadId" in command && command.threadId === options.refuseDismissIn
                ? Effect.fail(
                    new ThreadManagementService.ThreadManagementThreadArchivedError({
                      threadId: options.refuseDismissIn,
                    }),
                  )
                : Effect.succeed({});
            }),
        } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
        Layer.succeed(CoordinatorCalls, {
          changes: Stream.fromPubSub(callChanges),
        } satisfies Pick<
          CoordinatorCalls["Service"],
          "changes"
        > as unknown as CoordinatorCalls["Service"]),
        Layer.succeed(CoordinatorStore, {
          // As in SQLite, a negative limit is none.
          listRecords: ({
            kind,
            status,
            limit,
          }: {
            kind: string;
            status?: string;
            limit: number;
          }) =>
            kind === "call" && status === "waits-for-you"
              ? Effect.sync(() =>
                  world.cards
                    .slice(0, limit < 0 ? undefined : limit)
                    .map((body) => ({ id: body.id, body })),
                )
              : Effect.die(`unexpected records ${kind} ${status}`),
        } as unknown as CoordinatorStore["Service"]),
        Layer.succeed(CoordinatorRegistry, {
          coordinatorThreadId: Effect.succeed(COORDINATOR),
          overseenThreadIds: Effect.sync(() => world.overseen),
          changes: Stream.fromPubSub(registryChanges),
        } satisfies Pick<
          CoordinatorRegistry["Service"],
          "coordinatorThreadId" | "overseenThreadIds" | "changes"
        > as unknown as CoordinatorRegistry["Service"]),
        Layer.succeed(QuestionAnswers, {
          progress: Effect.sync(() => new Map(world.progress)),
          changes: Stream.fromPubSub(answerChanges),
        } satisfies Pick<
          QuestionAnswers["Service"],
          "progress" | "changes"
        > as unknown as QuestionAnswers["Service"]),
        Layer.succeed(ReadyToTry, {
          ...(yield* ReadyToTry),
          list: Effect.sync(() => world.ready),
          triedMarks: (entries) =>
            Effect.succeed(
              new Map(
                entries.flatMap((entry) =>
                  entry.tried && "notTried" in entry.tried ? [[entry, entry.tried] as const] : [],
                ),
              ),
            ),
          changes: Stream.fromPubSub(readyChanges),
        }),
        ServerSettingsModule.ServerSettingsService.layerTest(options.settings),
        countingRunner,
        Layer.succeed(HostProcess.HomeDirectory, root),
        Layer.succeed(HostProcess.Environment, {
          PATH: `${path.dirname(dpPath)}:/usr/bin:/bin`,
          FAKE_DP_DIR: root,
          DISPATCH_INITIATIVES_ROOT: path.join(root, "initiatives"),
        }),
      ),
    ),
  );
  const inbox = Context.get(context, QuestionInbox.QuestionInbox);
  const collect = Effect.fnUntraced(function* <A>(stream: Stream.Stream<A>) {
    const seen = yield* Queue.unbounded<A>();
    yield* Stream.runForEach(stream, (item) => Queue.offer(seen, item)).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    return seen;
  });
  const states = yield* collect(inbox.changes);
  // The server remembers for 30 seconds where a command is, or that it is nowhere.
  const forgetDpPath = TestClock.adjust("31 seconds");

  return {
    inbox,
    world,
    script,
    list,
    putThread,
    dispatched,
    asks,
    checkouts,
    unowned,
    root,
    runs,
    runStarted,
    openFolder,
    settings: Context.get(context, ServerSettingsModule.ServerSettingsService),
    /** The next state sent to a subscriber. */
    nextState: Queue.take(states),
    holdChanges: yield* collect(inbox.holds.changes),
    install: Effect.andThen(install, forgetDpPath),
    uninstall: Effect.andThen(fs.remove(dpPath), forgetDpPath),
    /** Reads dp once more and returns the state that follows. */
    reread: Effect.andThen(inbox.refresh, inbox.state),
    listCalls: fs
      .readFileString(path.join(root, "calls.log"))
      .pipe(Effect.map((log) => log.split("\n").filter((line) => line === LIST_CALL).length)),
    cardsChanged: PubSub.publish(callChanges, {
      kind: "call-changed",
      callId: CoordinatorCallId.make("call_any"),
    }),
    readyChanged: (threadId: ThreadId) => PubSub.publish(readyChanges, threadId),
    overseenChanged: (threadId: ThreadId) =>
      PubSub.publish(registryChanges, { kind: "record-changed", threadId }),
    answersChanged: PubSub.publish(answerChanges, undefined),
    closeAccountAsks: Effect.suspend(() => {
      accounts.asks = [];
      return PubSub.publish(askChanges, undefined);
    }),
  };
});

const services = Layer.merge(NodeServices.layer, NodeCrypto.layer);

const harness = (options: Options = {}) =>
  Effect.andThen(TestClock.setTime(startMs), makeHarness(options)).pipe(Effect.provide(services));

type Harness = Effect.Success<ReturnType<typeof harness>>;

const encodeState = Schema.encodeEffect(Schema.toCodecJson(QuestionInboxState));

const idsOf = (state: QuestionInboxState) => state.questions.map(({ id }) => id);

it.effect(
  "lists Chief's open cards without expiring them or duplicating their original calls",
  () =>
    Effect.gen(function* () {
      const open: ChiefCard = {
        id: "paint",
        kind: "question",
        workspaceId: null,
        from: "Fence",
        short: "Colour",
        text: "Which colour?",
        why: "The painter needs to order.",
        options: [
          { key: "blue", label: "Blue", means: ["Blue paint"] },
          { key: "red", label: "Red", means: ["Red paint"] },
        ],
        otherwise: { optionKey: "blue", at: after(MINUTE) },
        askAgainAt: null,
        irreversible: false,
        refs: [],
        askedAt: START,
        status: "open",
        laterUntil: null,
        answer: null,
        always: null,
        draft: null,
      };
      const h = yield* harness({
        settings: { chiefThreadId: BOAT },
        cards: [card("call_hidden", { waitsForChief: true }), card("call_visible")],
        chiefCards: [open, { ...open, id: "later", status: "later" }],
      });
      const state = yield* h.inbox.state;
      expect(idsOf(state)).toEqual(["chief:paint", "call:call_visible"]);
      expect(state.questions[0]).toMatchObject({
        source: "call",
        endsAt: null,
        options: [{ key: "blue" }, { key: "red" }],
      });
      expect(state.questionTotal).toBe(2);
      yield* encodeState(state);
    }),
);

it.effect("lists an account question and drops it once it is no longer open", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      accountAsks: [
        {
          id: "kite",
          threadId: KITE,
          chatTitle: "Mend the kite",
          accountName: "Sample Team",
          words: "Glue the spar",
          limitUsd: 4,
          createdAt: START,
        },
      ],
    });
    const state = yield* h.nextState;
    expect(state.questionTotal).toBe(1);
    expect(state.questions[0]).toMatchObject({
      id: "account:kite",
      question: "Let “Mend the kite” use Sample Team?",
      options: [{ key: "allow" }, { key: "no" }],
      cannotClose: true,
      accountAsk: { accountName: "Sample Team", words: "Glue the spar", limitUsd: 4 },
      threads: [{ threadId: KITE }],
    });
    yield* encodeState(state);

    yield* h.closeAccountAsks;

    expect(idsOf(yield* h.nextState)).toEqual([]);
  }),
);

const heldBy = (h: Harness) =>
  Effect.map(h.inbox.holds.read, ({ withOpenQuestion, awaitingReady }) => ({
    withOpenQuestion: [...withOpenQuestion].toSorted(),
    awaitingReady: [...awaitingReady].toSorted(),
  }));

it.effect(
  "lists the person's questions, those whose time ran out last, and counts the others",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const h = yield* harness({
        out: yield* fs.readFileString(SAMPLE_LIST),
        settings: { chiefThreadId: BOAT },
      });
      const bare = {
        source: "question",
        initiative: null,
        options: [],
        protected: false,
        estimateUsd: null,
        endsAt: null,
        parkedAt: null,
        threads: [],
        threadCount: 1,
        earlier: null,
        changed: null,
        wouldPick: null,
        pending: null,
        progress: null,
      };
      expect(yield* h.inbox.state).toEqual({
        status: "ok",
        asOf: START,
        chiefThreadId: BOAT,
        questions: [
          {
            ...bare,
            id: "a1a1a1a1a1a1-1",
            question: "Which colour should the sample kite be?",
            options: [
              { key: "red", label: "Red" },
              { key: "blue", label: "Blue" },
            ],
            threads: [{ threadId: KITE, title: "Title of thread-kite" }],
            threadCount: 2,
            wouldPick: "blue",
            raisedAt: "2026-03-09T12:00:00.123456789Z",
            endsAt: "2026-03-10T12:00:00Z",
          },
          {
            ...bare,
            id: "b2b2b2b2b2b2-2",
            decision: { dir: "/srv/sample/paper-garden", id: "seed-budget" },
            question: "Buy the larger box of paper seeds?",
            initiative: "Paper garden",
            initiativeSlug: "paper-garden",
            options: [
              { key: "yes", label: "Buy it" },
              { key: "no", label: "Do not buy" },
            ],
            final: true,
            protected: true,
            estimateUsd: 12.5,
            raisedAt: "2026-03-08T12:00:00Z",
          },
          {
            ...bare,
            id: "c3c3c3c3c3c3-3",
            question: "Keep the lighthouse on the map?",
            earlier: {
              quote: "I like the lighthouse.",
              threadId: "thread-map",
              messageId: "message-7",
              at: "2026-03-01T09:00:00Z",
            },
            changed: "The map now has a second page.",
            raisedAt: "2026-03-07T12:00:00Z",
          },
          {
            ...bare,
            id: "d4d4d4d4d4d4-4",
            question: "Name the sample boat Pebble?",
            pending: { label: "yes", until: "2026-03-06T12:01:00Z" },
            raisedAt: "2026-03-06T12:00:00Z",
          },
          {
            ...bare,
            id: "080808080808-8",
            question: "Does the toy train need a bell?",
            threadCount: 0,
            raisedAt: "2026-03-03T12:00:00Z",
          },
          {
            ...bare,
            id: "e5e5e5e5e5e5-5",
            question: "Plant the imaginary hedge this week?",
            raisedAt: "2026-03-02T12:00:00Z",
            endsAt: "2026-03-03T12:00:00Z",
            parkedAt: "2026-03-03T12:00:00Z",
          },
        ],
        questionTotal: 6,
        unreadable: 1,
        parked: [],
        later: [],
        notCounted: { coordinator: 1, agents: 1 },
        ready: [],
        olderTotal: 0,
        lastRefusal: null,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
);

const stepText = (waits: string) =>
  `Person-only step: judge the paper kite on a phone (waits: ${waits}; done when: he has said what is wrong). Can this be done?`;
const stepAnswers = [
  { key: "done", label: "It is done" },
  { key: "later", label: "I will do it when the run gets there" },
  { key: "no", label: "It will not be done" },
];
const plainAnswers = [
  { key: "done", label: "I've done it", effect: "The agents carry on." },
  { key: "no", label: "It won't be done", effect: "The agents plan without it." },
];
const yesNo = [{ key: "yes", label: "Yes, merge it" }];

it.effect.each([
  {
    name: "a step that holds up a phase",
    record: { question: stepText("phase 2"), options: stepAnswers },
    now: { question: "Judge the paper kite on a phone", options: plainAnswers },
  },
  {
    name: "a step that holds up the whole build",
    record: { question: stepText("every phase"), options: stepAnswers },
    now: { question: "Judge the paper kite on a phone" },
  },
  {
    name: "a step after another part's merge",
    record: { question: stepText("the merge of part two"), options: stepAnswers },
    later: { question: "Judge the paper kite on a phone", agentNotes: true },
  },
  {
    name: "a step for the end of the work",
    record: { question: stepText("the merge, not this part"), options: stepAnswers },
    later: {
      question: "Judge the paper kite on a phone",
      options: plainAnswers,
      agentNotes: true,
    },
  },
  {
    name: "a step nothing waits for, whose time ran out",
    record: {
      question: stepText("nothing in this part"),
      options: stepAnswers,
      parkedAt: after(MINUTE),
    },
    later: { question: "Judge the paper kite on a phone", agentNotes: true },
  },
  {
    name: "a question with Markdown in it",
    record: { question: "Keep **both** `kite` files?", options: [{ key: "a", label: "`Both`" }] },
    now: { question: "Keep both kite files?", options: [{ key: "a", label: "Both" }] },
  },
  {
    name: "a check of work that is not built yet",
    record: {
      question:
        "Live probe L2 needs a person: open the kite page (proves: it loads). What did it show?",
    },
    later: {
      question: "Try it by hand: open the kite page",
      why: "This shows whether it works: it loads.",
      agentNotes: true,
    },
  },
  {
    name: "a permission to merge",
    record: {
      question: "plan.md names a merge and no grant allows one. May the run merge it?",
      part: "tail-and-string",
      options: yesNo,
      initiative: "paper-kite-2026-03",
      protected: "release-merge",
    },
    now: {
      question:
        "May the agents merge the tail-and-string part of Paper kite themselves once it is finished?",
      why: "The plan ends with a merge, and that needs your yes.",
      initiative: "Paper kite",
      options: [
        {
          ...yesNo[0],
          effect: "They merge it as soon as it is finished.",
          command: `dp question answer ${Q1} yes`,
        },
      ],
    },
  },
  {
    name: "a step that a newer dp says is not due",
    record: { question: "Judge the kite", later: true, waitsFor: "The first build" },
    later: { question: "Judge the kite", waitsFor: "The first build" },
  },
  {
    name: "a page to look at first",
    record: { question: "Is the kite right?", open: { url: "https://kite.test", label: "Kite" } },
    now: { open: { url: "https://kite.test", label: "Kite" } },
  },
  {
    name: "a link that is no web page",
    record: { question: "Is the kite right?", open: { url: "file:///etc/hosts" } },
    now: { question: "Is the kite right?" },
  },
  // The sentence dp's fix loop writes, which quotes the fault as Go quotes a string.
  {
    name: "a stuck fix in work with no initiative",
    record: {
      question:
        'The automatic repair stopped in step 2 (Gift card balances) of the gift-cards branch while working on task 3. The review flagged "Balance ignores \\"store credit\\"". It tried to fix the problem 2 times. The problem is still open after those attempts. What should happen next?',
      initiative: "standalone:gift-cards",
      part: "gift-cards",
      options: [{ key: "try-again", label: "Try once more" }],
    },
    now: {
      question: "Gift cards is stuck on “Gift card balances”. What should happen next?",
      why: 'Balance ignores "store credit". The fixer tried 2 times. The problem is still open after those attempts.',
      options: [
        { key: "try-again", label: "Try once more", effect: "The fixer gets one more go at it." },
      ],
    },
  },
  {
    name: "a stuck fix in a run without its own checkout",
    record: {
      question:
        "The automatic repair stopped in step 1 (Print the order total) of the wave-1 branch. It tried to fix the problem once. The automatic repair ran out of time. What should happen next?",
      initiative: "standalone:wave-1",
      part: "wave-1",
      decision: { dir: "/srv/sample/order-printer", id: "d-1" },
      changed: "the automatic repair stopped again",
      options: [
        { key: "try-again", label: "Try once more" },
        { key: "widen", label: "Also let it change a.ts, b.ts, c.ts, then try again" },
      ],
    },
    now: {
      question: "Order printer is stuck on “Print the order total”. What should happen next?",
      changed: null,
      options: [
        {
          key: "widen",
          label: "Also let it change a.ts, b.ts, c.ts, then try again",
          shortLabel: "Also let it change 3 more files, then try again",
          effect: "The fixer may also edit a.ts, b.ts, c.ts.",
        },
        { key: "try-again", label: "Try once more" },
      ],
    },
  },
  {
    name: "a stuck fix in one part of an initiative",
    record: {
      question:
        "The automatic repair stopped in step 2 of the refund-emails branch. It tried to fix the problem once. The automatic repair ran out of time. What should happen next?",
      initiative: "shop-2026-12",
      part: "refund-emails",
    },
    now: {
      question: "Shop, refund-emails part is stuck at step 2. What should happen next?",
      why: "The fixer tried once. The automatic repair ran out of time.",
    },
  },
])("words $name plainly and counts it only when it can be done now", ({ record, now, later }) =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1, record)] });
    const state = yield* h.inbox.state;
    yield* encodeState(state);
    expect(state.questionTotal).toBe(now === undefined ? 0 : 1);
    expect(state.questions).toHaveLength(now === undefined ? 0 : 1);
    expect(state.later).toHaveLength(later === undefined ? 0 : 1);
    const [item] = [...state.questions, ...(state.later ?? [])];
    expect(item).toMatchObject(now ?? later);
    expect(item?.open).toEqual(now?.open);
    expect(item?.agentNotes).toBe(later?.agentNotes);
  }),
);

it.effect("sends 200 of 700 open questions, the newest, and the true number", () =>
  Effect.gen(function* () {
    // Oldest first, so the order cannot come from dp's.
    const questions = Array.from({ length: 700 }, (_, index) =>
      question(`${String(index).padStart(12, "0")}-1`, { raisedAt: after(index * MINUTE) }),
    );
    const h = yield* harness({ questions });
    const state = yield* h.inbox.state;
    expect(state.questionTotal).toBe(700);
    expect(state.questions).toHaveLength(200);
    expect(state.questions[0]?.id).toBe("000000000699-1");
    expect(state.questions.at(-1)?.id).toBe("000000000500-1");
  }),
);

it.effect("says how many open questions of the person's it cannot read", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [
        question(Q1),
        { id: Q2, for: "person" },
        { for: "a new kind" },
        { id: "333333333333-3", for: "coordinator" },
        { id: "444444444444-4", for: "agent" },
      ],
    });
    const state = yield* h.inbox.state;
    expect(idsOf(state)).toEqual([Q1]);
    expect(state.unreadable).toBe(2);
    expect(state.questionTotal).toBe(1);

    yield* h.list(question(Q1));
    expect(yield* h.reread).not.toHaveProperty("unreadable");
  }),
);

it.effect("stops counting the unreadable once the last good read is too old", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1), { id: Q2, for: "person" }] });
    expect((yield* h.inbox.state).unreadable).toBe(1);
    yield* h.uninstall;
    yield* TestClock.setTime(startMs + 30 * MINUTE);
    expect(yield* h.reread).not.toHaveProperty("unreadable");
  }),
);

it.effect("puts first the question that reached the person last, as dp's --latest does", () =>
  Effect.gen(function* () {
    const Q3 = "333333333333-3";
    const h = yield* harness({
      questions: [
        question(Q1, { raisedAt: after(0), passedAt: after(5 * MINUTE) }),
        question(Q2, { raisedAt: after(3 * MINUTE) }),
        question(Q3, { raisedAt: after(2 * MINUTE), passedAt: after(MINUTE) }),
      ],
    });
    const { questions } = yield* h.inbox.state;
    expect(questions.map(({ id }) => id)).toEqual([Q1, Q2, Q3]);
    expect(questions.map((item) => item.passedAt)).toEqual([
      after(5 * MINUTE),
      undefined,
      after(MINUTE),
    ]);
  }),
);

it.effect("can always send the list, however long a record's texts are", () =>
  Effect.gen(function* () {
    const option = (key: string) => ({ key, label: "L".repeat(200) });
    const long = {
      question: "Q".repeat(2500),
      options: ["", ...Array.from({ length: 9 }, (_, index) => `key-${index}`)].map(option),
      places: Array.from({ length: 25 }, (_, index) => `thread-${index}`),
      pending: { choice: "key-0", by: "person", until: after(MINUTE) },
      earlier: { quote: "E".repeat(1500), link: "thread-1/message-1", at: START },
    };
    const h = yield* harness({
      questions: [
        question(Q1, long),
        question(Q2, { earlier: { quote: "Yes", link: " / ", at: START } }),
      ],
      threads: long.places.map((id) => appThread(ThreadId.make(id))),
    });
    const state = yield* h.inbox.state;
    yield* encodeState(state);
    const item = state.questions.find(({ id }) => id === Q1);
    expect(item?.question).toHaveLength(2000);
    expect(item?.options.map(({ key }) => key)).toEqual(
      Array.from({ length: 8 }, (_, index) => `key-${index}`),
    );
    expect(item?.pending?.label).toHaveLength(120);
    expect(item?.earlier?.quote).toHaveLength(1000);
    expect(item?.threads).toHaveLength(20);
    expect(item?.threadCount).toBe(25);
    expect(state.questions.find(({ id }) => id === Q2)?.earlier).toBeNull();
  }),
);

it.effect("shows a card and a question about the same decision once", () =>
  Effect.gen(function* () {
    const Q3 = "333333333333-3";
    const decision = { dir: "/srv/sample/garden", id: "seed-budget" };
    const h = yield* harness({
      questions: [
        question(Q1, { decision: { dir: "/srv/sample/plot/../garden/", id: "seed-budget" } }),
        question(Q3, { raisedAt: "2026-03-09T08:00:00Z" }),
        question(Q2, { for: "coordinator", decision: { dir: decision.dir, id: "for-others" } }),
      ],
      cards: [
        card("call_same", { dispatchDecision: { dir: "/srv/sample/garden/", id: "seed-budget" } }),
        card("call_other_folder", {
          dispatchDecision: { dir: "/srv/other/", id: "seed-budget" },
          why: [
            { text: "Rain is due on Friday.", source: { kind: "repo", ref: "a", label: "a" } },
            { text: "The tin is open.", source: { kind: "repo", ref: "b", label: "b" } },
          ],
          rejected: [{ option: "no", text: "Nothing speaks against painting it." }],
        }),
        card("call_other_id", {
          dispatchDecision: { dir: decision.dir, id: "for-others" },
          createdAt: "2026-03-09T09:00:00.000Z",
        }),
        card("call_plain", { threadId: null, createdAt: "2026-03-09T11:30:00.000Z" }),
      ],
    });
    const state = yield* h.nextState;
    expect(idsOf(state)).toEqual([
      "call:call_plain",
      Q1,
      "call:call_other_folder",
      "call:call_other_id",
      Q3,
    ]);
    expect(state.questions.map((item) => item.decision)).toEqual([
      undefined,
      decision,
      { dir: "/srv/other", id: "seed-budget" },
      { dir: decision.dir, id: "for-others" },
      undefined,
    ]);
    expect(state.questions.map((item) => "decision" in item)).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    expect(state.questionTotal).toBe(5);
    expect(state.questions[2]).toEqual({
      id: "call:call_other_folder",
      source: "call",
      decision: { dir: "/srv/other", id: "seed-budget" },
      question: "Paint the sample fence?",
      initiative: null,
      options: [
        { key: "yes", label: "Paint it", effect: "Rain is due on Friday." },
        { key: "no", label: "Leave it" },
      ],
      final: true,
      protected: false,
      estimateUsd: null,
      raisedAt: "2026-03-09T10:00:00.000Z",
      endsAt: null,
      parkedAt: null,
      askedBy: COORDINATOR,
      threads: [{ threadId: KITE, title: "Title of thread-kite" }],
      threadCount: 1,
      earlier: null,
      changed: null,
      wouldPick: "yes",
      pending: null,
      progress: null,
    });

    h.world.cards = [];
    yield* h.cardsChanged;
    expect(idsOf(yield* h.nextState)).toEqual([Q1, Q3]);
    expect(yield* h.listCalls).toBe(1);
  }),
);

it.effect("counts every coordinator card that waits", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [question(Q1)],
      cards: Array.from({ length: 250 }, (_, index) => card(`call_${index}`)),
    });
    const state = yield* h.inbox.state;
    expect(state.questions).toHaveLength(200);
    expect(state.questionTotal).toBe(251);
  }),
);

it.effect.each([
  { name: "a card", change: (h: Harness) => h.cardsChanged },
  { name: "a ready entry", change: (h: Harness) => h.readyChanged(KITE) },
  { name: "an answer", change: (h: Harness) => h.answersChanged },
  {
    name: "Chief",
    change: (h: Harness) => h.settings.updateSettings({ chiefThreadId: KITE }),
  },
])("sends nothing when $name changes before dp was first read", ({ change }) =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const h = yield* harness({ questions: [question(Q1)], gate });
    yield* Queue.take(h.runStarted);
    yield* change(h);
    yield* TestClock.adjust(1);
    yield* Deferred.succeed(gate, undefined);
    const first = yield* h.nextState;
    expect(first.status).toBe("ok");
    expect(idsOf(first)).toEqual([Q1]);
  }),
);

it.effect("calls dp one second after a delayed answer's time ends", () =>
  Effect.gen(function* () {
    const pending = (until: string) => ({ pending: { choice: "yes", by: "person", until } });
    const h = yield* harness({
      questions: [question(Q1, pending(after(50_000))), question(Q2, pending(after(30_000)))],
    });
    expect(idsOf(yield* h.nextState)).toEqual([Q1, Q2]);
    yield* TestClock.adjust(30_999);
    // This read waits for any earlier one, so the count shows that none was made too soon.
    yield* h.inbox.refresh;
    expect(yield* h.listCalls).toBe(2);
    yield* h.list(question(Q1, pending(after(50_000))));
    yield* TestClock.adjust(1);
    expect(idsOf(yield* h.nextState)).toEqual([Q1]);
    expect(yield* h.listCalls).toBe(3);

    yield* h.list();
    yield* TestClock.adjust(20_000);
    expect(idsOf(yield* h.nextState)).toEqual([]);
    expect(yield* h.listCalls).toBe(4);
  }),
);

it.effect(
  "still calls dp for the next delayed answer when the call for the one before failed",
  () =>
    Effect.gen(function* () {
      const pending = (until: string) => ({ pending: { choice: "yes", by: "person", until } });
      const h = yield* harness({
        questions: [question(Q1, pending(after(50_000))), question(Q2, pending(after(30_000)))],
      });
      yield* h.nextState;
      yield* h.script("", "disk trouble\n", 1);
      yield* TestClock.adjust(31_000);
      expect((yield* h.nextState).status).toBe("failed");

      yield* h.list();
      yield* TestClock.adjust(20_000);
      expect(yield* h.nextState).toMatchObject({
        status: "ok",
        questions: [],
        asOf: after(51_000),
      });
      expect(yield* h.listCalls).toBe(3);
    }),
);

it.effect("lists once a minute, also while dp still shows an answer whose time has passed", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [
        question(Q1, { pending: { choice: "yes", by: "person", until: after(-10_000) } }),
      ],
    });
    yield* h.nextState;
    yield* TestClock.adjust(MINUTE - 1);
    yield* h.inbox.refresh;
    expect(yield* h.listCalls).toBe(2);
    yield* h.list(question(Q2));
    yield* TestClock.adjust(1);
    expect(idsOf(yield* h.nextState)).toEqual([Q2]);
    expect(yield* h.listCalls).toBe(3);
  }),
);

// Real file events arrive on wall-clock time. The bound is shorter than the minute between reads,
// so only the folder's own change can make this pass.
it.live.each([
  { name: "is there", folder: "initiatives/.questions/open" },
  { name: "appears with the first question", folder: "initiatives" },
  { name: "appears together with dispatch's own", folder: "." },
])("sends the new list when the record's folder $name", ({ folder }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const h = yield* makeHarness({ folder }).pipe(Effect.provide(services));
    expect(idsOf(yield* h.nextState)).toEqual([]);
    yield* h.list(question(Q1));
    yield* fs.makeDirectory(h.openFolder, { recursive: true });
    yield* fs.writeFileString(`${h.openFolder}/${Q1}.json`, "{}");
    expect(idsOf(yield* h.nextState.pipe(Effect.timeout("30 seconds")))).toEqual([Q1]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("never runs two reads at once, and reads once more for changes during one", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1)] });
    yield* h.nextState;
    yield* Queue.take(h.runStarted);

    const gate = yield* Deferred.make<void>();
    h.world.gate = gate;
    const first = yield* Effect.forkChild(h.inbox.refresh, { startImmediately: true });
    yield* Queue.take(h.runStarted);
    const during = yield* Effect.forEach([1, 2, 3], () =>
      Effect.forkChild(h.inbox.refresh, { startImmediately: true }),
    );
    yield* h.list(question(Q2));
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(first);
    yield* Effect.forEach(during, Fiber.join);
    expect(idsOf(yield* h.inbox.state)).toEqual([Q2]);
    expect(yield* h.listCalls).toBe(3);
    expect(h.runs.mostAtOnce).toBe(1);
  }),
);

it.effect("sends a state only when it differs from the last", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1)] });
    yield* h.nextState;
    yield* TestClock.adjust(1_000);
    expect((yield* h.reread).asOf).toBe(after(1_000));
    yield* h.cardsChanged;
    yield* h.list(question(Q2));
    yield* h.reread;
    expect(idsOf(yield* h.nextState)).toEqual([Q2]);
  }),
);

it.effect("follows the thread the person marks as Chief", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    expect((yield* h.nextState).chiefThreadId).toBeNull();
    yield* h.settings.updateSettings({ chiefThreadId: KITE });
    expect((yield* h.nextState).chiefThreadId).toBe(KITE);
  }),
);

it.effect("lays an answer's progress over its question until dp has been read again", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1), question(Q2)] });
    yield* h.nextState;
    h.world.progress.set(Q1, { status: "recording", label: "Red", detail: null, reason: null });
    yield* h.answersChanged;
    const progressIn = (state: QuestionInboxState) =>
      state.questions.map(({ id, progress }) => [id, progress]);
    expect(progressIn(yield* h.nextState)).toEqual([
      [Q1, { status: "recording", label: "Red", detail: null }],
      [Q2, null],
    ]);

    h.world.progress.set(Q1, { status: "failed", label: "Red", detail: "No.", reason: "refused" });
    yield* h.answersChanged;
    expect(progressIn(yield* h.nextState)).toEqual([
      [Q1, { status: "failed", label: "Red", detail: "No." }],
      [Q2, null],
    ]);
    yield* h.inbox.refresh;

    yield* h.list(question(Q2));
    h.world.progress.clear();
    yield* h.answersChanged;
    expect(progressIn(yield* h.nextState)).toEqual([[Q2, null]]);
  }),
);

const RECORDING = { status: "recording", label: "Red", detail: null } as const;

it.effect("keeps an answered question from looking open while dp is read again", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1)] });
    yield* h.inbox.state;
    yield* Queue.take(h.runStarted);
    h.world.progress.set(Q1, { ...RECORDING, reason: null });
    expect((yield* h.inbox.state).questions[0]?.progress).toEqual(RECORDING);

    const gate = yield* Deferred.make<void>();
    h.world.gate = gate;
    h.world.progress.clear();
    yield* h.answersChanged;
    yield* Queue.take(h.runStarted);
    expect((yield* h.inbox.state).questions[0]?.progress).toEqual(RECORDING);

    yield* h.list();
    yield* Deferred.succeed(gate, undefined);
    expect((yield* h.reread).questions).toEqual([]);
  }),
);

it.effect("does not take a list read before the answer for one read after it", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1)] });
    yield* h.inbox.state;
    yield* Queue.take(h.runStarted);
    h.world.progress.set(Q1, { ...RECORDING, reason: null });

    const gate = yield* Deferred.make<void>();
    h.world.gate = gate;
    const during = yield* Effect.forkChild(h.inbox.refresh, { startImmediately: true });
    yield* Queue.take(h.runStarted);
    h.world.progress.clear();
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(during);
    expect((yield* h.inbox.state).questions[0]?.progress).toEqual(RECORDING);

    // An undone answer: dp, read after it was cleared, still has the question open.
    expect((yield* h.reread).questions[0]?.progress).toBeNull();
  }),
);

const FAILURES = [
  { status: "dp-missing", fail: (h: Harness) => h.uninstall },
  {
    status: "dp-too-old",
    fail: (h: Harness) => h.script("", "unknown command\nERROR_CODE=unknown_command\n", 2),
  },
  { status: "failed", fail: (h: Harness) => h.script("", "disk trouble\n", 1) },
] as const;

it.effect.each(FAILURES)(
  "says $status, keeps the last good questions for 30 minutes and still shows the rest",
  ({ status, fail }) =>
    Effect.gen(function* () {
      const h = yield* harness({
        questions: [question(Q1), question(Q2, { for: "agent" })],
        cards: [card("call_1")],
        ready: [ready(KITE, START)],
      });
      const good = yield* h.nextState;
      expect(idsOf(good)).toEqual([Q1, "call:call_1"]);
      expect(good.ready).toHaveLength(1);

      yield* fail(h);
      yield* TestClock.adjust(1_000);
      expect(yield* h.reread).toEqual({ ...good, status });
      expect(yield* h.nextState).toEqual({ ...good, status });

      yield* TestClock.setTime(startMs + 30 * MINUTE - 1);
      expect(yield* h.reread).toEqual({ ...good, status });

      yield* TestClock.setTime(startMs + 30 * MINUTE);
      expect(yield* h.reread).toEqual({
        ...good,
        status,
        questions: good.questions.slice(1),
        questionTotal: 1,
        notCounted: { coordinator: 0, agents: 0 },
      });
    }),
);

it.effect("reads again for a subscription that starts after a failed read", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1)] });
    yield* h.nextState;
    yield* h.script("", "disk trouble\n", 1);
    yield* h.reread;
    yield* h.list(question(Q1));

    const retried = yield* h.inbox.changes.pipe(Stream.take(2), Stream.runCollect);

    expect(retried.map(({ status }) => status)).toEqual(["failed", "ok"]);
  }),
);

it.effect("shows cards and ready entries when dp was never read, and recovers", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      installed: false,
      questions: [question(Q1)],
      cards: [card("call_1")],
      ready: [ready(KITE, START)],
    });
    const state = yield* h.nextState;
    expect(state).toMatchObject({ status: "dp-missing", asOf: null, questionTotal: 1 });
    expect(idsOf(state)).toEqual(["call:call_1"]);
    expect(state.ready.map(({ threadId }) => threadId)).toEqual([KITE]);

    yield* h.install;
    const recovered = yield* h.reread;
    expect(recovered).toMatchObject({ status: "ok", asOf: after(31_000) });
    expect(idsOf(recovered)).toEqual([Q1, "call:call_1"]);
  }),
);

const TEXT = "Which colour should the sample kite be?";
const LONG_TEXT = `Which ${"very ".repeat(100)}long string fits the sample kite?`;
const keyOf = (text: string) => askedInThread(text)[0]?.key;
const dismissals = (h: Harness) =>
  h.dispatched.map((command) =>
    command.type === "thread.question.dismiss"
      ? [command.threadId, command.questionKey]
      : command.type,
  );

it.effect("dismisses exactly the same question in the threads a closed one names", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [question(Q1, { places: [BOAT, KITE, "thread-gone", STRING] })],
      threads: [
        appThread(KITE, {
          openQuestions: [
            ...askedInThread(
              "Which colour  should the\tsample kite be?",
              TEXT.toLowerCase(),
              `${TEXT} Soon?`,
            ),
            callQuestion({ id: CoordinatorCallId.make("call_1"), question: TEXT, createdAt }),
          ],
        }),
        appThread(STRING, { openQuestions: askedInThread(TEXT) }),
        appThread(BOAT, { openQuestions: askedInThread(TEXT) }),
        appThread(ThreadId.make("thread-unnamed"), { openQuestions: askedInThread(TEXT) }),
      ],
      refuseDismissIn: BOAT,
    });
    yield* h.reread;
    expect(dismissals(h)).toEqual([]);

    yield* h.list();
    yield* h.reread;
    expect(dismissals(h)).toEqual([
      [BOAT, keyOf(TEXT)],
      [KITE, keyOf(TEXT)],
      [STRING, keyOf(TEXT)],
    ]);
  }),
);

it.effect("tells long questions apart by the part a thread does not keep", () =>
  Effect.gen(function* () {
    const other = `${LONG_TEXT} And the tail?`;
    const h = yield* harness({
      questions: [question(Q1, { question: LONG_TEXT })],
      threads: [appThread(KITE, { openQuestions: askedInThread(other, LONG_TEXT) })],
    });
    yield* h.inbox.state;
    yield* h.list();
    yield* h.reread;
    expect(dismissals(h)).toEqual([[KITE, keyOf(LONG_TEXT)]]);
  }),
);

it.effect.each([
  { name: "a question it can no longer read", unreadable: { id: Q1, for: "a new kind" } },
  { name: "a record without an id", unreadable: { for: "a new kind" } },
])("keeps the question in its thread while dp lists $name", ({ unreadable }) =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [question(Q1)],
      threads: [appThread(KITE, { openQuestions: askedInThread(TEXT) })],
    });
    yield* h.inbox.state;
    yield* h.list(unreadable);
    expect(idsOf(yield* h.reread)).toEqual([]);
    yield* h.reread;
    expect(dismissals(h)).toEqual([]);

    yield* h.list();
    yield* h.reread;
    expect(dismissals(h)).toEqual([[KITE, keyOf(TEXT)]]);
  }),
);

it.effect.each([
  { name: "it is parked", next: question(Q1, { parkedAt: START }) },
  { name: "the same question is raised again", next: question(Q2) },
])("keeps the question in its thread when $name", ({ next }) =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [question(Q1)],
      threads: [appThread(KITE, { openQuestions: askedInThread(TEXT) })],
    });
    yield* h.inbox.state;
    yield* h.list(next);
    yield* h.reread;
    expect(dismissals(h)).toEqual([]);
  }),
);

it.effect.each(FAILURES)("dismisses nothing after a read that ends $status", ({ status, fail }) =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [question(Q1)],
      threads: [appThread(KITE, { openQuestions: askedInThread(TEXT) })],
    });
    yield* h.inbox.state;
    yield* fail(h);
    expect((yield* h.reread).status).toBe(status);
    yield* TestClock.setTime(startMs + 31 * MINUTE);
    expect((yield* h.reread).questions).toEqual([]);
    expect(dismissals(h)).toEqual([]);

    if (status === "dp-missing") yield* h.install;
    yield* h.list();
    expect((yield* h.reread).status).toBe("ok");
    expect(dismissals(h)).toEqual([[KITE, keyOf(TEXT)]]);
  }),
);

it.effect("holds only threads with a question for the person after reading dispatch", () =>
  Effect.gen(function* () {
    const [asked, parked, forOthers, reported, aged, finished, quiet] = [
      "asked",
      "parked",
      "for-others",
      "reported",
      "aged",
      "finished",
      "quiet",
    ].map((id) => ThreadId.make(id)) as [
      ThreadId,
      ThreadId,
      ThreadId,
      ThreadId,
      ThreadId,
      ThreadId,
      ThreadId,
    ];
    const questions = [
      question(Q1, { places: [asked] }),
      question(Q2, { places: [parked], parkedAt: START }),
      question("333333333333-3", { places: [forOthers], for: "coordinator" }),
    ];
    const h = yield* harness({
      questions,
      ready: [ready(reported, START), ready(aged, START, { agedOutAt: START, doneAt: START })],
      overseen: [asked, reported, aged, finished, quiet],
    });
    expect(yield* heldBy(h)).toEqual({
      withOpenQuestion: [asked, parked],
      awaitingReady: [],
    });

    yield* h.list(...questions.slice(1));
    yield* h.inbox.refresh;
    expect(yield* Queue.take(h.holdChanges)).toBe(asked);

    expect(yield* heldBy(h)).toEqual({ withOpenQuestion: [parked], awaitingReady: [] });
  }),
);

it.effect("holds every overseen thread and no other until dp has been read", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      installed: false,
      questions: [question(Q1, { places: [KITE] })],
      ready: [ready(BOAT, START)],
      overseen: [BOAT, STRING],
    });
    expect(yield* heldBy(h)).toEqual({
      withOpenQuestion: [],
      awaitingReady: [BOAT, STRING],
    });

    yield* h.install;
    yield* h.inbox.refresh;
    expect(yield* heldBy(h)).toEqual({ withOpenQuestion: [KITE], awaitingReady: [] });
    expect(
      new Set([
        yield* Queue.take(h.holdChanges),
        yield* Queue.take(h.holdChanges),
        yield* Queue.take(h.holdChanges),
      ]),
    ).toEqual(new Set([KITE, BOAT, STRING]));
  }),
);

it.effect("shows the newest 100 ready entries and gives the others on request", () =>
  Effect.gen(function* () {
    const deleted = ThreadId.make("thread-deleted");
    const recent = Array.from({ length: 101 }, (_, index) => ready(KITE, after(index * MINUTE)));
    const entries = [
      ready(STRING, after(-3 * MINUTE), { agedOutAt: START }),
      ready(STRING, after(500 * MINUTE), { agedOutAt: START }),
      ready(STRING, after(-4 * MINUTE), { agedOutAt: START, withdrawn: "Nothing to try." }),
      ready(deleted, after(-2 * MINUTE), { agedOutAt: START }),
      ready(deleted, after(600 * MINUTE)),
      ...recent,
    ];
    const h = yield* harness({
      threads: [
        appThread(KITE),
        appThread(STRING, { settledOverride: "settled", settledAt: createdAt }),
        appThread(deleted, { deletedAt: createdAt }),
      ],
      ready: entries,
    });
    const state = yield* h.inbox.state;
    expect(state.ready).toHaveLength(100);
    expect(state.ready[0]).toEqual({
      ...ready(KITE, after(100 * MINUTE)),
      threadTitle: "Title of thread-kite",
      settled: false,
    });
    expect(state.ready.at(-1)?.reportedAt).toBe(after(MINUTE));
    expect(state.olderTotal).toBe(3);
    const older = { threadTitle: "Title of thread-string", settled: true };
    expect(yield* h.inbox.older).toEqual([
      { ...ready(STRING, after(500 * MINUTE), { agedOutAt: START }), ...older },
      { ...ready(KITE, START), threadTitle: "Title of thread-kite", settled: false },
      { ...ready(STRING, after(-3 * MINUTE), { agedOutAt: START }), ...older },
    ]);
  }),
);

it.effect("puts the tried mark on the entry it belongs to, and on no other", () =>
  Effect.gen(function* () {
    const tried = { notTried: "needs your Mac" };
    const h = yield* harness({
      threads: [appThread(KITE), appThread(STRING)],
      ready: [ready(KITE, after(MINUTE), { tried }), ready(STRING, START)],
    });
    const { ready: listed } = yield* h.inbox.state;
    expect(listed.map(({ triedMark }) => triedMark)).toEqual([tried, undefined]);
  }),
);

it.effect("calls work by its initiative's title, and by its folder until there is one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const h = yield* harness({ questions: [question(Q1, { initiative: "kite-oss" })] });
    const name = Effect.map(h.reread, (state) => state.questions[0]?.initiative);
    expect(yield* name).toBe("Kite oss");

    const folder = `${h.openFolder}/../../kite-oss`;
    yield* fs.makeDirectory(folder);
    yield* fs.writeFileString(
      `${folder}/ledger.jsonl`,
      '{"type":"initiative-created","at":"2026-03-09T11:00:00Z","slug":"kite-oss","title":"Kite as an open-source project"}\n',
    );
    expect(yield* name).toBe("Kite as an open-source project");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("names a linked pull request that was never read until its state is known", () =>
  Effect.gen(function* () {
    const linked = (state: "merged" | null) =>
      appThread(KITE, {
        pullRequests: [
          pullRequest(1, state),
          pullRequest(2, "merged"),
          pullRequest(3, null, "stack-dismissed"),
        ],
      });
    const h = yield* harness({ threads: [linked(null)], ready: [ready(KITE, START)] });
    const shown = {
      ...ready(KITE, START),
      threadTitle: "Title of thread-kite",
      settled: false,
    };
    expect((yield* h.inbox.state).ready).toEqual([
      { ...shown, unreadPullRequests: ["https://github.com/acme/kite/pull/1"] },
    ]);
    yield* h.putThread(linked("merged"));
    expect((yield* h.inbox.state).ready).toStrictEqual([shown]);
  }),
);

it.effect("sends why a typed yes was refused, until the reason is gone", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [] });
    const refusal = yield* Ref.make<{ detail: string; at: string } | null>(null);
    yield* h.inbox.showRefusals(Ref.get(refusal));
    expect((yield* h.nextState).lastRefusal).toBeNull();

    yield* Ref.set(refusal, { detail: "That question is already answered.", at: START });
    yield* h.inbox.refresh;
    expect((yield* h.nextState).lastRefusal).toEqual({
      detail: "That question is already answered.",
      at: START,
    });

    yield* Ref.set(refusal, null);
    yield* h.inbox.refresh;
    expect((yield* h.nextState).lastRefusal).toBeNull();
  }),
);

// Checked by the type check, not at run time. `ws.ts` looks the question services up optionally, so
// a server composed without them still typechecks.
it("is wired into the composed server", () => {
  expectTypeOf<
    Extract<
      Layer.Success<typeof layerRuntimeCoreDependenciesBase>,
      Layer.Success<typeof layerQuestions>
    >
  >().not.toBeNever();
});

const askedIds = (h: Harness) => h.asks.map(({ threadId }) => threadId);
const parked = { parkedAt: after(-MINUTE) };

it.effect("asks the chat once whether a question whose time ran out is still needed", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(Q1, parked), question(Q2)] });
    expect(idsOf(yield* h.inbox.state)).toEqual([Q2, Q1]);
    yield* h.reread;

    // Only the one that ran out, once, and both stay listed until the work closes one.
    expect(askedIds(h)).toEqual([KITE]);
    expect(h.asks[0]?.text).toContain(`dp question not-needed ${Q1}`);
    // A restart sends the same id, which the server takes once.
    expect(h.asks[0]?.messageId).toBe(`question-still-needed:${Q1}`);
    expect(idsOf(yield* h.inbox.state)).toEqual([Q2, Q1]);
  }),
);

it.effect("asks about a question whose part started or merged after it was asked, not before", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const h = yield* harness();
    const folder = path.join(h.root, "initiatives", "kites");
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFileString(
      path.join(folder, "ledger.jsonl"),
      [
        { type: "merged", at: "2026-03-09T10:00:00Z", part: "frame" },
        { type: "merged", at: "2026-03-09T11:30:00Z", part: "tail" },
        { type: "brief-issued", at: "2026-03-09T11:30:00Z", part: "line" },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    yield* h.list(
      question(Q1, { initiative: "kites", part: "frame" }),
      question(Q2, { initiative: "kites", part: "tail" }),
      question("333333333333-3", { initiative: "kites", part: "line" }),
    );
    yield* h.reread;

    expect(h.asks.map(({ messageId }) => messageId.split(":")[1]).toSorted()).toEqual([
      Q2,
      "333333333333-3",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("asks about the next question when one chat refuses the message", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [question(Q1, parked), question(Q2, parked)],
      refuseWake: Q1,
    });
    yield* h.inbox.state;
    yield* h.reread;

    expect(h.asks.map(({ messageId }) => messageId)).toEqual([`question-still-needed:${Q2}`]);
  }),
);

it.effect("asks the coordinator once the asking chat is finished", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [question(Q1, parked)],
      threads: [appThread(KITE, { settledOverride: "settled" }), appThread(COORDINATOR)],
    });
    yield* h.inbox.state;
    yield* h.reread;

    expect(askedIds(h)).toEqual([COORDINATOR]);
  }),
);

it.effect("does not wake a chat that waits for the person in its own words", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      questions: [question(Q1, parked)],
      threads: [appThread(KITE, { openQuestions: askedInThread("Which tail?") })],
    });
    yield* h.inbox.state;
    yield* h.reread;

    expect(h.asks).toEqual([]);
  }),
);

const decision = (id: string, raisedAt: string, overrides: Record<string, unknown> = {}) => ({
  schema: "decision/1",
  id,
  kind: "person-step",
  part: "beds",
  wave: 1,
  phase: "p1",
  question: `Dig the sample bed ${id}?`,
  options: [{ key: "done", label: "Done", command: "" }],
  default: "",
  defaultReason: "",
  raisedAt,
  applyAfter: "0001-01-01T00:00:00Z",
  state: "open",
  choice: "",
  chosenBy: "",
  resolvedAt: "",
  needsPerson: true,
  ...overrides,
});

const encodeSample = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A dispatch registry entry, and the decisions recorded in each of its folders. */
const putInitiative = Effect.fnUntraced(function* (
  root: string,
  slug: string,
  touched: string,
  folders: Readonly<Record<string, ReadonlyArray<ReturnType<typeof decision>>>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const live = path.join(root, "initiatives", ".live");
  yield* fs.makeDirectory(live, { recursive: true });
  yield* fs.writeFileString(
    path.join(live, `${slug}.json`),
    encodeSample({
      slug,
      closed: false,
      totalWave: 1,
      totalRunning: 0,
      totalSettled: 0,
      totalCostUsd: 0,
      started: touched,
      touched,
      liveUntil: touched,
      repos: [
        {
          root: path.join(root, slug),
          worktrees: Object.keys(folders).map((folder) => path.join(root, folder)),
        },
      ],
    }),
  );
  for (const [folder, records] of Object.entries(folders)) {
    const directory = path.join(root, folder, ".claude", "work", "decisions");
    yield* fs.makeDirectory(directory, { recursive: true });
    for (const record of records) {
      yield* fs.writeFileString(
        path.join(directory, `${record.id}.json`),
        encodeSample({ ...record, initiative: slug }),
      );
    }
  }
});

const LATER = Date.parse("2027-02-01T12:00:00Z");

it.effect("lists a decision that waits on the person in a folder no chat is in", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.nextState;
    const path = yield* Path.Path;
    yield* putInitiative(h.root, "garden", "2027-01-30T12:00:00Z", {
      shed: [
        decision("orphaned", "2027-01-30T09:00:00Z"),
        decision("timed", "2027-01-30T09:00:00Z", {
          needsPerson: false,
          default: "done",
          applyAfter: "2027-02-02T09:00:00Z",
        }),
        decision("answered", "2027-01-30T09:00:00Z", { state: "answered" }),
      ],
      plot: [decision("in-a-chat", "2027-01-30T09:00:00Z")],
    });
    h.checkouts.push(path.join(h.root, "plot"));
    yield* TestClock.setTime(LATER);
    yield* h.inbox.refresh;

    const state = yield* h.inbox.state;
    expect(state.questions).toMatchObject([
      {
        source: "question",
        decision: { dir: path.join(h.root, "shed"), id: "orphaned" },
        question: "Dig the sample bed orphaned?",
        options: [{ key: "done", label: "Done" }],
        final: true,
        cannotClose: true,
        threadCount: 0,
      },
    ]);
    expect(state.questions).toHaveLength(1);
    expect(h.asks).toEqual([]);
  }).pipe(Effect.provide(services)),
);

it.effect("reads the decisions again a second after a first read that found no folders", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    expect((yield* h.nextState).questions).toEqual([]);
    const path = yield* Path.Path;
    yield* putInitiative(h.root, "garden", "2027-01-30T12:00:00Z", {
      shed: [decision("orphaned", "2027-01-30T09:00:00Z")],
    });
    h.checkouts.push(path.join(h.root, "plot"));
    yield* TestClock.adjust("1 second");

    expect((yield* h.nextState).questions.map((item) => item.decision?.id)).toEqual(["orphaned"]);
  }).pipe(Effect.provide(services)),
);

it.effect("lists a decision in a project folder that no chat owns", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.nextState;
    const path = yield* Path.Path;
    const plot = path.join(h.root, "plot");
    yield* putInitiative(h.root, "quiet", "2027-01-01T12:00:00Z", {
      plot: [
        decision("forgotten", "2027-01-01T09:00:00Z"),
        decision("owned", "2027-01-30T09:00:00Z"),
      ],
    });
    h.checkouts.push(plot);
    const fs = yield* FileSystem.FileSystem;
    const write = (id: string, overrides: Record<string, unknown>) =>
      fs.writeFileString(
        path.join(plot, ".claude", "work", "decisions", `${id}.json`),
        encodeSample(decision(id, "2027-01-01T09:00:00Z", overrides)),
      );
    yield* write("unrecorded", { initiative: "unrecorded" });
    yield* write("answered-since", {});
    const records = yield* listDecisionRecords(plot);
    h.unowned.push(...records.filter(({ id }) => id !== "owned"));
    // The scan behind `unowned` still calls this one open.
    yield* write("answered-since", { state: "answered" });
    yield* TestClock.setTime(LATER);
    yield* h.inbox.refresh;

    const state = yield* h.inbox.state;
    expect(state.questions.map((item) => item.decision)).toEqual([{ dir: plot, id: "unrecorded" }]);
    expect(h.asks).toHaveLength(1);
    expect(h.asks[0]!.text).toContain("Dig the sample bed forgotten?");
  }).pipe(Effect.provide(services)),
);

it.effect("asks the coordinator about an old decision only when its work has not moved", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.nextState;
    yield* putInitiative(h.root, "quiet", "2027-01-01T12:00:00Z", {
      shed: [decision("forgotten", "2027-01-01T09:00:00Z")],
    });
    yield* putInitiative(h.root, "busy", "2027-01-30T12:00:00Z", {
      barn: [decision("still-live", "2027-01-01T09:00:00Z")],
    });
    const path = yield* Path.Path;
    h.checkouts.push(path.join(h.root, "plot"));
    yield* TestClock.setTime(LATER);
    yield* h.inbox.refresh;
    yield* h.inbox.refresh;

    const state = yield* h.inbox.state;
    expect(state.questions.map((item) => item.decision?.id)).toEqual(["still-live"]);
    expect(h.asks).toMatchObject([{ threadId: COORDINATOR }]);
    expect(h.asks[0]!.text).toContain("Dig the sample bed forgotten?");
  }).pipe(Effect.provide(services)),
);

it.effect.each([
  { name: "the coordinator is off", options: { coordinatorSwitch: "off" } },
  { name: "the coordinator could not be told", options: { refuseWake: "#forgotten" } },
] as const)("lists an old decision while $name", ({ options }) =>
  Effect.gen(function* () {
    const h = yield* harness(options);
    yield* h.nextState;
    const path = yield* Path.Path;
    yield* putInitiative(h.root, "quiet", "2027-01-01T12:00:00Z", {
      shed: [decision("forgotten", "2027-01-01T09:00:00Z")],
    });
    h.checkouts.push(path.join(h.root, "plot"));
    yield* TestClock.setTime(LATER);
    yield* h.inbox.refresh;

    const state = yield* h.inbox.state;
    expect(state.questions.map((item) => item.decision?.id)).toEqual(["forgotten"]);
    expect(h.asks).toEqual([]);
  }).pipe(Effect.provide(services)),
);
