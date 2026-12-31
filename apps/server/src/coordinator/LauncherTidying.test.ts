import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitManagerError } from "@t3tools/contracts/git";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as GitManager from "../git/GitManager.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { SettlementHolds } from "../orchestration-v2/SettlementHolds.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Registry from "./CoordinatorRegistry.ts";
import type { LaunchRecord } from "./launchRecord.ts";
import * as LauncherTidying from "./LauncherTidying.ts";

const coordinator = ThreadId.make("coordinator");
const launcher = ThreadId.make("launcher");
const start = Date.parse("2026-12-13T10:00:00.000Z");
const at = (offset = 0) => DateTime.makeUnsafe(start + offset);
const instanceId = ProviderInstanceId.make("codex");
const thread: OrchestrationV2AppThread = {
  id: launcher,
  projectId: ProjectId.make("project"),
  title: "Review",
  createdBy: "agent",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: launcher },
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
  ...thread,
  pullRequests: [],
  status: "idle",
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: at(-HOUR),
  latestUserMessageAt: null,
  latestResumingMessageAt: null,
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  linkedPullRequest: null,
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
  snapshotAt: at(),
  commandId: expect.stringMatching(/^coordinator:/),
});
const launcherUnsnooze = {
  type: "thread.unsnooze",
  threadId: launcher,
  reason: "user",
  snapshotAt: at(),
  commandId: expect.stringMatching(/^coordinator:/),
};
const launcherSettlement = {
  type: "thread.auto-settle",
  threadId: launcher,
  snapshotAt: at(-HOUR),
  commandId: expect.stringMatching(/^server:idle-settle:launcher:/),
};

type Fact = Omit<ReturnType<typeof launchFact>, "value"> & { readonly value: unknown };

interface LauncherSetup {
  facts?: Array<Fact>;
  drivers?: Array<[ThreadId, OrchestrationV2ThreadShell | null]>;
  launcherSnoozedUntil?: DateTime.Utc | null;
  launcherRuleSnoozedUntil?: DateTime.Utc | null;
  launcherMissing?: boolean;
  coordinator?: ThreadId;
  /** The registry holds the launcher to be the person's. */
  personsChat?: boolean;
  streamFailures?: number;
  recordReadFailures?: number;
  startedAt?: number;
  /** Drivers with a run stored as started, from before this server ran. */
  startedBeforeRestart?: ReadonlyArray<ThreadId>;
}

const makeHarness = (setup: LauncherSetup = {}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(setup.startedAt ?? start);
    const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
    const commands: OrchestrationV2ServerCommand[] = [];
    const shellReads: ThreadId[] = [];
    let uuid = 0;
    const state = {
      coordinator: setup.coordinator ?? coordinator,
      personsChat: setup.personsChat ?? false,
      facts: [...(setup.facts ?? [])] as Array<Fact>,
      drivers: new Map(setup.drivers ?? []),
      launcherMissing: setup.launcherMissing ?? false,
      launcherSnoozedUntil: setup.launcherSnoozedUntil ?? null,
      launcherRuleSnoozedUntil: setup.launcherRuleSnoozedUntil ?? null,
      launcherArchivedAt: null as DateTime.Utc | null,
      lastSnoozeWakeAt: null as DateTime.Utc | null,
      launcherSettledOverride: null as "settled" | "active" | null,
      launcherShell: {} as Partial<OrchestrationV2ThreadShell>,
      launcherCandidate: launcherCandidate as ProjectionStore.ProjectionSettlementCandidate | null,
      autoSettleDisabledAt: null as DateTime.Utc | null,
      launcherSubprocess: false,
      openQuestion: false,
      questionAsksDuringSubprocessCheck: false,
      coordinatorAfterSubprocessCheck: null as ThreadId | null,
      streamFailures: setup.streamFailures ?? 0,
      failNextRead: false,
      recordReadFailures: setup.recordReadFailures ?? 0,
      failSaveAfterUnsnooze: false,
      refuseUnsnooze: false,
      branchPullRequest: "none" as "none" | "open" | "merged" | "unreadable",
    };
    const launcherRow = () => ({
      ...thread,
      snoozedUntil: state.launcherSnoozedUntil,
      ruleSnoozedUntil: state.launcherRuleSnoozedUntil,
      lastSnoozeWakeAt: state.lastSnoozeWakeAt,
      settledOverride: state.launcherSettledOverride,
      autoSettleDisabledAt: state.autoSettleDisabledAt,
      archivedAt: state.launcherArchivedAt,
    });
    const deps = Layer.mergeAll(
      Layer.succeed(SettlementHolds, {
        read: Effect.sync(() => ({
          withOpenQuestion: new Set(state.openQuestion ? [launcher] : []),
          awaitingReady: new Set<ThreadId>(),
        })),
        changes: Stream.empty,
      }),
      Layer.mock(Registry.CoordinatorRegistry)({
        coordinatorThreadId: Effect.sync(() => state.coordinator),
        keepsForPerson: () => Effect.sync(() => state.personsChat),
      }),
      Layer.mock(CoordinatorStore.CoordinatorStore)({
        listFacts: () =>
          Effect.suspend(() =>
            state.recordReadFailures-- > 0
              ? Effect.fail(new PersistenceSqlError({ operation: "listFacts", detail: "busy" }))
              : Effect.succeed(state.facts as never),
          ),
        getFacts: (id) =>
          Effect.sync(() => state.facts.filter((fact) => fact.threadId === id) as never),
        putFact: (fact) =>
          Effect.gen(function* () {
            if (state.failSaveAfterUnsnooze && commands.at(-1)?.type === "thread.unsnooze") {
              state.failSaveAfterUnsnooze = false;
              return yield* new PersistenceSqlError({ operation: "putFact", detail: "busy" });
            }
            state.facts = [
              ...state.facts.filter(
                (stored) => stored.threadId !== fact.threadId || stored.factKey !== fact.factKey,
              ),
              fact as Fact,
            ];
          }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: (id) => {
          expect(id).toBe(launcher);
          return Effect.sync(() => {
            if (state.failNextRead) {
              state.failNextRead = false;
              throw new Error("projection defect");
            }
            return state.launcherMissing ? null : launcherRow();
          });
        },
        getThreadShell: (id) => {
          shellReads.push(id);
          if (id === launcher)
            return Effect.sync(() => ({
              ...driverShell(launcher, {
                status: "completed",
                latestRunRequestedAt: at(-HOUR),
                latestRunStartedAt: at(-HOUR),
                latestRunCompletedAt: at(-HOUR),
              }),
              ...launcherRow(),
              ...state.launcherShell,
            }));
          expect(state.drivers.has(id)).toBe(true);
          return Effect.succeed(state.drivers.get(id) ?? null);
        },
        hasStartedRun: (id) => Effect.succeed(setup.startedBeforeRestart?.includes(id) === true),
        getSettlementCandidates: (id) => {
          expect(id).toBe(launcher);
          return Effect.succeed(
            state.launcherCandidate === null
              ? []
              : [{ ...state.launcherCandidate, snoozedUntil: state.launcherSnoozedUntil }],
          );
        },
      }),
      Layer.mock(ProjectStore.ProjectStoreV2)({
        getShell: (id) =>
          Effect.succeedSome({ id, workspaceRoot: "/repo" } as OrchestrationProjectShell),
      }),
      Layer.mock(GitManager.GitManager)({
        branchPullRequest: (input) =>
          Effect.suspend(() => {
            expect(input).toEqual({ cwd: "/repo", branch: "feature" });
            if (state.branchPullRequest === "unreadable")
              return Effect.fail(
                new GitManagerError({
                  operation: "branchPullRequest",
                  cwd: "/repo",
                  detail: "host is down",
                }),
              );
            return Effect.succeed(
              state.branchPullRequest === "none"
                ? null
                : ({ state: state.branchPullRequest } as GitManager.GitBranchPullRequest),
            );
          }),
      }),
      FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
      Path.layer,
      Layer.mock(TerminalManager.TerminalManager)({
        hasActiveSubprocess: (input) => {
          expect(input).toEqual({ threadId: launcher });
          return Effect.sync(() => {
            state.coordinator = state.coordinatorAfterSubprocessCheck ?? state.coordinator;
            state.openQuestion ||= state.questionAsksDuringSubprocessCheck;
            return state.launcherSubprocess;
          });
        },
      }),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(++uuid)),
      ),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        streamDomainEvents: Stream.suspend(() =>
          state.streamFailures-- > 0
            ? Stream.fail(
                new OrchestratorDispatchError({
                  commandId: "stream" as never,
                  commandType: "thread.snooze",
                }),
              )
            : Stream.fromPubSub(domainEvents),
        ),
        dispatch: (command) =>
          Effect.gen(function* () {
            expect("threadId" in command ? command.threadId : undefined).toBe(launcher);
            commands.push(command);
            if (command.type === "thread.snooze") {
              state.launcherSnoozedUntil = DateTime.makeUnsafe(command.snoozedUntil);
              state.launcherRuleSnoozedUntil = state.launcherSnoozedUntil;
            }
            if (command.type === "thread.unsnooze") {
              if (state.refuseUnsnooze || state.launcherArchivedAt !== null) {
                state.refuseUnsnooze = false;
                return yield* new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                });
              }
              state.launcherSnoozedUntil = null;
              state.lastSnoozeWakeAt = yield* DateTime.now;
            }
            if (command.type === "thread.auto-settle") {
              state.launcherSettledOverride = "settled";
              state.launcherCandidate = null;
            }
            return { sequence: commands.length, storedEvents: [] };
          }),
      }),
    );
    const { launched } = yield* Layer.build(LauncherTidying.layer.pipe(Layer.provide(deps))).pipe(
      Effect.flatMap((context) => Effect.provide(LauncherTidying.LauncherTidying, context)),
    );
    const publish = (event: OrchestrationV2DomainEvent) =>
      PubSub.publish(domainEvents, event).pipe(Effect.andThen(TestClock.adjust(0)));
    const launch = (fact: Fact & { readonly value: LaunchRecord }) =>
      Effect.sync(() => state.facts.push(fact)).pipe(
        Effect.andThen(launched(fact.threadId, fact.value)),
        Effect.andThen(TestClock.adjust(0)),
      );
    return { state, commands, publish, launch, shellReads };
  });

