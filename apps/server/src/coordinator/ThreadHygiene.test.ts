import { expect, it } from "@effect/vitest";
import {
  CoordinatorError,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type CoordinatorPullRequest,
  type Hold,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { CoordinatorThread } from "../orchestration-v2/IdleCompaction.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Registry from "./CoordinatorRegistry.ts";
import * as Hygiene from "./ThreadHygiene.ts";

const worker = ThreadId.make("worker");
const coordinator = ThreadId.make("coordinator");
const start = Date.parse("2026-12-13T10:00:00.000Z");
const at = (offset = 0) => DateTime.makeUnsafe(start + offset);
const until = "2026-12-13T10:01:00.000Z";
const later = "2026-12-13T10:02:00.000Z";
const hold: Hold = { until, reason: "Review", setBy: "coordinator" };
const instanceId = ProviderInstanceId.make("codex");
const thread: OrchestrationV2AppThread = {
  id: worker,
  projectId: ProjectId.make("project"),
  title: "Review",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: worker },
  forkedFrom: null,
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  createdAt: at(-3600000),
  updatedAt: at(),
  archivedAt: null,
  settledAt: null,
  settledOverride: null,
  lastVisitedAt: null,
  deletedAt: null,
};
const link = (state: "merged" | "closed" | "open" | null, number = 1) => ({
  number,
  host: "github.com",
  repository: "a/b",
  url: "https://github.com/a/b/pull/" + number,
  source: "agent" as const,
  linkedAt: until,
  snapshot:
    state === null
      ? null
      : {
          state,
          title: "Review",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: until,
          syncedAt: until,
          ...(state === "merged" ? { mergedAt: later } : {}),
          ...(state === "closed" ? { closedAt: until } : {}),
        },
  stack: null,
});
const candidate: ProjectionStore.ProjectionSettlementCandidate = {
  pullRequests: [link("merged"), link("closed", 2)],
  ...thread,
  status: "idle",
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: at(),
  latestUserMessageAt: null,
  latestResumingMessageAt: null,
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  linkedPullRequest: null,
};
const pr = (state: CoordinatorPullRequest["state"], number = 1): CoordinatorPullRequest => ({
  number,
  state,
  repository: "github.com/a/b",
  title: "Review",
  checks: "passing",
  url: "https://github.com/a/b/pull/" + number,
});
const settlement = {
  type: "thread.auto-settle",
  threadId: worker,
  snapshotAt: at(),
  settledAt: at(),
  commandId: "server:auto-settle:worker:01010101-0101-4101-8101-010101010101",
};
const snooze = {
  type: "thread.snooze",
  threadId: worker,
  snoozedUntil: until,
  commandId: expect.stringMatching(/.+/),
};
const unsnooze = {
  type: "thread.unsnooze",
  threadId: worker,
  reason: "user",
  commandId: expect.stringMatching(/.+/),
};

