import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { type AccountRegistrySnapshot, AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard, ChiefSnapshot } from "@t3tools/contracts/chief";
import {
  CoordinatorCallId,
  type CoordinatorCall,
  type CoordinatorDirectoryResult,
  type CoordinatorSnapshot,
  type CoordinatorWatchCondition,
} from "@t3tools/contracts/coordinator";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as AccountRegistry from "../accounts/AccountRegistry.ts";
import * as Coordinator from "../coordinator/CoordinatorService.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcp from "../peer/PeerMcpClient.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Usage from "../usage/ledger/UsageInsights.ts";
import * as ChiefWatch from "./ChiefWatch.ts";
import { workKey } from "./WorkState.ts";
import { ChiefCards, ChiefService } from "./services.ts";

const minute = 60_000;
const at = (ms: number) => DateTime.makeUnsafe(ms);
const iso = (ms: number) => DateTime.formatIso(at(ms));
const chiefThread = ThreadId.make("chief");
const coordinatorThread = ThreadId.make("coordinator");
const here = EnvironmentId.make("here");
const linked = EnvironmentId.make("linked");
const payments = ProjectId.make("Payments");

const missing = {
  value: null,
  source: "rucode-events",
  observedAt: iso(0),
  budgetSeconds: null,
} as const;

const snapshot = (changes: Partial<CoordinatorSnapshot> = {}): CoordinatorSnapshot => ({
  generatedAt: iso(0),
  coordinatorThreadId: coordinatorThread,
  sources: [],
  threads: [],
  budgetWatch: { drivers: [], checks: [] },
  calls: {
    open: [],
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: 0, toReview: 0 },
  },
  rules: [],
  cacheWindow: missing,
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: [],
  standingOrders: [],
  host: missing,
  spend: missing,
  modelMix: missing,
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: missing,
  ...changes,
});

const chiefSnapshot = (on: boolean): ChiefSnapshot => ({
  chiefThreadId: chiefThread,
  profile: { on, createdAt: iso(0), maySettings: false, notify: "questions-and-ready" },
  cards: [],
  comingUp: [],
  done: [],
  finished: [],
  handedOn: [],
  memories: [],
});

const nobody: CoordinatorWatchCondition = {
  kind: "nobody",
  projectId: payments,
  subjectId: "payment-driver",
  title: "Reconcile invoices",
  detail: "nobody has worked on this for at least 10 minutes",
};

const unmerged: CoordinatorWatchCondition = {
  kind: "unmerged",
  projectId: ProjectId.make("Reports"),
  subjectId: "report-driver",
  title: "Export quarterly totals",
  detail: "ready to merge for at least 30 minutes and still unmerged",
};

const check: CoordinatorWatchCondition = {
  kind: "check-twice",
  projectId: ProjectId.make("Delivery"),
  subjectId: "lint",
  title: "Routing change",
  detail: "lint failed twice in a row in build",
};

const question: CoordinatorCall = {
  id: CoordinatorCallId.make("call_tax"),
  createdAt: iso(0),
  threadId: null,
  class: "direction",
  status: "waits-for-you",
  question: "Which tax rules apply?",
  options: [],
  recommended: "current",
  chosen: null,
  why: [],
  rejected: [],
  reverse: { reversible: true, how: "", cost: "", undoEstimate: null },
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
};

const delivery = (text: string, key: string) => ({ text, key });
const sqlite = Store.layer.pipe(Layer.provide(Sqlite.layerMemory));