const launching = (setup: LauncherSetup) =>
  makeHarness(setup).pipe(Effect.tap(() => TestClock.adjust(0)));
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

const queuedFollowUp = {
  latestRunRequestedAt: at(HOUR),
  latestRunStartedAt: null,
  status: "queued",
} satisfies Partial<OrchestrationV2ThreadShell>;
const behindRunningTurn = {
  ...queuedFollowUp,
  activeRunId: RunId.make("run:driver-a"),
  activityRunStatus: "running",
} satisfies Partial<OrchestrationV2ThreadShell>;

it.effect("snoozes a launcher whose driver has a follow-up queued behind its running turn", () =>
  Effect.gen(function* () {
    const { commands } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA, behindRunningTurn)]],
    });
    expect(commands).toEqual([launcherSnooze("2026-12-14T11:00:00.000Z")]);
  }),
);

it.effect("keeps the launcher snoozed until its driver's queued follow-up starts", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [launchFact(driverA)],
      drivers: [[driverA, driverShell(driverA)]],
    });
    // The turn has ended and the server has not started the queued one yet.
    state.drivers.set(driverA, driverShell(driverA, queuedFollowUp));
    yield* publish(runUpdated(driverA, HOUR));
    expect(commands).toEqual([
      launcherSnooze("2026-12-14T10:00:00.000Z"),
      launcherSnooze("2026-12-14T11:00:00.000Z"),
    ]);
  }),
);

it.effect.each(["queued", "preparing", "starting"] as const)(
  "leaves the launcher awake for a driver whose first run is %s and then fails",
  (status) =>
    Effect.gen(function* () {
      const unstarted = { latestRunStartedAt: null, status };
      const { state, commands, publish } = yield* launching({
        facts: [launchFact(driverA)],
        drivers: [
          [
            driverA,
            driverShell(driverA, {
              ...unstarted,
              ...(status === "queued"
                ? {}
                : { activeRunId: RunId.make("run:driver-a"), activityRunStatus: status }),
            }),
          ],
        ],
      });
      state.drivers.set(driverA, driverShell(driverA, { ...unstarted, status: "failed" }));
      yield* publish(runUpdated(driverA, HOUR));
      expect(commands).toEqual([]);
    }),
);

it.effect("finds a driver whose launch was recorded after its first run", () =>
  Effect.gen(function* () {
    const { commands, publish, launch } = yield* launching({
      drivers: [[driverA, driverShell(driverA)]],
    });
    yield* publish(runUpdated(driverA, 0));
    expect(commands).toEqual([]);
    yield* launch(launchFact(driverA));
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
  [
    "an awaited background task",
    (state: { launcherCandidate: ProjectionStore.ProjectionSettlementCandidate | null }) => {
      state.launcherCandidate = {
        ...launcherCandidate,
        pendingBackgroundTasks: [{ taskId: "build", kind: "command", awaited: true }],
      };
    },
  ],
  [
    "an open question held for the person",
    (state: { openQuestion: boolean }) => {
      state.openQuestion = true;
    },
  ],
  [
    "a question that arrives while it is being checked",
    (state: { questionAsksDuringSubprocessCheck: boolean }) => {
      state.questionAsksDuringSubprocessCheck = true;
    },
  ],
] as const)("leaves a launcher with %s unsettled until it clears", ([_, block]) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(settledDriver);
    block(harness.state);
    yield* TestClock.adjust(0);
    expect(harness.commands).toEqual([]);
    harness.state.launcherCandidate = launcherCandidate;
    harness.state.launcherSubprocess = false;
    harness.state.openQuestion = false;
    harness.state.questionAsksDuringSubprocessCheck = false;
    yield* TestClock.adjust(60000);
    expect(harness.commands).toEqual([launcherSettlement]);
  }),
);