const launcher = ThreadId.make("launcher");
const driverA = ThreadId.make("driver-a");
const driverB = ThreadId.make("driver-b");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const driverShell = (
  id: ThreadId,
  fields: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...thread,
  id,
  createdBy: "agent",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  createdAt: at(-HOUR),
  activeRunId: null,
  latestRunId: RunId.make(`run:${id}`),
  latestRunRequestedAt: at(),
  latestRunStartedAt: at(),
  latestRunCompletedAt: null,
  status: "running",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  ...fields,
});
const launcherCandidate: ProjectionStore.ProjectionSettlementCandidate = {
  ...candidate,
  id: launcher,
  pullRequests: [],
  updatedAt: at(-HOUR),
};
const launchFact = (threadId: ThreadId, launcherThreadId: ThreadId | null = launcher) => ({
  threadId,
  factKey: "launch",
  value: {
    initiativeId: "small-fixes",
    launcherThreadId,
    orchestratorSession: null,
    providerInstance: null,
    recordedAt: "2026-12-13T09:00:00.000Z",
  },
  source: "rucode-events" as const,
  observedAt: "2026-12-13T09:00:00.000Z",
  budgetSeconds: null,
});
const runUpdated = (threadId: ThreadId, offset: number): OrchestrationV2DomainEvent => ({
  type: "run.updated",
  id: EventId.make(`event:${threadId}:${offset}`),
  threadId,
  runId: RunId.make(`run:${threadId}`),
  occurredAt: at(offset),
  payload: {
    id: RunId.make(`run:${threadId}`),
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.4" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${threadId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "running",
    queuePosition: null,
    requestedAt: at(),
    startedAt: at(),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  },
});
const driverEnded = (
  threadId: ThreadId,
  type: "thread.settled" | "thread.archived" | "thread.deleted",
): OrchestrationV2DomainEvent => ({
  type,
  id: EventId.make(`event:${threadId}:${type}`),
  threadId,
  occurredAt: at(),
  payload: { ...thread, id: threadId },
});
const launcherSnooze = (snoozedUntil: string) => ({
  type: "thread.snooze",
  threadId: launcher,
  snoozedUntil,
  commandId: expect.stringMatching(/^coordinator:/),
});
const launcherUnsnooze = {
  type: "thread.unsnooze",
  threadId: launcher,
  reason: "user",
  commandId: expect.stringMatching(/^coordinator:/),
};
const launcherSettlement = {
  type: "thread.auto-settle",
  threadId: launcher,
  snapshotAt: at(-HOUR),
  commandId: expect.stringMatching(/^server:auto-settle:launcher:/),
};

interface LauncherSetup {
  facts?: Array<ReturnType<typeof launchFact>>;
  drivers?: Array<[ThreadId, OrchestrationV2ThreadShell | null]>;
  launcherSnoozedUntil?: DateTime.Utc | null;
  launcherMissing?: boolean;
  coordinator?: ThreadId;
}