const setup = Effect.fn("ChiefWatch.testSetup")(function* (on = true) {
  const store = yield* Store.CoordinatorStore;
  const profile = yield* SubscriptionRef.make(chiefSnapshot(on));
  const coordinator = yield* SubscriptionRef.make(snapshot());
  const observed = yield* Queue.unbounded<CoordinatorSnapshot>();
  const peer = yield* Ref.make<CoordinatorDirectoryResult | null>(null);
  const cards = yield* Ref.make<ReadonlyArray<ChiefCard>>([]);
  const cardChanges = yield* Queue.unbounded<ChiefCard>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const accounts = yield* Ref.make<ReadonlyArray<UsageAccountReading>>([]);
  const working = yield* Ref.make(false);
  const messages: Array<ReturnType<typeof delivery>> = [];
  const sent = yield* Queue.unbounded<ReturnType<typeof delivery>>();

  // oxlint-disable t3code/no-mock-soup-in-tests -- Real SQLite exercises restart and resend; fake sources let the test drive time and linked-machine changes.
  const live = ChiefWatch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ChiefService)({
          snapshot: SubscriptionRef.changes(profile),
          current: SubscriptionRef.get(profile).pipe(
            Effect.map((state) => ({
              environmentId: here,
              threadId: chiefThread,
              on: state.profile!.on,
            })),
          ),
          tell: (text, key) =>
            Effect.gen(function* () {
              const saved = yield* store.getSetting("chiefWatch").pipe(Effect.orDie);
              expect(Option.getOrNull(saved)?.pending).toEqual({ id: key, text });
              expect(Object.keys(Option.getOrNull(saved)?.said ?? {}).length).toBeGreaterThan(0);
              const message = delivery(text, key);
              messages.push(message);
              yield* Queue.offer(sent, message);
            }),
        }),
        Layer.mock(ChiefCards)({ open: Ref.get(cards), changes: Stream.fromQueue(cardChanges) }),
        Layer.mock(Coordinator.CoordinatorService)({
          snapshotChanges: SubscriptionRef.changes(coordinator).pipe(
            Stream.tap((state) => Queue.offer(observed, state)),
          ),
        }),
        Layer.mock(Threads.ThreadManagementService)({
          getThreadShell: () =>
            Ref.get(working).pipe(
              Effect.map(
                (active) =>
                  ({
                    activeRunId: active ? RunId.make("chief-run") : null,
                    activityRunStatus: active ? "running" : null,
                  }) as OrchestrationV2ThreadShell,
              ),
            ),
          streamReactorEvents: () => Stream.fromQueue(events),
        }),
        ServerSettings.layerTest({
          sidebarProfiles: [
            {
              id: "harbor",
              name: "Harbor Booking",
              icon: "briefcase",
              iconColor: "blue",
              theme: null,
              environmentIds: [],
              coordinatorEnvironmentId: null,
            },
          ],
        }),
        Layer.mock(AccountRegistry.AccountRegistry)({
          subscribe: () =>
            Stream.succeed({
              accounts: [{ key: AccountKey.make("claude:7f3a"), label: "Team plan" }],
            } as unknown as AccountRegistrySnapshot),
        }),
        Layer.mock(Environment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: here,
            label: "Desk",
          } as ExecutionEnvironmentDescriptor),
        }),
        Layer.mock(Usage.UsageInsights)({
          read: () =>
            Ref.get(accounts).pipe(
              Effect.map((result) => ({
                environmentId: here,
                asOf: at(0),
                status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" },
                body: { _tag: "accounts", result },
              })),
            ),
        }),
        Layer.mock(PeerLinks.PeerLinks)({
          disabled: undefined,
          list: Ref.get(peer).pipe(
            Effect.map((current) =>
              current === null
                ? []
                : [
                    {
                      environmentId: linked,
                      label: "Devbox",
                      urls: [],
                      access: "full-access",
                      linkedAt: at(0),
                      expiresAt: at(60 * minute),
                      lastReachedAt: at(0),
                      lastError: null,
                      status: "reachable",
                    },
                  ],
            ),
          ),
        }),
        Layer.mock(PeerMcp.PeerMcpClient)({
          call: (input) => {
            expect(input.tool).toBe("coordinator_directory");
            return Ref.get(peer).pipe(
              Effect.flatMap((entry) =>
                entry === null
                  ? Effect.die("Missing linked coordinator")
                  : Effect.succeed(entry as never),
              ),
            );
          },
        }),
        NodeCrypto.layer,
      ),
    ),
  );
  // oxlint-enable t3code/no-mock-soup-in-tests
  const start = Effect.fn("ChiefWatch.testStart")(function* () {
    const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
      Scope.close(scope, Exit.void),
    );
    yield* Layer.buildWithScope(live, scope);
    yield* Queue.take(observed);
    return scope;
  });
  const change = Effect.fn("ChiefWatch.testChange")(function* (next: CoordinatorSnapshot) {
    yield* SubscriptionRef.set(coordinator, next);
    yield* Queue.take(observed);
  });

  return {
    start,
    change,
    accounts,
    cards,
    cardChanges,
    events,
    peer,
    profile,
    sent,
    messages,
    working,
  };
});