it.effect("leaves a launcher that becomes the coordinator thread while it is being settled", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(settledDriver);
    harness.state.coordinatorAfterSubprocessCheck = launcher;
    yield* TestClock.adjust(0);
    expect(harness.state.coordinator).toBe(launcher);
    yield* TestClock.adjust(DAY);
    expect(harness.commands).toEqual([]);
  }),
);

it.effect("leaves a launcher that was messaged after its last driver ended", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      facts: [launchFact(driverA)],
      drivers: [
        [driverA, driverShell(driverA, { settledOverride: "settled", settledAt: at(-HOUR) })],
      ],
    });
    harness.state.launcherCandidate = {
      ...launcherCandidate,
      latestResumingMessageAt: at(-HOUR / 2),
    };
    yield* TestClock.adjust(DAY);
    expect(harness.commands).toEqual([]);
  }),
);

it.effect("leaves a messaged launcher when no driver can say when it ended", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness({
      facts: [launchFact(driverA)],
      drivers: [[driverA, null]],
    });
    harness.state.launcherCandidate = {
      ...launcherCandidate,
      latestResumingMessageAt: at(-HOUR / 2),
    };
    yield* TestClock.adjust(DAY);
    expect(harness.commands).toEqual([]);
  }),
);

it.effect("never settles a launcher the person reopened from the menu", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(settledDriver);
    harness.state.launcherCandidate = null;
    harness.state.launcherSettledOverride = "active";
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
    state.launcherRuleSnoozedUntil = null;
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
      launcherRuleSnoozedUntil: at(DAY),
    });
    expect(commands).toEqual([]);
    state.drivers.set(driverA, driverShell(driverA, { latestRunCompletedAt: at(HOUR) }));
    yield* publish(runUpdated(driverA, HOUR));
    expect(commands).toEqual([launcherSnooze("2026-12-14T11:00:00.000Z")]);
  }),
);

const firstSnooze = launcherSnooze("2026-12-14T10:00:00.000Z");
const working = {
  facts: [launchFact(driverA)],
  drivers: [[driverA, driverShell(driverA)]],
} satisfies LauncherSetup;
const userQuestion = {
  id: RuntimeRequestId.make("ask"),
  kind: "user_input" as const,
  createdAt: at(HOUR),
};

it.effect.each<{ name: string; launcherShell: Partial<OrchestrationV2ThreadShell> }>([
  { name: "is pinned", launcherShell: { pinnedAt: at(HOUR) } },
  { name: "is settled", launcherShell: { settledOverride: "settled" } },
  { name: "is archived", launcherShell: { archivedAt: at(HOUR) } },
  { name: "is running", launcherShell: { activeRunId: RunId.make("run:launcher") } },
  { name: "waits in a run", launcherShell: { activityRunStatus: "waiting" } },
  { name: "has a queued run", launcherShell: { status: "queued" } },
  { name: "failed", launcherShell: { status: "failed" } },
  { name: "a server restart cut off", launcherShell: { status: "cancelled" } },
  { name: "was interrupted", launcherShell: { status: "interrupted" } },
  { name: "asks a question", launcherShell: { pendingRuntimeRequest: userQuestion } },
  {
    name: "needs an approval",
    launcherShell: { pendingRuntimeRequest: { ...userQuestion, kind: "command" } },
  },
  { name: "may have asked a question", launcherShell: { possibleQuestionAt: at(HOUR) } },
  {
    name: "waits on a background command",
    launcherShell: {
      pendingBackgroundTasks: [{ taskId: "build", kind: "command", awaited: true }],
    },
  },
])("does not snooze a launcher that $name, nor move its snooze", ({ launcherShell }) =>
  Effect.gen(function* () {
    const fresh = yield* makeHarness(working);
    fresh.state.launcherShell = launcherShell;
    yield* TestClock.adjust(0);
    expect(fresh.commands).toEqual([]);

    const snoozed = yield* launching(working);
    expect(snoozed.commands).toEqual([firstSnooze]);
    snoozed.state.launcherShell = launcherShell;
    snoozed.state.drivers.set(driverA, driverShell(driverA, { latestRunCompletedAt: at(HOUR) }));
    yield* snoozed.publish(runUpdated(driverA, HOUR));
    expect(snoozed.commands).toEqual([firstSnooze]);
  }),
);

it.effect.each([
  { name: "a command it does not wait on", taskId: "dev-server", kind: "command" as const },
  {
    name: "a pull request watch",
    taskId: "pull-request-watch:github.com/a/b#1",
    kind: "monitor" as const,
    awaited: true as const,
  },
])("snoozes a launcher with $name", ({ name: _, ...task }) =>
  Effect.gen(function* () {
    const { state, commands } = yield* makeHarness(working);
    state.launcherShell = { pendingBackgroundTasks: [task] };
    yield* TestClock.adjust(0);
    expect(commands).toEqual([firstSnooze]);
  }),
);

it.effect("snoozes a launcher a restart cut off once its continued run ends", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* makeHarness(working);
    state.launcherShell = { status: "cancelled" };
    yield* TestClock.adjust(0);
    yield* publish(runUpdated(launcher, 0));
    expect(commands).toEqual([]);
    state.launcherShell = {};
    yield* publish(runUpdated(launcher, HOUR));
    expect(commands).toEqual([firstSnooze]);
  }),
);

it.effect("snoozes a launcher once its own run ends", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* makeHarness(working);
    state.launcherShell = { activeRunId: RunId.make("run:launcher") };
    yield* TestClock.adjust(0);
    expect(commands).toEqual([]);
    state.launcherShell = {};
    yield* publish(runUpdated(launcher, HOUR));
    expect(commands).toEqual([firstSnooze]);
  }),
);