const makeHarness = (
  restored?: {
    hold: Hold | null;
    snoozedUntil: DateTime.Utc | null;
    pullRequests: CoordinatorPullRequest[];
  },
  launcherSetup: LauncherSetup = {},
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start);
    const changes = yield* PubSub.unbounded<Registry.RegistryChange>();
    const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const commands: OrchestrationV2ServerCommand[] = [];
    let uuid = 0;
    const state = {
      coordinator: launcherSetup.coordinator ?? coordinator,
      overseen: true,
      hold: null as Hold | null,
      pullRequests: [] as CoordinatorPullRequest[],
      snoozedUntil: null as DateTime.Utc | null,
      candidate: candidate as ProjectionStore.ProjectionSettlementCandidate | null,
      subprocess: false,
      failDispatch: false,
      failRead: false,
      missing: false,
      settings: DEFAULT_SERVER_SETTINGS,
      facts: launcherSetup.facts ?? [],
      drivers: new Map(launcherSetup.drivers ?? []),
      launcherSnoozedUntil: launcherSetup.launcherSnoozedUntil ?? null,
      launcherMissing: launcherSetup.launcherMissing ?? false,
      launcherCandidate: launcherCandidate as ProjectionStore.ProjectionSettlementCandidate | null,
      launcherSubprocess: false,
      ...restored,
    };
    const deps = Layer.mergeAll(
      Layer.mock(Registry.CoordinatorRegistry)({
        changes: Stream.fromPubSub(changes),
        overseenThreadIds: Effect.succeed(restored ? [worker] : []),
        coordinatorThreadId: Effect.sync(() => state.coordinator),
        hygieneFor: (id) => {
          expect(id).toBe(worker);
          if (state.failRead)
            return Effect.fail(new CoordinatorError({ reason: "store_failed", detail: "offline" }));
          return Effect.succeed(
            state.overseen ? { hold: state.hold, pullRequests: state.pullRequests } : null,
          );
        },
      }),
      Layer.mock(CoordinatorStore.CoordinatorStore)({
        listFacts: () => Effect.sync(() => state.facts),
        getFacts: (id) => Effect.sync(() => state.facts.filter((fact) => fact.threadId === id)),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: (id) => {
          expect([worker, launcher]).toContain(id);
          if (id === launcher)
            return Effect.succeed(
              state.launcherMissing
                ? null
                : { ...thread, id: launcher, snoozedUntil: state.launcherSnoozedUntil },
            );
          return Effect.succeed(
            state.missing ? null : { ...thread, snoozedUntil: state.snoozedUntil },
          );
        },
        getThreadShell: (id) => {
          expect(state.drivers.has(id)).toBe(true);
          return Effect.succeed(state.drivers.get(id) ?? null);
        },
        getSettlementCandidates: (id) => {
          expect([worker, launcher]).toContain(id);
          const found =
            id === launcher
              ? state.launcherCandidate && {
                  ...state.launcherCandidate,
                  snoozedUntil: state.launcherSnoozedUntil,
                }
              : state.candidate;
          return Effect.succeed(found === null ? [] : [found]);
        },
      }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.sync(() => state.settings),
      }),
      Layer.mock(TerminalManager.TerminalManager)({
        hasActiveSubprocess: (input) => {
          expect([{ threadId: worker }, { threadId: launcher }]).toContainEqual(input);
          return Effect.succeed(
            input.threadId === launcher ? state.launcherSubprocess : state.subprocess,
          );
        },
      }),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(++uuid)),
      ),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        streamDomainEvents: Stream.fromPubSub(domainEvents),
        dispatch: (command) =>
          Effect.gen(function* () {
            expect([worker, launcher]).toContain(
              "threadId" in command ? command.threadId : undefined,
            );
            commands.push(command);
            if (state.failDispatch)
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
              });
            const snoozedUntil =
              command.type === "thread.snooze" ? DateTime.makeUnsafe(command.snoozedUntil) : null;
            if (command.type === "thread.snooze" || command.type === "thread.unsnooze") {
              if (command.threadId === launcher) state.launcherSnoozedUntil = snoozedUntil;
              else state.snoozedUntil = snoozedUntil;
            }
            return { sequence: commands.length, storedEvents: [] };
          }),
      }),
    );
    const holder: { read: Effect.Effect<ThreadId | null> } = { read: Effect.succeed(null) };
    yield* Layer.build(Hygiene.layer.pipe(Layer.provide(deps))).pipe(
      Effect.provideService(CoordinatorThread, holder),
    );
    const change = (kind: "record-changed" | "hold-ended" = "record-changed") =>
      PubSub.publish(changes, { kind, threadId: worker }).pipe(Effect.andThen(TestClock.adjust(0)));
    const merge = PubSub.publish(changes, {
      kind: "pull-request-state",
      threadId: worker,
      number: 1,
      repository: "github.com/a/b",
      state: "merged",
    }).pipe(Effect.andThen(TestClock.adjust(0)));
    const publish = (event: OrchestrationV2DomainEvent) =>
      PubSub.publish(domainEvents, event).pipe(Effect.andThen(TestClock.adjust(0)));
    return { state, commands, change, merge, holder, publish };
  });
const setup = makeHarness();

it.effect("snoozes once per deadline and ignores the superseded expiry", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = hold;
    yield* change();
    yield* change();
    expect(commands).toEqual([snooze]);
    state.hold = { ...hold, until: later };
    yield* change();
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([snooze, { ...snooze, snoozedUntil: later }]);
    expect(commands[0]?.commandId).not.toBe(commands[1]?.commandId);
  }),
);

it.effect("wakes at the exact expiry, once", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = hold;
    yield* change();
    yield* TestClock.adjust(59999);
    expect(commands).toEqual([snooze]);
    yield* TestClock.adjust(1);
    yield* change();
    expect(commands).toEqual([snooze, unsnooze]);
    expect(commands[0]?.commandId).not.toBe(commands[1]?.commandId);
  }),
);