it.effect("groups three conditions from two workspaces and a reminder in one message", () =>
  Effect.gen(function* () {
    const f = yield* setup();
    const store = yield* Store.CoordinatorStore;
    yield* f.start();
    yield* f.change(snapshot({ budgetWatch: { drivers: [nobody], checks: [] } }));
    yield* TestClock.adjust("20 seconds");
    yield* Ref.set(f.peer, {
      environmentId: linked,
      environmentLabel: "Devbox",
      profile: null,
      threadId: coordinatorThread,
      snapshot: snapshot({
        budgetWatch: { drivers: [unmerged], checks: [] },
        workspaceNames: { Reports: "Quarterly reporting" },
      }),
    });
    yield* TestClock.adjust("20 seconds");
    yield* store.putRecord({
      kind: "chief-coming-up",
      id: "reminder",
      status: null,
      threadId: null,
      createdAt: iso(40_000),
      updatedAt: iso(40_000),
      body: {
        id: "reminder",
        at: iso(40_000),
        title: "Verify import",
        kind: "reminder",
        workspaceId: "harbor",
        cardId: null,
      },
    });
    yield* TestClock.adjust("19 seconds");
    expect(f.messages).toEqual([]);
    yield* TestClock.adjust("1 second");
    const message = yield* Queue.take(f.sent);
    expect(message.key).toMatch(/^watch:reminder:/);
    expect(message.text.split("\n").slice(1).sort()).toEqual([
      "- Desk: Reconcile invoices: nobody has worked on this for at least 10 minutes",
      "- Harbor Booking (Desk): Reminder due: Verify import",
      "- Quarterly reporting (Devbox): Export quarterly totals: ready to merge for at least 30 minutes and still unmerged",
    ]);
    yield* TestClock.adjust("3 minutes");
    expect(f.messages).toHaveLength(1);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("remembers an active condition after restart and re-arms it when it clears", () =>
  Effect.gen(function* () {
    const f = yield* setup();
    const configured = snapshot({ budgetWatch: { drivers: [], checks: [check] } });
    const stop = yield* f.start();
    yield* f.change(configured);
    yield* TestClock.adjust("1 minute");
    const first = yield* Queue.take(f.sent);
    expect(first.text).toContain("lint failed twice");
    yield* TestClock.adjust("1 second");
    yield* Scope.close(stop, Exit.void);
    yield* f.start();
    yield* TestClock.adjust("2 minutes");
    expect(f.messages).toHaveLength(1);
    yield* f.change(snapshot());
    yield* TestClock.adjust("1 second");
    yield* f.change(configured);
    yield* TestClock.adjust("1 minute");
    const second = yield* Queue.take(f.sent);
    expect(second.text).toBe(first.text);
    expect(second.key).not.toBe(first.key);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("waits for the fifteen-minute question threshold and for Chief's turn to end", () =>
  Effect.gen(function* () {
    const f = yield* setup();
    yield* f.start();
    const base = snapshot();
    yield* f.change(snapshot({ calls: { ...base.calls, open: [question] } }));
    yield* TestClock.adjust(15 * minute - 1_000);
    expect(f.messages).toEqual([]);
    yield* Ref.set(f.working, true);
    yield* TestClock.adjust("61 seconds");
    expect(f.messages).toEqual([]);
    yield* Ref.set(f.working, false);
    yield* Queue.offer(f.events, {
      type: "run.updated",
      threadId: chiefThread,
      payload: { status: "completed" },
    } as OrchestrationV2DomainEvent);
    expect((yield* Queue.take(f.sent)).text).toContain(
      "Desk: Unanswered coordinator question: Which tax rules apply?",
    );
    yield* TestClock.adjust("5 minutes");
    expect(f.messages).toHaveLength(1);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("still lists a question whose old record does not show Chief got it", () =>
  Effect.gen(function* () {
    const f = yield* setup();
    const store = yield* Store.CoordinatorStore;
    yield* store.putRecord({
      kind: "question-source",
      id: workKey({ kind: "coordinator-call", environmentId: here, id: question.id }),
      status: null,
      threadId: null,
      createdAt: iso(0),
      updatedAt: iso(0),
      body: { options: [], irreversible: false },
    });
    yield* f.start();
    const base = snapshot();
    yield* f.change(snapshot({ calls: { ...base.calls, open: [question] } }));
    yield* TestClock.adjust(17 * minute);
    expect((yield* Queue.take(f.sent)).text).toContain("Which tax rules apply?");
  }).pipe(Effect.provide(sqlite)),
);

it.effect("sends no check-in without a condition, and holds conditions while Chief is off", () =>
  Effect.gen(function* () {
    const f = yield* setup();
    yield* f.start();
    yield* TestClock.adjust("10 minutes");
    expect(f.messages).toEqual([]);
    yield* SubscriptionRef.set(f.profile, chiefSnapshot(false));
    yield* f.change(snapshot({ budgetWatch: { drivers: [nobody], checks: [] } }));
    yield* TestClock.adjust("10 minutes");
    expect(f.messages).toEqual([]);
    yield* SubscriptionRef.set(f.profile, chiefSnapshot(true));
    yield* TestClock.adjust("1 minute");
    expect((yield* Queue.take(f.sent)).text).toContain("- Desk: Reconcile invoices");
  }).pipe(Effect.provide(sqlite)),
);

const forecastFor = (
  reset: number,
  reading: Partial<UsageAccountReading["windows"][number]> = {},
): UsageAccountReading => ({
  accountKey: AccountKey.make("claude:7f3a"),
  providerInstanceIds: [],
  windows: [
    {
      windowId: "five_hour",
      kind: "session",
      label: "Five-hour limit",
      usedPercent: 60,
      resetsAt: at(reset),
      windowDurationMins: 300,
      observedAt: at(0),
      stale: false,
      pointsPerHour: 60,
      pace: "ahead",
      runsOutAt: at(2 * minute),
      unusedAtResetPercent: null,
      ...reading,
    },
  ],
  limitedUntil: null,
  activeSessions: 1,
  lastReadingAt: at(0),
});

it.effect("says a fluctuating forecast only once per reset even across a restart", () =>
  Effect.gen(function* () {
    const f = yield* setup();
    const forecast = forecastFor(122 * minute);
    yield* Ref.set(f.accounts, [forecast]);
    const scope = yield* f.start();
    yield* TestClock.adjust("90 seconds");
    expect(f.messages[0]?.text).toContain("- Desk: Team plan, Five-hour limit: will run out");
    const window = forecast.windows[0]!;
    yield* Ref.set(f.accounts, [{ ...forecast, windows: [{ ...window, runsOutAt: null }] }]);
    yield* TestClock.adjust("1 minute");
    yield* Scope.close(scope, Exit.void);
    yield* f.start();
    yield* Ref.set(f.accounts, [forecast]);
    yield* TestClock.adjust("2 minutes");
    expect(f.messages).toHaveLength(1);
    yield* Ref.set(f.accounts, [
      {
        ...forecast,
        windows: [{ ...window, resetsAt: at(130 * minute), runsOutAt: at(10 * minute) }],
      },
    ]);
    yield* TestClock.adjust("2 minutes");
    expect(f.messages).toHaveLength(2);
  }).pipe(Effect.provide(sqlite)),
);

it.effect.each([
  { percent: 3, gap: 45_000, duration: 300, alarm: null },
  { percent: 1, gap: 12 * 60 * minute, duration: 7 * 24 * 60, alarm: null },
  { percent: 60, gap: 45_000, duration: 300, alarm: null },
  { percent: 25, gap: 15 * minute, duration: 300, alarm: "will run out" },
  { percent: 60, gap: 14 * minute, duration: null, alarm: null },
  { percent: 60, gap: 15 * minute, duration: null, alarm: "will run out" },
  { percent: 100, gap: null, duration: 300, alarm: "has run out" },
])(
  "checks a usage forecast with $percent% used, a $gap ms gap and a $duration min window",
  ({ percent, gap, duration, alarm }) =>
    Effect.gen(function* () {
      const f = yield* setup();
      const reset = ((duration ?? 300) - 2) * minute;
      yield* Ref.set(f.accounts, [
        forecastFor(reset, {
          usedPercent: percent,
          runsOutAt: gap === null ? null : at(reset - gap),
          windowDurationMins: duration,
        }),
      ]);
      yield* f.start();
      yield* TestClock.adjust("2 minutes");
      if (alarm === null) expect(f.messages).toEqual([]);
      else expect(f.messages.map(({ text }) => text)).toEqual([expect.stringContaining(alarm)]);
    }).pipe(Effect.provide(sqlite)),
);

it.effect("clears an announced forecast when the forecast falls below the warning threshold", () =>
  Effect.gen(function* () {
    const f = yield* setup();
    const store = yield* Store.CoordinatorStore;
    const reset = 122 * minute;
    yield* Ref.set(f.accounts, [forecastFor(reset)]);
    yield* f.start();
    yield* TestClock.adjust("2 minutes");
    expect(f.messages).toHaveLength(1);

    yield* Ref.set(f.accounts, [forecastFor(reset, { runsOutAt: at(reset - minute) })]);
    yield* TestClock.adjust("2 minutes");
    expect(Option.getOrNull(yield* store.getSetting("chiefWatch"))?.said).toEqual({});

    yield* Ref.set(f.accounts, [forecastFor(reset)]);
    yield* TestClock.adjust("2 minutes");
    expect(f.messages).toHaveLength(2);
  }).pipe(Effect.provide(sqlite)),
);

it.effect("groups a usage forecast with a card awaiting confirmation", () =>
  Effect.gen(function* () {
    const f = yield* setup();
    yield* Ref.set(f.accounts, [forecastFor(122 * minute)]);
    yield* f.start();
    const card: ChiefCard = {
      id: "card",
      kind: "confirm",
      workspaceId: "Billing",
      from: "Chief",
      short: "Close the billing incident",
      text: "Close the billing incident",
      why: "The fix has been deployed.",
      options: [
        { key: "yes", label: "Close", means: [] },
        { key: "no", label: "Keep open", means: [] },
      ],
      otherwise: null,
      askAgainAt: iso(5 * minute),
      irreversible: false,
      refs: [],
      askedAt: iso(30_000),
      status: "open",
      laterUntil: null,
      answer: null,
      always: null,
      draft: null,
    };
    yield* TestClock.adjust("30 seconds");
    yield* Ref.set(f.cards, [card]);
    yield* Queue.offer(f.cardChanges, card);
    yield* TestClock.adjust("1 minute");
    const message = yield* Queue.take(f.sent);
    expect(message.text).toContain(
      "Desk: Team plan, Five-hour limit: will run out before it resets",
    );
    expect(message.text).toContain("- Desk: Card needs confirming: Close the billing incident");
    yield* TestClock.adjust("2 minutes");
    expect(f.messages).toHaveLength(1);
  }).pipe(Effect.provide(sqlite)),
);