it.effect.each(["wakes it", "writes to it"] as const)(
  "leaves a launcher awake after a person %s, restarts included, until a new launch",
  (how) =>
    Effect.gen(function* () {
      const first = yield* launching(working);
      expect(first.commands).toEqual([firstSnooze]);
      const wake = (state: (typeof first)["state"]) => {
        state.launcherSnoozedUntil = null;
        if (how === "wakes it") state.lastSnoozeWakeAt = at(HOUR);
        else state.launcherShell = { latestUserAuthoredMessageAt: at(HOUR) };
      };
      wake(first.state);
      const laterRun = driverShell(driverA, { latestRunCompletedAt: at(2 * HOUR) });
      first.state.drivers.set(driverA, laterRun);
      yield* first.publish(runUpdated(driverA, 2 * HOUR));
      expect(first.commands).toEqual([firstSnooze]);

      const restarted = yield* makeHarness({
        facts: first.state.facts,
        drivers: [
          [driverA, laterRun],
          [driverB, driverShell(driverB, { latestRunStartedAt: at(3 * HOUR) })],
        ],
      });
      wake(restarted.state);
      yield* TestClock.adjust(0);
      expect(restarted.commands).toEqual([]);
      const relaunch = launchFact(driverB);
      yield* restarted.launch({
        ...relaunch,
        value: { ...relaunch.value, recordedAt: "2026-12-13T13:00:00.000Z" },
      });
      expect(restarted.commands).toEqual([launcherSnooze("2026-12-14T13:00:00.000Z")]);
    }),
);

it.effect("snoozes again after its own wake when a quiet driver resumes", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(working);
    yield* TestClock.adjust(DAY);
    expect(commands).toEqual([firstSnooze, launcherUnsnooze]);
    state.drivers.set(driverA, driverShell(driverA, { latestRunStartedAt: at(DAY + HOUR) }));
    yield* publish(runUpdated(driverA, DAY + HOUR));
    expect(commands.slice(2)).toEqual([launcherSnooze("2026-12-15T11:00:00.000Z")]);
  }),
);

it.effect("wakes its own snooze after drivers changed while the server was down", () =>
  Effect.gen(function* () {
    const first = yield* launching(working);
    expect(first.commands).toEqual([firstSnooze]);
    // Shutdown stamps the cancelled run, so the deadline no longer matches the stored snooze.
    const { state, commands, publish } = yield* launching({
      facts: first.state.facts,
      drivers: [[driverA, driverShell(driverA, { latestRunCompletedAt: at(HOUR) })]],
      launcherSnoozedUntil: first.state.launcherSnoozedUntil,
      launcherRuleSnoozedUntil: first.state.launcherRuleSnoozedUntil,
    });
    expect(commands).toEqual([launcherSnooze("2026-12-14T11:00:00.000Z")]);
    state.drivers.set(driverA, driverShell(driverA, { archivedAt: at(2 * HOUR) }));
    yield* publish(driverEnded(driverA, "thread.archived"));
    expect(commands.slice(1)).toEqual([launcherUnsnooze, launcherSettlement]);
  }),
);

it.effect("does not rewrite the snooze for a few minutes of driver activity", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(working);
    const minute = 60_000;
    state.drivers.set(driverA, driverShell(driverA, { latestRunCompletedAt: at(14 * minute) }));
    yield* publish(runUpdated(driverA, 14 * minute));
    expect(commands).toEqual([firstSnooze]);
    state.drivers.set(driverA, driverShell(driverA, { latestRunCompletedAt: at(15 * minute) }));
    yield* publish(runUpdated(driverA, 15 * minute));
    expect(commands).toEqual([firstSnooze, launcherSnooze("2026-12-14T10:15:00.000Z")]);
  }),
);

it.effect("does not move the deadline back for a few minutes either", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(working);
    const minute = 60_000;
    const activity = (completedAt: number) => {
      state.drivers.set(
        driverA,
        driverShell(driverA, { latestRunCompletedAt: at(completedAt * minute) }),
      );
      return publish(runUpdated(driverA, completedAt * minute));
    };
    const moved = [firstSnooze, launcherSnooze("2026-12-14T10:20:00.000Z")];
    yield* activity(20);
    yield* activity(6);
    expect(commands).toEqual(moved);
    yield* activity(5);
    expect(commands).toEqual([...moved, launcherSnooze("2026-12-14T10:05:00.000Z")]);
  }),
);

it.effect("reads an ended driver again only when it changes", () =>
  Effect.gen(function* () {
    const { state, publish, shellReads } = yield* launching({
      facts: bothDrivers,
      drivers: [
        [driverA, driverShell(driverA, { settledOverride: "settled" })],
        [driverB, driverShell(driverB)],
      ],
    });
    const readsOfA = () => shellReads.filter((id) => id === driverA).length;
    expect(readsOfA()).toBe(1);
    yield* publish(runUpdated(driverB, 1000));
    expect(readsOfA()).toBe(1);
    state.drivers.set(driverA, driverShell(driverA));
    yield* publish(runUpdated(driverA, 2000));
    expect(readsOfA()).toBe(2);
  }),
);

it.effect("settles a launcher only after ten quiet minutes", () =>
  Effect.gen(function* () {
    const { state, commands } = yield* makeHarness(settledDriver);
    state.launcherCandidate = { ...launcherCandidate, latestRunCompletedAt: at() };
    yield* TestClock.adjust(599_999);
    expect(commands).toEqual([]);
    yield* TestClock.adjust(1);
    expect(commands).toEqual([launcherSettlement]);
  }),
);

it.effect("leaves a launcher with an open pull request unsettled", () =>
  Effect.gen(function* () {
    const { state, commands } = yield* makeHarness(settledDriver);
    state.launcherCandidate = {
      ...launcherCandidate,
      pullRequests: [
        {
          host: "github.com",
          repository: "a/b",
          number: 1,
          url: "https://github.com/a/b/pull/1",
          source: "agent",
          linkedAt: "2026-12-13T08:00:00.000Z",
          snapshot: {
            state: "open",
            title: "Launcher work",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-12-13T08:00:00.000Z",
            syncedAt: "2026-12-13T08:00:00.000Z",
          },
          stack: null,
        },
      ],
    };
    yield* TestClock.adjust(HOUR);
    expect(commands).toEqual([]);
  }),
);

const pullRequestReference = {
  projectId: ProjectId.make("project"),
  repository: "a/b",
  number: 1,
  url: "https://github.com/a/b/pull/1",
};
it.effect.each(["linkedPullRequest", "branchPullRequest"] as const)(
  "leaves a launcher whose pull request is known only from its %s unsettled",
  (field) =>
    Effect.gen(function* () {
      const { state, commands } = yield* makeHarness(settledDriver);
      state.launcherCandidate = { ...launcherCandidate, [field]: pullRequestReference };
      yield* TestClock.adjust(HOUR);
      expect(commands).toEqual([]);
      state.launcherCandidate = launcherCandidate;
      yield* TestClock.adjust(14 * 60_000);
      expect(commands).toEqual([]);
      yield* TestClock.adjust(60_000);
      expect(commands).toEqual([launcherSettlement]);
    }),
);