it.effect.each(["clear", "release"] as const)("wakes immediately on %s", (kind) =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = hold;
    yield* change();
    if (kind === "release") state.overseen = false;
    else state.hold = null;
    yield* change(kind === "clear" ? "hold-ended" : "record-changed");
    expect(commands).toEqual([snooze, unsnooze]);
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([snooze, unsnooze]);
  }),
);

it.effect.each(["changed", "awake", "missing", "coordinator"] as const)(
  "leaves a %s thread alone when clearing",
  (kind) =>
    Effect.gen(function* () {
      const { state, commands, change } = yield* setup;
      state.hold = hold;
      yield* change();
      if (kind === "changed") state.snoozedUntil = at(120000);
      if (kind === "awake") state.snoozedUntil = null;
      if (kind === "missing") state.missing = true;
      if (kind === "coordinator") state.coordinator = worker;
      state.hold = null;
      yield* change("hold-ended");
      expect(commands).toEqual([snooze]);
    }),
);

it.effect("ignores a hold already ended at observation", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = { ...hold, until: DateTime.formatIso(at()) };
    yield* change();
    expect(commands).toEqual([]);
  }),
);

it.effect.each(["failDispatch", "failRead"] as const)(
  "keeps following after %s and does not latch a failed snooze",
  (key) =>
    Effect.gen(function* () {
      const { state, commands, change } = yield* setup;
      state.hold = hold;
      state[key] = true;
      yield* change();
      expect(commands).toEqual(key === "failDispatch" ? [snooze] : []);
      state[key] = false;
      yield* change();
      expect(commands).toEqual(key === "failDispatch" ? [snooze, snooze] : [snooze]);
    }),
);

it.effect("settles merged and closed work once at exactly ten idle minutes", () =>
  Effect.gen(function* () {
    const { state, commands, merge, change } = yield* setup;
    state.pullRequests = [pr("merged"), pr("closed", 2)];
    yield* merge;
    yield* TestClock.adjust(599999);
    expect(commands).toEqual([]);
    yield* TestClock.adjust(1);
    expect(commands).toEqual([settlement]);
    yield* merge;
    yield* change();
    expect(commands).toEqual([settlement]);
  }),
);

it.effect.each([
  ["auto-settle on merge is off", { sidebarAutoSettleOnMerge: false }],
  [
    "auto-settle on merge is off and pull request threads are kept",
    { sidebarAutoSettleOnMerge: false, sidebarAutoSettleKeepPullRequests: true },
  ],
] as const)("leaves merged work open when %s", ([_, settings]) =>
  Effect.gen(function* () {
    const { state, commands, merge } = yield* setup;
    state.settings = { ...DEFAULT_SERVER_SETTINGS, ...settings };
    state.pullRequests = [pr("merged")];
    state.candidate = { ...candidate, pullRequests: [link("merged")] };
    yield* merge;
    yield* TestClock.adjust(3600000);
    expect(commands).toEqual([]);
  }),
);

it.effect("settles immediately on merge after ten minutes with no newer activity", () =>
  Effect.gen(function* () {
    const { state, commands, merge } = yield* setup;
    yield* TestClock.adjust(600001);
    state.pullRequests = [pr("merged")];
    state.candidate = {
      ...candidate,
      pullRequests: [link("merged"), { ...link("open", 2), source: "stack-dismissed" }],
    };
    yield* merge;
    expect(commands).toEqual([settlement]);
  }),
);

it.effect.each([
  { name: "no pull requests", prs: [] },
  { name: "only closed", prs: [pr("closed")] },
  { name: "one open", prs: [pr("merged"), pr("open", 2)] },
] as const)("skips $name", ({ prs }) =>
  Effect.gen(function* () {
    const { state, commands, merge } = yield* setup;
    yield* TestClock.adjust(600000);
    state.pullRequests = [...prs];
    yield* merge;
    expect(commands).toEqual([]);
  }),
);

