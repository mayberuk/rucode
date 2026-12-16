import { expect, it } from "@effect/vitest";
import {
  CoordinatorError,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type CoordinatorPullRequest,
  type Hold,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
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

const makeHarness = (restored?: {
  hold: Hold | null;
  snoozedUntil: DateTime.Utc | null;
  pullRequests: CoordinatorPullRequest[];
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start);
    const changes = yield* PubSub.unbounded<Registry.RegistryChange>();
    const commands: OrchestrationV2ServerCommand[] = [];
    let uuid = 0;
    const state = {
      coordinator,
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
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: (id) => {
          expect(id).toBe(worker);
          return Effect.succeed(
            state.missing ? null : { ...thread, snoozedUntil: state.snoozedUntil },
          );
        },
        getSettlementCandidates: (id) => {
          expect(id).toBe(worker);
          return Effect.succeed(state.candidate === null ? [] : [state.candidate]);
        },
      }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.sync(() => state.settings),
      }),
      Layer.mock(TerminalManager.TerminalManager)({
        hasActiveSubprocess: (input) => {
          expect(input).toEqual({ threadId: worker });
          return Effect.succeed(state.subprocess);
        },
      }),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(++uuid)),
      ),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        dispatch: (command) =>
          Effect.gen(function* () {
            expect(command).toMatchObject({ threadId: worker });
            commands.push(command);
            if (state.failDispatch)
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
              });
            if (command.type === "thread.snooze")
              state.snoozedUntil = DateTime.makeUnsafe(command.snoozedUntil);
            if (command.type === "thread.unsnooze") state.snoozedUntil = null;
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
    return { state, commands, change, merge, holder };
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