it.effect("settles a launcher whose stored pull request is linked and merged", () =>
  Effect.gen(function* () {
    const { state, commands } = yield* makeHarness(settledDriver);
    state.launcherCandidate = {
      ...launcherCandidate,
      branchPullRequest: pullRequestReference,
      pullRequests: [
        {
          host: "github.com",
          repository: "a/b",
          number: 1,
          url: pullRequestReference.url,
          source: "agent",
          linkedAt: "2026-12-13T08:00:00.000Z",
          snapshot: {
            state: "merged",
            title: "Launcher work",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-12-13T08:30:00.000Z",
            syncedAt: "2026-12-13T08:30:00.000Z",
            mergedAt: "2026-12-13T08:30:00.000Z",
          },
          stack: null,
        },
      ],
    };
    yield* TestClock.adjust(0);
    expect(commands).toEqual([launcherSettlement]);
  }),
);

it.effect("does not settle a launcher again after a person reopens it with a message", () =>
  Effect.gen(function* () {
    const first = yield* launching(settledDriver);
    expect(first.commands).toEqual([launcherSettlement]);
    const reopen = (state: (typeof first)["state"]) => {
      state.launcherSettledOverride = null;
      state.launcherCandidate = {
        ...launcherCandidate,
        latestUserMessageAt: at(HOUR),
        latestResumingMessageAt: at(HOUR),
        updatedAt: at(HOUR),
      };
    };
    yield* TestClock.adjust(HOUR);
    reopen(first.state);
    first.state.drivers.set(driverA, driverShell(driverA, { archivedAt: at(HOUR) }));
    yield* first.publish(driverEnded(driverA, "thread.archived"));
    yield* TestClock.adjust(DAY);
    expect(first.commands).toEqual([launcherSettlement]);

    const restarted = yield* makeHarness({ ...settledDriver, facts: first.state.facts });
    reopen(restarted.state);
    yield* TestClock.adjust(DAY);
    expect(restarted.commands).toEqual([]);
  }),
);

it.effect("keeps following drivers after the event stream fails", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({ ...working, streamFailures: 1 });
    expect(commands).toEqual([firstSnooze]);
    yield* TestClock.adjust(60_000);
    state.drivers.set(driverA, driverShell(driverA, { archivedAt: at(60_000) }));
    yield* publish(driverEnded(driverA, "thread.archived"));
    expect(commands).toEqual([firstSnooze, launcherUnsnooze, launcherSettlement]);
  }),
);

it.effect("tries a launcher again a minute after an unexpected defect", () =>
  Effect.gen(function* () {
    const { state, commands } = yield* makeHarness(working);
    state.failNextRead = true;
    yield* TestClock.adjust(0);
    expect(commands).toEqual([]);
    yield* TestClock.adjust(60_000);
    expect(commands).toEqual([firstSnooze]);
  }),
);

it.effect("settles a launcher once automatic settling is switched back on", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* makeHarness(settledDriver);
    state.launcherCandidate = null;
    state.autoSettleDisabledAt = at();
    yield* TestClock.adjust(HOUR);
    expect(commands).toEqual([]);
    state.launcherCandidate = launcherCandidate;
    state.autoSettleDisabledAt = null;
    yield* publish({
      type: "thread.auto-settle-set",
      id: EventId.make("event:auto-settle"),
      threadId: launcher,
      occurredAt: at(HOUR),
      payload: thread,
    });
    expect(commands).toEqual([launcherSettlement]);
  }),
);

it.effect.each(["failed", "cancelled", "interrupted"] as const)(
  "does not settle a launcher whose last run was %s until it runs again",
  (status) =>
    Effect.gen(function* () {
      const { state, commands, publish } = yield* makeHarness(settledDriver);
      state.launcherCandidate = { ...launcherCandidate, status };
      yield* TestClock.adjust(DAY);
      expect(commands).toEqual([]);
      state.launcherCandidate = { ...launcherCandidate, status: "completed" };
      yield* publish(runUpdated(launcher, DAY));
      expect(commands).toEqual([launcherSettlement]);
    }),
);

it.effect.each(["open", "unreadable"] as const)(
  "leaves a launcher unsettled while its branch has an unrecorded pull request that is %s",
  (pullRequest) =>
    Effect.gen(function* () {
      const { state, commands } = yield* makeHarness(settledDriver);
      state.launcherCandidate = { ...launcherCandidate, branch: "feature" };
      state.branchPullRequest = pullRequest;
      yield* TestClock.adjust(HOUR);
      expect(commands).toEqual([]);
      state.branchPullRequest = "merged";
      yield* TestClock.adjust(15 * 60_000);
      expect(commands).toEqual([launcherSettlement]);
    }),
);

it.effect("leaves a launcher whose reused branch has a newer pull request no link records", () =>
  Effect.gen(function* () {
    const { state, commands } = yield* makeHarness(settledDriver);
    state.launcherCandidate = {
      ...launcherCandidate,
      branch: "feature",
      pullRequests: [
        {
          host: "github.com",
          repository: "a/b",
          number: 1,
          url: "https://github.com/a/b/pull/1",
          source: "agent",
          linkedAt: "2026-12-13T08:00:00.000Z",
          snapshot: {
            state: "merged",
            title: "Earlier work",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: "2026-12-13T08:30:00.000Z",
            syncedAt: "2026-12-13T08:30:00.000Z",
            mergedAt: "2026-12-13T08:30:00.000Z",
          },
          stack: null,
        },
      ],
    };
    state.branchPullRequest = "open";
    yield* TestClock.adjust(HOUR);
    expect(commands).toEqual([]);
  }),
);

it.effect("snoozes again after a wake whose record could not be saved", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(working);
    state.failSaveAfterUnsnooze = true;
    yield* TestClock.adjust(DAY);
    expect(state.failSaveAfterUnsnooze).toBe(false);
    expect(commands).toEqual([firstSnooze, launcherUnsnooze]);
    yield* TestClock.adjust(60_000);
    state.drivers.set(driverA, driverShell(driverA, { latestRunStartedAt: at(DAY + HOUR) }));
    yield* publish(runUpdated(driverA, DAY + HOUR));
    expect(commands.slice(2)).toEqual([launcherSnooze("2026-12-15T11:00:00.000Z")]);
  }),
);

it.effect("leaves the launcher awake when a person woke it before this rule could", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(working);
    state.refuseUnsnooze = true;
    yield* TestClock.adjust(DAY);
    expect(state.refuseUnsnooze).toBe(false);
    state.launcherSnoozedUntil = null;
    state.lastSnoozeWakeAt = at(DAY);
    yield* TestClock.adjust(60_000);
    state.drivers.set(driverA, driverShell(driverA, { latestRunStartedAt: at(DAY + HOUR) }));
    yield* publish(runUpdated(driverA, DAY + HOUR));
    expect(commands).toEqual([firstSnooze, launcherUnsnooze]);
  }),
);