const exclusions: Array<[string, Partial<ProjectionStore.ProjectionSettlementCandidate>]> = [
  ["active run", { activityRunStatus: "running" }],
  ["a newly opened PR ahead of ingest", { pullRequests: [link("merged"), link("open", 2)] }],
  ["an unknown PR ahead of ingest", { pullRequests: [link("merged"), link(null, 2)] }],
  [
    "the only merge dismissed",
    { pullRequests: [{ ...link("merged"), source: "stack-dismissed" }, link("closed", 2)] },
  ],
  ["all links removed", { pullRequests: [] }],
  [
    "pending request",
    {
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("ask"),
        kind: "user_input",
        createdAt: at(),
      },
    },
  ],
  ["user unsettled", { settledOverride: "active" }],
  ["already settled", { settledOverride: "settled" }],
  ["pinned", { pinnedAt: at() }],
  ["archived", { archivedAt: at() }],
  ["disabled", { autoSettleDisabledAt: at() }],
  ["pending guest", { pendingGuestMessageCount: 1 }],
];
it.effect.each(exclusions.map(([name, fields]) => ({ name, fields })))(
  "rechecks $name at the deadline",
  ({ fields }) =>
    Effect.gen(function* () {
      const { state, commands, merge } = yield* setup;
      state.pullRequests = [pr("merged")];
      yield* merge;
      state.candidate = { ...candidate, ...fields };
      yield* TestClock.adjust(600000);
      yield* merge;
      expect(commands).toEqual([]);
    }),
);

it.effect.each([
  "latestUserMessageAt",
  "latestRunStartedAt",
  "latestRunRequestedAt",
  "latestRunCompletedAt",
] as const)("restarts ten minutes at %s", (field) =>
  Effect.gen(function* () {
    const { state, commands, merge } = yield* setup;
    state.pullRequests = [pr("merged")];
    yield* merge;
    state.candidate = { ...candidate, [field]: at(1) };
    yield* TestClock.adjust(600000);
    expect(commands).toEqual([]);
    yield* TestClock.adjust(1);
    expect(commands).toEqual([{ ...settlement, settledAt: at(1) }]);
  }),
);

it.effect.each(["coordinator", "released"] as const)(
  "neither snoozes nor settles a %s thread",
  (kind) =>
    Effect.gen(function* () {
      const { state, commands, change, merge } = yield* setup;
      yield* TestClock.adjust(600000);
      if (kind === "coordinator") state.coordinator = worker;
      else state.overseen = false;
      state.hold = { ...hold, until: DateTime.formatIso(at(660000)) };
      state.pullRequests = [pr("merged")];
      yield* change();
      yield* merge;
      expect(commands).toEqual([]);
    }),
);

it.effect.each(["subprocess", "no candidate", "reopened", "release", "coordinator"] as const)(
  "checks %s again before settlement",
  (kind) =>
    Effect.gen(function* () {
      const { state, commands, merge } = yield* setup;
      state.pullRequests = [pr("merged")];
      yield* merge;
      if (kind === "subprocess") state.subprocess = true;
      if (kind === "no candidate") state.candidate = null;
      if (kind === "reopened") state.pullRequests = [pr("open")];
      if (kind === "release") state.overseen = false;
      if (kind === "coordinator") state.coordinator = worker;
      yield* TestClock.adjust(600000);
      expect(commands).toEqual([]);
    }),
);

it.effect("reconsiders once the terminal subprocess finishes", () =>
  Effect.gen(function* () {
    const { state, commands, merge } = yield* setup;
    state.pullRequests = [pr("merged")];
    state.subprocess = true;
    yield* merge;
    yield* TestClock.adjust(600000);
    expect(commands).toEqual([]);
    state.subprocess = false;
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([settlement]);
  }),
);

it.effect("retries a failed wake only while the hold's snooze is still stored", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.hold = hold;
    yield* change();
    state.hold = null;
    state.failDispatch = true;
    yield* change("hold-ended");
    expect(commands).toEqual([snooze, unsnooze]);
    state.failDispatch = false;
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([snooze, unsnooze, unsnooze]);
  }),
);

it.effect("retries a rejected settlement against the latest snapshot", () =>
  Effect.gen(function* () {
    const { state, commands, merge } = yield* setup;
    state.pullRequests = [pr("merged")];
    state.failDispatch = true;
    yield* merge;
    yield* TestClock.adjust(600000);
    expect(commands).toEqual([settlement]);
    state.failDispatch = false;
    state.candidate = { ...candidate, updatedAt: at(600000) };
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([
      settlement,
      {
        ...settlement,
        commandId: "server:auto-settle:worker:02020202-0202-4202-8202-020202020202",
        snapshotAt: at(600000),
      },
    ]);
  }),
);

it.effect("shares the live coordinator identity with both background workers", () =>
  Effect.gen(function* () {
    const { state, holder } = yield* setup;
    expect(yield* holder.read).toBe(coordinator);
    state.coordinator = worker;
    expect(yield* holder.read).toBe(worker);
  }),
);

it.effect("resumes an existing hold and pending settlement on startup without another event", () =>
  Effect.gen(function* () {
    const { commands } = yield* makeHarness({
      hold,
      snoozedUntil: at(60000),
      pullRequests: [pr("merged")],
    });
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([unsnooze]);
    yield* TestClock.adjust(540000);
    expect(commands).toEqual([
      unsnooze,
      {
        ...settlement,
        commandId: "server:auto-settle:worker:02020202-0202-4202-8202-020202020202",
      },
    ]);
  }),
);

it.effect("keeps a person's changed snooze across a restart and through expiry", () =>
  Effect.gen(function* () {
    const { commands, change } = yield* makeHarness({
      hold,
      snoozedUntil: at(120000),
      pullRequests: [],
    });
    yield* change();
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([]);
  }),
);

it.effect("applies a new hold even when the thread was already snoozed", () =>
  Effect.gen(function* () {
    const { state, commands, change } = yield* setup;
    state.snoozedUntil = at(120000);
    state.hold = hold;
    yield* change();
    expect(commands).toEqual([snooze]);
  }),
);

const launching = (setup: LauncherSetup) =>
  makeHarness(undefined, setup).pipe(Effect.tap(() => TestClock.adjust(0)));
const bothDrivers = [launchFact(driverA), launchFact(driverB)];

it.effect("snoozes a launcher until 24 hours after its drivers' newest activity", () =>
  Effect.gen(function* () {
    const { commands } = yield* launching({
      facts: bothDrivers,
      drivers: [
        [driverA, driverShell(driverA, { latestRunStartedAt: at(5000) })],
        [driverB, driverShell(driverB, { latestRunCompletedAt: at(1000) })],
      ],
    });
    expect(commands).toEqual([launcherSnooze("2026-12-14T10:00:05.000Z")]);
  }),
);

it.effect("waits for a driver to start a run before snoozing its launcher", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [
        [
          driverA,
          driverShell(driverA, {
            latestRunId: null,
            latestRunRequestedAt: null,
            latestRunStartedAt: null,
            status: "idle",
          }),
        ],
      ],
    });
    expect(commands).toEqual([]);
    state.drivers.set(driverA, driverShell(driverA, { latestRunStartedAt: at(HOUR) }));
    yield* publish(runUpdated(driverA, HOUR));
    expect(commands).toEqual([launcherSnooze("2026-12-14T11:00:00.000Z")]);
  }),
);