it.effect("wakes a launcher whose driver is recorded again without a launcher", () =>
  Effect.gen(function* () {
    const { commands, launch } = yield* launching(working);
    expect(commands).toEqual([firstSnooze]);
    yield* launch(launchFact(driverA, null));
    expect(commands.slice(0, 2)).toEqual([firstSnooze, launcherUnsnooze]);
  }),
);

it.effect("leaves a launcher awake when its new thread only has a spending limit", () =>
  Effect.gen(function* () {
    const fact = launchFact(driverB);
    const limited = { ...fact, value: { ...fact.value, initiativeId: null, budgetUsd: 5 } };
    const { commands, launch } = yield* launching({
      facts: [limited],
      drivers: [[driverB, driverShell(driverB)]],
    });
    yield* launch(limited);
    expect(commands).toEqual([]);
  }),
);

it.effect("leaves an archived launcher alone until it is unarchived", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(working);
    state.launcherArchivedAt = at();
    state.drivers.set(driverA, driverShell(driverA, { settledOverride: "settled" }));
    yield* publish(driverEnded(driverA, "thread.settled"));
    yield* TestClock.adjust(2 * DAY);
    expect(commands).toEqual([firstSnooze]);
    state.launcherArchivedAt = null;
    yield* publish({
      type: "thread.unarchived",
      id: EventId.make("event:unarchived"),
      threadId: launcher,
      occurredAt: at(2 * DAY),
      payload: thread,
    });
    expect(commands).toEqual([firstSnooze, launcherUnsnooze, launcherSettlement]);
  }),
);

it.effect("reads the launch records again after the first reads fail", () =>
  Effect.gen(function* () {
    const { commands } = yield* launching({ ...working, recordReadFailures: 2 });
    expect(commands).toEqual([]);
    yield* TestClock.adjust(60_000);
    expect(commands).toEqual([]);
    yield* TestClock.adjust(60_000);
    expect(commands).toEqual([firstSnooze]);
  }),
);

const MINUTE = 60_000;
const timedLaunch = (
  threadId: ThreadId,
  doneBy: string | null,
  recordedAt = "2026-12-13T09:00:00.000Z",
) => {
  const fact = launchFact(threadId);
  return { ...fact, value: { ...fact.value, recordedAt, doneBy } };
};
const inThreeHours = "2026-12-13T13:00:00.000Z";
const tenMinutesLater = "2026-12-13T13:10:00.000Z";
const timedWorking = {
  facts: [timedLaunch(driverA, inThreeHours)],
  drivers: [[driverA, driverShell(driverA)]],
} satisfies LauncherSetup;
const timedSnooze = launcherSnooze(inThreeHours);

it.effect("sleeps until the expected time and wakes once, whatever the driver does", () =>
  Effect.gen(function* () {
    const { state, commands, publish, launch } = yield* launching({
      ...timedWorking,
      drivers: [
        [driverA, driverShell(driverA)],
        [driverB, driverShell(driverB, { latestRunStartedAt: at(5 * HOUR) })],
      ],
    });
    expect(commands).toEqual([timedSnooze]);
    const activity = (offset: number) => {
      state.drivers.set(driverA, driverShell(driverA, { latestRunCompletedAt: at(offset) }));
      return publish(runUpdated(driverA, offset));
    };
    yield* activity(0);
    expect(commands).toEqual([timedSnooze]);

    yield* TestClock.adjust(HOUR);
    const { facts } = state;
    yield* activity(HOUR);
    yield* publish(runUpdated(launcher, HOUR));
    expect(commands).toEqual([timedSnooze]);
    expect(state.facts).toBe(facts);

    yield* TestClock.adjust(2 * HOUR - 1);
    expect(commands).toEqual([timedSnooze]);
    yield* TestClock.adjust(1);
    expect(commands).toEqual([timedSnooze, launcherUnsnooze]);

    yield* TestClock.adjust(HOUR);
    yield* activity(4 * HOUR);
    yield* publish(runUpdated(launcher, 4 * HOUR));
    yield* TestClock.adjust(HOUR);
    expect(commands).toEqual([timedSnooze, launcherUnsnooze]);

    yield* launch(timedLaunch(driverB, "2026-12-13T17:00:00.000Z", "2026-12-13T15:00:00.000Z"));
    expect(commands.slice(2)).toEqual([launcherSnooze("2026-12-13T17:00:00.000Z")]);
  }),
);

it.effect.each([
  ["settled", { settledOverride: "settled", settledAt: at(2 * HOUR) }],
  ["archived", { archivedAt: at(2 * HOUR) }],
] as const)("wakes the launcher at once when its driver is %s an hour early", ([kind, ended]) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(timedWorking);
    yield* TestClock.adjust(2 * HOUR);
    expect(commands).toEqual([timedSnooze]);
    state.drivers.set(driverA, driverShell(driverA, ended));
    yield* publish(driverEnded(driverA, `thread.${kind}`));
    expect(commands).toEqual([timedSnooze, launcherUnsnooze, launcherSettlement]);
  }),
);

it.effect("moves back ten minutes when the driver with the later expected time is settled", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [timedLaunch(driverA, inThreeHours), timedLaunch(driverB, tenMinutesLater)],
      drivers: [
        [driverA, driverShell(driverA)],
        [driverB, driverShell(driverB)],
      ],
    });
    expect(commands).toEqual([launcherSnooze(tenMinutesLater)]);
    state.drivers.set(driverB, driverShell(driverB, { settledOverride: "settled" }));
    yield* publish(driverEnded(driverB, "thread.settled"));
    expect(commands).toEqual([launcherSnooze(tenMinutesLater), timedSnooze]);
    yield* TestClock.adjust(3 * HOUR - 1);
    expect(commands).toHaveLength(2);
    yield* TestClock.adjust(1);
    expect(commands.slice(2)).toEqual([launcherUnsnooze]);
  }),
);

it.effect("keeps a person's snooze even when it matches the rule's previous deadline", () =>
  Effect.gen(function* () {
    const { state, commands, publish, launch } = yield* launching(timedWorking);
    state.drivers.set(driverB, driverShell(driverB));
    yield* launch(timedLaunch(driverB, tenMinutesLater));
    const moved = [timedSnooze, launcherSnooze(tenMinutesLater)];
    expect(commands).toEqual(moved);

    state.launcherSnoozedUntil = at(3 * HOUR);
    state.launcherRuleSnoozedUntil = null;
    yield* publish(runUpdated(driverB, 0));
    expect(commands).toEqual(moved);

    for (const driver of [driverA, driverB]) {
      state.drivers.set(driver, driverShell(driver, { settledOverride: "settled" }));
      yield* publish(driverEnded(driver, "thread.settled"));
    }
    expect(commands).toEqual(moved);
    expect(state.launcherSnoozedUntil).toEqual(at(3 * HOUR));
  }),
);

it.effect("moves on ten minutes for a second driver, and writes nothing while the time stays", () =>
  Effect.gen(function* () {
    const { state, commands, publish, launch } = yield* launching(timedWorking);
    state.drivers.set(driverB, driverShell(driverB));
    yield* launch(timedLaunch(driverB, tenMinutesLater));
    const moved = [timedSnooze, launcherSnooze(tenMinutesLater)];
    expect(commands).toEqual(moved);
    const { facts } = state;
    yield* publish(runUpdated(driverA, 0));
    yield* publish(runUpdated(driverB, 0));
    expect(commands).toEqual(moved);
    expect(state.facts).toBe(facts);
    yield* TestClock.adjust(3 * HOUR);
    expect(commands).toEqual(moved);
    yield* TestClock.adjust(10 * MINUTE);
    expect(commands).toEqual([...moved, launcherUnsnooze]);
  }),
);

it.effect("sleeps on for a driver without an expected time, then until the other one's", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [timedLaunch(driverA, inThreeHours), launchFact(driverB)],
      drivers: [
        [driverA, driverShell(driverA)],
        [driverB, driverShell(driverB)],
      ],
    });
    expect(commands).toEqual([firstSnooze]);
    state.drivers.set(driverB, driverShell(driverB, { latestRunCompletedAt: at(10 * MINUTE) }));
    yield* publish(runUpdated(driverB, 10 * MINUTE));
    expect(commands).toEqual([firstSnooze]);
    state.drivers.set(
      driverB,
      driverShell(driverB, { latestRunCompletedAt: at(HOUR), settledOverride: "settled" }),
    );
    yield* publish(driverEnded(driverB, "thread.settled"));
    expect(commands).toEqual([firstSnooze, timedSnooze]);
  }),
);

it.effect("keeps an expected time that lies after the other driver's quiet day", () =>
  Effect.gen(function* () {
    const inTwoDays = "2026-12-15T10:00:00.000Z";
    const { state, commands, publish } = yield* launching({
      facts: [timedLaunch(driverA, inTwoDays), launchFact(driverB)],
      drivers: [
        [driverA, driverShell(driverA)],
        [driverB, driverShell(driverB)],
      ],
    });
    state.drivers.set(driverB, driverShell(driverB, { latestRunCompletedAt: at(HOUR) }));
    yield* publish(runUpdated(driverB, HOUR));
    expect(commands).toEqual([launcherSnooze(inTwoDays)]);
  }),
);

it.effect.each([
  { name: "a time before the launch", doneBy: "2026-12-13T08:59:59.999Z", expected: [firstSnooze] },
  { name: "the time of the launch", doneBy: "2026-12-13T09:00:00.000Z", expected: [firstSnooze] },
  { name: "null", doneBy: null, expected: [firstSnooze] },
  { name: "a passed time just after the launch", doneBy: "2026-12-13T09:00:00.001Z", expected: [] },
])(
  "falls back to the quiet day only without a time after the launch: $name",
  ({ doneBy, expected }) =>
    Effect.gen(function* () {
      const { commands } = yield* launching({
        ...timedWorking,
        facts: [timedLaunch(driverA, doneBy)],
      });
      expect(commands).toEqual(expected);
    }),
);

it.effect.each([
  { name: "before", hours: 2, onStart: [], atDeadline: [launcherUnsnooze] },
  { name: "after", hours: 4, onStart: [launcherUnsnooze], atDeadline: [launcherUnsnooze] },
])("goes on with the stored deadline after a restart $name it", ({ hours, onStart, atDeadline }) =>
  Effect.gen(function* () {
    const first = yield* launching(timedWorking);
    expect(first.commands).toEqual([timedSnooze]);
    const { state, commands, publish } = yield* launching({
      facts: first.state.facts,
      drivers: [[driverA, driverShell(driverA, { latestRunCompletedAt: at(hours * HOUR) })]],
      launcherSnoozedUntil: first.state.launcherSnoozedUntil,
      launcherRuleSnoozedUntil: first.state.launcherRuleSnoozedUntil,
      startedAt: start + hours * HOUR,
    });
    expect(commands).toEqual(onStart);
    yield* TestClock.adjust(HOUR);
    state.drivers.set(driverA, driverShell(driverA, { latestRunCompletedAt: at(5 * HOUR) }));
    yield* publish(runUpdated(driverA, 5 * HOUR));
    expect(commands).toEqual(atDeadline);
  }),
);

it.effect.each([
  { name: "before the expected time", until: at(HOUR) },
  { name: "at the expected time", until: at(3 * HOUR) },
  { name: "after the expected time", until: at(2 * DAY) },
])("leaves a person's snooze that ends $name", ({ until }) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      ...timedWorking,
      launcherSnoozedUntil: until,
    });
    state.drivers.set(driverA, driverShell(driverA, { settledOverride: "settled" }));
    yield* publish(driverEnded(driverA, "thread.settled"));
    expect(commands).toEqual([]);
    expect(state.launcherSnoozedUntil).toEqual(until);
  }),
);

it.effect.each([
  { name: "wakes", lastSnoozeWakeAt: at(HOUR), launcherShell: {} },
  {
    name: "writes to",
    lastSnoozeWakeAt: null,
    launcherShell: { latestUserAuthoredMessageAt: at(HOUR) },
  },
])("keeps a launcher awake that a person $name before the expected time", ({ name: _, ...back }) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(timedWorking);
    yield* TestClock.adjust(HOUR);
    Object.assign(state, back, { launcherSnoozedUntil: null });
    yield* publish(runUpdated(launcher, HOUR));
    yield* publish(runUpdated(driverA, HOUR));
    yield* TestClock.adjust(3 * HOUR);
    expect(commands).toEqual([timedSnooze]);
  }),
);

it.effect.each<{ name: string; launcherShell: Partial<OrchestrationV2ThreadShell> }>([
  { name: "has an open question", launcherShell: { pendingRuntimeRequest: userQuestion } },
  {
    name: "has a question in the question list",
    launcherShell: {
      openQuestions: [
        {
          key: "81657b22af3ba842",
          summary: "Which list?",
          kind: "needs-your-call",
          firstAskedAt: at(),
        },
      ],
    },
  },
  { name: "has failed", launcherShell: { status: "failed" } },
  { name: "is running", launcherShell: { activeRunId: RunId.make("run:launcher") } },
])("sleeps until the expected time only once a launcher that $name is clear", ({ launcherShell }) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* makeHarness(timedWorking);
    state.launcherShell = launcherShell;
    yield* TestClock.adjust(0);
    expect(commands).toEqual([]);
    state.launcherShell = {};
    yield* publish(runUpdated(launcher, HOUR));
    expect(commands).toEqual([timedSnooze]);
  }),
);