it.effect("moves the launcher's deadline when a driver reports newer activity", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: bothDrivers,
      drivers: [
        [driverA, driverShell(driverA)],
        [driverB, driverShell(driverB)],
      ],
    });
    expect(commands).toEqual([launcherSnooze("2026-12-14T10:00:00.000Z")]);
    state.drivers.set(driverB, driverShell(driverB, { latestRunCompletedAt: at(HOUR) }));
    yield* publish(runUpdated(driverB, HOUR));
    yield* publish(runUpdated(driverA, HOUR));
    expect(commands).toEqual([
      launcherSnooze("2026-12-14T10:00:00.000Z"),
      launcherSnooze("2026-12-14T11:00:00.000Z"),
    ]);
  }),
);

it.effect("finds a driver whose launch was recorded after its first run", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      drivers: [[driverA, driverShell(driverA)]],
    });
    yield* publish(runUpdated(driverA, 0));
    expect(commands).toEqual([]);
    state.facts = [launchFact(driverA)];
    yield* publish(runUpdated(driverA, 1000));
    expect(commands).toEqual([launcherSnooze("2026-12-14T10:00:00.000Z")]);
  }),
);

it.effect("wakes the launcher at its deadline while a driver is still open", () =>
  Effect.gen(function* () {
    const { commands } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA)]],
    });
    yield* TestClock.adjust(DAY - 1);
    expect(commands).toEqual([launcherSnooze("2026-12-14T10:00:00.000Z")]);
    yield* TestClock.adjust(1);
    expect(commands).toEqual([launcherSnooze("2026-12-14T10:00:00.000Z"), launcherUnsnooze]);
  }),
);

it.effect.each([
  ["settled", driverShell(driverA, { settledOverride: "settled", settledAt: at() })],
  ["archived", driverShell(driverA, { archivedAt: at() })],
  ["deleted", null],
] as const)("settles a launcher with no pull request once its driver is %s", ([kind, ended]) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA)]],
    });
    state.drivers.set(driverA, ended);
    yield* publish(driverEnded(driverA, `thread.${kind}`));
    expect(commands).toEqual([
      launcherSnooze("2026-12-14T10:00:00.000Z"),
      launcherUnsnooze,
      launcherSettlement,
    ]);
    yield* publish(driverEnded(driverA, `thread.${kind}`));
    expect(commands).toHaveLength(3);
  }),
);

it.effect.each([
  [
    "quiet for a day",
    driverShell(driverB, { latestRunRequestedAt: at(-2 * DAY), latestRunStartedAt: at(-2 * DAY) }),
  ],
  [
    "never started",
    driverShell(driverB, {
      latestRunId: null,
      latestRunRequestedAt: null,
      latestRunStartedAt: null,
    }),
  ],
] as const)("keeps the launcher while one driver is still open and %s", ([_, open]) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: bothDrivers,
      drivers: [
        [
          driverA,
          driverShell(driverA, {
            latestRunRequestedAt: at(-2 * DAY),
            latestRunStartedAt: at(-2 * DAY),
            settledOverride: "settled",
          }),
        ],
        [driverB, open],
      ],
    });
    expect(commands).toEqual([]);
    state.drivers.set(driverB, { ...open, archivedAt: at() });
    yield* publish(driverEnded(driverB, "thread.archived"));
    expect(commands).toEqual([launcherSettlement]);
  }),
);

const settledDriver = {
  facts: [launchFact(driverA)],
  drivers: [[driverA, driverShell(driverA, { settledOverride: "settled", settledAt: at() })]],
} satisfies LauncherSetup;

it.effect.each([
  [
    "an open request",
    (state: { launcherCandidate: ProjectionStore.ProjectionSettlementCandidate | null }) => {
      state.launcherCandidate = {
        ...launcherCandidate,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("ask"),
          kind: "user_input",
          createdAt: at(),
        },
      };
    },
  ],
  [
    "a question in its last message",
    (state: { launcherCandidate: ProjectionStore.ProjectionSettlementCandidate | null }) => {
      state.launcherCandidate = { ...launcherCandidate, possibleQuestionAt: at() };
    },
  ],
  [
    "an open question that keeps it out of the candidates",
    (state: { launcherCandidate: ProjectionStore.ProjectionSettlementCandidate | null }) => {
      state.launcherCandidate = null;
    },
  ],
  [
    "a running terminal program",
    (state: { launcherSubprocess: boolean }) => {
      state.launcherSubprocess = true;
    },
  ],
] as const)("leaves a launcher with %s unsettled until it clears", ([_, block]) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(undefined, settledDriver);
    block(harness.state);
    yield* TestClock.adjust(0);
    expect(harness.commands).toEqual([]);
    harness.state.launcherCandidate = launcherCandidate;
    harness.state.launcherSubprocess = false;
    yield* TestClock.adjust(60000);
    expect(harness.commands).toEqual([launcherSettlement]);
  }),
);