it.effect("never snoozes the coordinator's own thread to an expected time", () =>
  Effect.gen(function* () {
    const { commands } = yield* launching({ ...timedWorking, coordinator: launcher });
    yield* TestClock.adjust(DAY);
    expect(commands).toEqual([]);
  }),
);

it.effect("does not let a settled timed driver push back the wake of an untimed one", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [launchFact(driverA), timedLaunch(driverB, inThreeHours)],
      drivers: [
        [driverA, driverShell(driverA, { latestRunCompletedAt: at(0) })],
        [driverB, driverShell(driverB)],
      ],
    });
    const quiet = [launcherSnooze(DateTime.formatIso(at(DAY)))];
    expect(commands).toEqual(quiet);
    yield* TestClock.adjust(2 * HOUR);
    state.drivers.set(
      driverB,
      driverShell(driverB, {
        latestRunCompletedAt: at(2 * HOUR),
        settledOverride: "settled",
        settledAt: at(2 * HOUR),
      }),
    );
    yield* publish(driverEnded(driverB, "thread.settled"));
    expect(commands).toEqual(quiet);
  }),
);

it.effect("does not let a driver that never started override another's expected time", () =>
  Effect.gen(function* () {
    const { commands } = yield* launching({
      facts: [timedLaunch(driverA, inThreeHours), launchFact(driverB)],
      drivers: [
        [driverA, driverShell(driverA)],
        [
          driverB,
          driverShell(driverB, {
            latestRunStartedAt: null,
            latestRunCompletedAt: at(0),
            status: "failed",
          }),
        ],
      ],
    });
    expect(commands).toEqual([timedSnooze]);
  }),
);

it.effect("counts a driver that started before a restart, though its newest run never did", () =>
  Effect.gen(function* () {
    const { commands } = yield* launching({
      facts: [timedLaunch(driverA, inThreeHours)],
      drivers: [[driverA, driverShell(driverA, { latestRunStartedAt: null, status: "failed" })]],
      startedBeforeRestart: [driverA],
    });
    expect(commands).toEqual([timedSnooze]);
  }),
);

const driverC = ThreadId.make("driver-c");
const timedAndUntimed = {
  facts: [timedLaunch(driverA, inThreeHours), launchFact(driverB)],
  drivers: [
    [driverA, driverShell(driverA)],
    [driverB, driverShell(driverB)],
  ],
} satisfies LauncherSetup;

it.effect.each<{ name: string; third: Partial<OrchestrationV2ThreadShell> }>([
  { name: "never started", third: { latestRunStartedAt: null, status: "failed" } },
  { name: "has ended", third: { settledOverride: "settled" } },
])("does not sleep longer for a driver that $name once the timed driver is settled", ({ third }) =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      facts: [...timedAndUntimed.facts, launchFact(driverC)],
      drivers: [
        ...timedAndUntimed.drivers,
        [driverC, driverShell(driverC, { latestRunCompletedAt: at(2 * HOUR), ...third })],
      ],
      startedAt: start + 2 * HOUR,
    });
    expect(commands).toEqual([firstSnooze]);
    state.drivers.set(driverA, driverShell(driverA, { settledOverride: "settled" }));
    yield* publish(driverEnded(driverA, "thread.settled"));
    expect(commands).toEqual([firstSnooze]);
  }),
);

it.effect("stays awake for a timed driver until it has started, also when a start fails", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({
      ...timedWorking,
      drivers: [[driverA, driverShell(driverA, { latestRunStartedAt: null, status: "preparing" })]],
    });
    expect(commands).toEqual([]);
    state.drivers.set(
      driverA,
      driverShell(driverA, { latestRunStartedAt: null, status: "failed" }),
    );
    yield* publish(runUpdated(driverA, 0));
    expect(commands).toEqual([]);
    state.drivers.set(driverA, driverShell(driverA));
    yield* publish(runUpdated(driverA, MINUTE));
    expect(commands).toEqual([timedSnooze]);
  }),
);

it.effect.each([
  { name: "under a day", quietSince: at(0), expected: [firstSnooze] },
  { name: "over a day", quietSince: at(-2 * DAY), expected: [] },
])("keeps a passed time as it is next to a driver quiet for $name", ({ quietSince, expected }) =>
  Effect.gen(function* () {
    const { commands } = yield* launching({
      facts: timedAndUntimed.facts,
      drivers: [
        [driverA, driverShell(driverA, { latestRunCompletedAt: at(3 * HOUR) })],
        [
          driverB,
          driverShell(driverB, {
            latestRunRequestedAt: quietSince,
            latestRunStartedAt: quietSince,
          }),
        ],
      ],
      startedAt: start + 4 * HOUR,
    });
    expect(commands).toEqual(expected);
  }),
);

it.effect("sleeps past the expected time while a driver without one is still working", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching(timedAndUntimed);
    yield* TestClock.adjust(2 * HOUR);
    state.drivers.set(driverB, driverShell(driverB, { latestRunCompletedAt: at(2 * HOUR) }));
    yield* publish(runUpdated(driverB, 2 * HOUR));
    const later = [firstSnooze, launcherSnooze("2026-12-14T12:00:00.000Z")];
    expect(commands).toEqual(later);
    yield* TestClock.adjust(DAY - 1);
    expect(commands).toEqual(later);
    yield* TestClock.adjust(1);
    expect(commands).toEqual([...later, launcherUnsnooze]);
  }),
);

it.effect("keeps a person's launcher listed while its driver works and after it ends", () =>
  Effect.gen(function* () {
    const { state, commands, publish } = yield* launching({ ...timedWorking, personsChat: true });
    expect(commands).toEqual([]);
    state.drivers.set(driverA, driverShell(driverA, { settledOverride: "settled" }));
    yield* publish(driverEnded(driverA, "thread.settled"));
    yield* TestClock.adjust(DAY);
    expect(commands).toEqual([]);
  }),
);

it.effect.each([
  { name: "wakes its own snooze on", ruleSet: true, sent: [launcherUnsnooze] },
  { name: "keeps a snooze set on purpose on", ruleSet: false, sent: [] },
])("$name a person's launcher when the server starts", ({ ruleSet, sent }) =>
  Effect.gen(function* () {
    const first = yield* launching(timedWorking);
    const until = first.state.launcherSnoozedUntil;
    const restarted = yield* launching({
      ...timedWorking,
      facts: first.state.facts,
      personsChat: true,
      launcherSnoozedUntil: until,
      launcherRuleSnoozedUntil: ruleSet ? until : null,
    });
    expect(restarted.commands).toEqual(sent);
  }),
);