it.effect("stops trying to settle a launcher the person reopened", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(undefined, settledDriver);
    harness.state.launcherCandidate = { ...launcherCandidate, settledOverride: "active" };
    yield* TestClock.adjust(0);
    harness.state.launcherCandidate = launcherCandidate;
    yield* TestClock.adjust(DAY);
    expect(harness.commands).toEqual([]);
  }),
);

it.effect.each([
  ["coordinator thread", { coordinator: launcher }],
  ["launcher on another machine", { launcherMissing: true }],
] as const)("neither snoozes nor settles a %s", ([_, setup]) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      ...setup,
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA)]],
    });
    state.drivers.set(driverA, null);
    yield* publish(driverEnded(driverA, "thread.deleted"));
    yield* TestClock.adjust(DAY);
    expect(commands).toEqual([]);
  }),
);

it.effect("keeps a person's snooze on the launcher and settles only once it runs out", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA)]],
      launcherSnoozedUntil: at(2 * DAY),
    });
    expect(commands).toEqual([]);
    state.drivers.set(driverA, driverShell(driverA, { settledOverride: "settled" }));
    yield* publish(driverEnded(driverA, "thread.settled"));
    yield* TestClock.adjust(2 * DAY - 1);
    expect(commands).toEqual([]);
    expect(state.launcherSnoozedUntil).toEqual(at(2 * DAY));
    yield* TestClock.adjust(60000);
    expect(commands).toEqual([launcherSettlement]);
  }),
);

it.effect.each([
  ["before the driver's next run", true],
  ["just before the driver ends", false],
] as const)("leaves the launcher's snooze alone once a person changes it %s", ([_, ranAgain]) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA)]],
    });
    state.launcherSnoozedUntil = at(3 * DAY);
    if (ranAgain) {
      state.drivers.set(driverA, driverShell(driverA, { latestRunCompletedAt: at(HOUR) }));
      yield* publish(runUpdated(driverA, HOUR));
    }
    state.drivers.set(driverA, driverShell(driverA, { archivedAt: at(HOUR) }));
    yield* publish(driverEnded(driverA, "thread.archived"));
    expect(commands).toEqual([launcherSnooze("2026-12-14T10:00:00.000Z")]);
    expect(state.launcherSnoozedUntil).toEqual(at(3 * DAY));
    yield* TestClock.adjust(3 * DAY);
    expect(commands).toEqual([launcherSnooze("2026-12-14T10:00:00.000Z"), launcherSettlement]);
  }),
);

it.effect("replaces an expired snooze on the launcher", () =>
  Effect.gen(function* () {
    const { commands } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA)]],
      launcherSnoozedUntil: at(-HOUR),
    });
    expect(commands).toEqual([launcherSnooze("2026-12-14T10:00:00.000Z")]);
  }),
);

it.effect("adopts its own deadline after a restart and keeps moving it", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA)]],
      launcherSnoozedUntil: at(DAY),
    });
    expect(commands).toEqual([]);
    state.drivers.set(driverA, driverShell(driverA, { latestRunCompletedAt: at(HOUR) }));
    yield* publish(runUpdated(driverA, HOUR));
    expect(commands).toEqual([launcherSnooze("2026-12-14T11:00:00.000Z")]);
  }),
);
