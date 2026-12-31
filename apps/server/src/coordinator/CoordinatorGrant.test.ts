// oxlint-disable effecttsgo/node-builtin-import -- Fixtures name paths under the OS temp directory with node:os and node:path.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type IsoDateTime,
} from "@t3tools/contracts/baseSchemas";
import {
  CreationId,
  GrantEntryId,
  type DispatchRunView,
  type GrantRequest,
  type OverseenReason,
} from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CoordinatorRegistry, layer as registryLayer } from "./CoordinatorRegistry.ts";
import { CoordinatorGrant, layer as grantLayer } from "./CoordinatorGrant.ts";
import { decodeAnswer, noLinkedEnvironments, OWN_ENVIRONMENT } from "./CoordinatorGrant.testkit.ts";

// Half past ten UTC is local midnight in no timezone, so a minute later is the same local day.
const MAIN_CHECKOUT = NodePath.join(NodeOS.tmpdir(), "coordinator-test-main-checkout");
const START = "2026-12-13T10:30:00.000Z";
const coordinator = ThreadId.make("thread:coordinator");
const launched = ThreadId.make("thread:launched");
const marked = ThreadId.make("thread:marked");
const LAUNCHED_BRANCH = "feature/launched";
const MARKED_BRANCH = "feature/marked";
const provider = ProviderInstanceId.make("claudeAgent");
const person = { kind: "person" } as const;
const thread = { kind: "thread", threadId: launched } as const;
const asCoordinator = { kind: "thread", threadId: coordinator } as const;
const asMarked = { kind: "thread", threadId: marked } as const;
const asStranger = { kind: "thread", threadId: ThreadId.make("thread:stranger") } as const;
const cannotDeleteWorktree = {
  allowed: false,
  reason: "still-yours",
  entryId: null,
  needsCallCard: false,
} as const;

const platform = ServerSettings.ServerSettingsService.layerTest().pipe(
  Layer.provideMerge(ServerConfig.layerTest(MAIN_CHECKOUT, { prefix: "coordinator-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

const infra = Layer.mergeAll(EventSink.layer, CoordinatorStore.layer, usageTestLayer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(platform),
);
const testLayer = grantLayer.pipe(
  Layer.provideMerge(registryLayer.pipe(Layer.provideMerge(infra))),
  Layer.provideMerge(noLinkedEnvironments),
);

interface CreationOptions {
  readonly createdBy?: "user" | "agent" | "system";
  readonly createdAt?: string;
  readonly archived?: boolean;
  readonly relationship?: "subagent" | "fork";
}

const threadCreated = (
  id: ThreadId,
  worktreePath: string | null,
  branch: string | null,
  subagentOf: ThreadId | null = null,
  options: CreationOptions = {},
) => {
  const now = DateTime.makeUnsafe(options.createdAt ?? START);
  const relationship = options.relationship ?? "subagent";
  return {
    type: "thread.created",
    id: EventId.make(`event:${id}:created`),
    threadId: id,
    occurredAt: now,
    payload: {
      createdBy: options.createdBy ?? "user",
      creationSource: "web",
      id,
      projectId: ProjectId.make("project:coordinator"),
      title: `Title of ${id}`,
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch,
      worktreePath,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: subagentOf,
        relationshipToParent: subagentOf === null ? null : relationship,
        rootThreadId: subagentOf ?? id,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: options.archived === true ? now : null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  } satisfies OrchestrationV2DomainEvent;
};

const subagentRun = (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
): OrchestrationV2DomainEvent => {
  const at = DateTime.makeUnsafe(START);
  const id = RunId.make(`run:${threadId}`);
  return {
    type: "run.created",
    id: EventId.make(`event:${id}:created`),
    threadId,
    runId: id,
    occurredAt: at,
    payload: {
      id,
      threadId,
      ordinal: 1,
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${id}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      queuePosition: null,
      requestedAt: at,
      startedAt: at,
      completedAt: status === "running" ? null : at,
      checkpointId: null,
      contextHandoffId: null,
    },
  };
};

/** Worktrees inside the managed directory, as a real thread's would be. */
const places = Effect.map(ServerConfig.ServerConfig, (config) => ({
  launchedWorktree: NodePath.join(config.worktreesDir, "rucode", "launched"),
  markedWorktree: NodePath.join(config.worktreesDir, "rucode", "marked"),
}));

const openRun = (dir: string): DispatchRunView => ({
  run: "r-test",
  part: "coord-core",
  initiative: null,
  wave: 1,
  dir,
  role: "wave-run",
  state: "open",
  phases: { total: 3, passed: 1, failed: 0 },
  lastRowAt: START,
  everySeconds: 60,
  outcome: null,
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
});

/** One thread the coordinator launched and one the person marked, each in its own worktree. */
const setup = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(START));
  const { launchedWorktree, markedWorktree } = yield* places;
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({
    events: [
      threadCreated(coordinator, null, null),
      threadCreated(launched, launchedWorktree, LAUNCHED_BRANCH),
      threadCreated(marked, markedWorktree, MARKED_BRANCH),
    ],
  });
  const registry = yield* CoordinatorRegistry;
  yield* registry.setCoordinatorThread(coordinator);
  const overseen = (
    threadId: ThreadId,
    reason: OverseenReason,
    createdBy: "person" | "coordinator",
  ) => registry.oversee({ threadId, reason, createdBy });
  yield* overseen(launched, "launched-by-coordinator", "coordinator");
  yield* overseen(marked, "marked-by-person", "person");
  return yield* CoordinatorGrant;
});

const merge = (repository: string): GrantRequest => ({
  action: "merge",
  repository,
  pullRequest: 7,
});
const restart: GrantRequest = { action: "restart-rucode" };
const deleting = (kind: "branch" | "worktree" | "folder", path: string): GrantRequest => ({
  action: "delete",
  target: { kind, path },
});

const entryFor = (grant: CoordinatorGrant["Service"], action: string) =>
  Effect.map(grant.entries, (entries) => entries.filter((entry) => entry.action === action));

describe("CoordinatorGrant seed", () => {
  it.effect("records the seeded entries with Biruk's words, dates and limits", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const entries = yield* grant.entries;

      assert.strictEqual(entries.length, 15);
      assert.strictEqual(entries.filter((entry) => entry.section === "without-asking").length, 9);
      assert.strictEqual(entries.filter((entry) => entry.section === "still-yours").length, 6);
      assert.isTrue(entries.every((entry) => entry.enabled && entry.retiredAt === null));
      assert.isTrue(entries.every((entry) => entry.usedToday === 0));

      const byAction = (action: string) => entries.find((entry) => entry.action === action)!;
      assert.deepStrictEqual(
        {
          words: byAction("merge").words,
          saidOn: byAction("merge").saidOn,
          limits: byAction("merge").limits,
        },
        {
          words:
            "Yes to: may the coordinators merge finished, reviewed work in all your own GitHub repositories?",
          saidOn: "2026-12-28",
          limits: { repositories: ["github.com/mayberuk/*"] },
        },
      );
      assert.deepStrictEqual(byAction("publish").limits, {
        repositories: ["github.com/mayberuk/cc-plugins", "github.com/mayberuk/rucode"],
      });
      assert.strictEqual(byAction("publish").saidOn, "2026-12-11");
      assert.deepStrictEqual(byAction("restart-rucode").limits, {
        requireIdle: "no-pending-wait-or-subagent",
      });
      assert.deepStrictEqual(
        byAction("restart-rucode").words,
        "restart the RuCode server when no run is mid-step",
      );
      assert.deepStrictEqual(byAction("raise-spend-ceiling").limits, { maxRaiseFraction: 0.25 });
      assert.deepStrictEqual(
        {
          saidOn: byAction("open-draft-pull-request").saidOn,
          words: byAction("open-draft-pull-request").words,
          limits: byAction("open-draft-pull-request").limits,
        },
        {
          saidOn: "2026-12-07",
          words: "allow PR/MR creation as long as its draft by default",
          limits: { repositories: ["github.com/mayberuk/*"] },
        },
      );
      assert.strictEqual(
        byAction("delete-own-creation").words,
        "the coordinator may delete what it or its own threads created (merged branches, finished worktrees, temporary folders) without asking; never anything of Biruk's own",
      );
      assert.strictEqual(
        byAction("secrets").words,
        "Still Biruk's: secrets, merges outside the grant, posts in his name, making anything public (a repository or page), spend beyond a quarter",
      );
      assert.strictEqual(
        byAction("edit-in-overseen-worktree").words,
        "code changes to an overseen run go through its owner as a directive",
      );
      assert.strictEqual(byAction("edit-in-overseen-worktree").section, "still-yours");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("never reseeds, even after every entry is retired or edited", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const before = yield* grant.entries;
      for (const entry of before) yield* grant.retire(person, entry.id);
      yield* grant.upsert(person, {
        id: before[0]!.id,
        section: before[0]!.section,
        action: before[0]!.action,
        label: "Edited",
        words: "edited words",
        saidOn: "2026-12-13",
        limits: {},
        enabled: true,
      });

      const context = yield* Layer.build(Layer.fresh(grantLayer));
      const second = Context.get(context, CoordinatorGrant);
      const after = yield* second.entries;

      assert.strictEqual(after.length, 15);
      assert.strictEqual(after.filter((entry) => entry.retiredAt === null).length, 1);
      assert.strictEqual(after.find((entry) => entry.id === before[0]!.id)?.words, "edited words");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("CoordinatorGrant merge scope stored before it covered every own repository", () => {
  const mergeId = GrantEntryId.make("grant_seed-01-merge");
  const firstEntry = {
    id: mergeId,
    section: "without-asking",
    action: "merge",
    label: "Merge dispatch and RuCode pull requests",
    words: "make it such that they are merged in without me… same thing for publishing",
    saidOn: "2026-12-11",
    limits: { repositories: ["github.com/mayberuk/cc-plugins", "github.com/mayberuk/rucode"] },
    enabled: true,
  } as const;
  const storeFirstEntry = Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const seededAt = "2026-12-12T09:00:00.000Z" as IsoDateTime;
    yield* store.putRecord({
      kind: "grant-entry",
      id: mergeId,
      status: "active",
      threadId: null,
      createdAt: seededAt,
      updatedAt: seededAt,
      body: { ...firstEntry, updatedAt: seededAt, retiredAt: null, usedToday: 0 },
    });
  });
  const restarted = Layer.build(Layer.fresh(grantLayer)).pipe(
    Effect.map((context) => Context.get(context, CoordinatorGrant)),
  );
  const mergeEntry = (grant: CoordinatorGrant["Service"]) =>
    grant.entries.pipe(Effect.map((all) => all.find((entry) => entry.id === mergeId)!));

  it.effect("widens an unedited entry once and leaves the rest of the grant alone", () =>
    Effect.gen(function* () {
      const before = yield* (yield* setup).entries;
      yield* storeFirstEntry;

      const grant = yield* restarted;
      assert.isTrue(
        (yield* grant.check(person, merge("github.com/mayberuk/airspace"), false)).allowed,
      );
      assert.deepStrictEqual((yield* mergeEntry(grant)).limits, {
        repositories: ["github.com/mayberuk/*"],
      });
      const others = (all: ReadonlyArray<{ readonly id: string }>) =>
        all.filter((entry) => entry.id !== mergeId);
      assert.deepStrictEqual(others(yield* grant.entries), others(before));

      yield* grant.upsert(person, firstEntry);
      assert.deepStrictEqual((yield* mergeEntry(yield* restarted)).limits, firstEntry.limits);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps an entry the person edited, switched off or retired", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      for (const edit of [
        { ...firstEntry, label: "My merges" },
        { ...firstEntry, enabled: false },
        { ...firstEntry, limits: { repositories: ["github.com/mayberuk/rucode"] } },
      ]) {
        yield* storeFirstEntry;
        const saved = yield* grant.upsert(person, edit);
        assert.deepStrictEqual(yield* mergeEntry(yield* restarted), saved);
      }

      yield* storeFirstEntry;
      yield* grant.retire(person, mergeId);
      const retired = yield* mergeEntry(yield* restarted);
      assert.isNotNull(retired.retiredAt);
      assert.deepStrictEqual(retired.limits, firstEntry.limits);
    }).pipe(Effect.provide(testLayer)),
  );
});

const OTHER_ENVIRONMENT = EnvironmentId.make("environment-other");
const restartOf = (environmentId: EnvironmentId): GrantRequest => ({
  action: "restart-rucode",
  environmentId,
});

const quiet = { cutOff: { blockers: [], unreadable: [] } };
type Answer = object | "unreachable" | "silent";

/** A grant whose one linked environment answers the restart status with `answer`. */
const linkedGrant = (answer: () => Answer) =>
  Effect.gen(function* () {
    const calls: Array<Record<string, unknown>> = [];
    const context = yield* Layer.build(Layer.fresh(grantLayer)).pipe(
      Effect.provideService(PeerMcpClient, {
        diagnose: () => Effect.die("unused"),
        call: (input) => {
          calls.push({
            environmentId: input.environmentId,
            tool: input.tool,
            arguments: input.arguments,
            limits: input.limits,
          });
          const given = input.environmentId === OTHER_ENVIRONMENT ? answer() : "unreachable";
          if (given === "silent") return Effect.never;
          if (given === "unreachable") {
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "no link" }),
            );
          }
          return decodeAnswer(input.success, given);
        },
      }),
    );
    return { grant: Context.get(context, CoordinatorGrant), calls };
  });

const busyHere = Effect.gen(function* () {
  yield* setup;
  const sink = yield* EventSink.EventSinkV2;
  const subagent = ThreadId.make("thread:subagent-running-here");
  yield* sink.write({
    events: [threadCreated(subagent, null, null, launched), subagentRun(subagent, "running")],
  });
});

describe("CoordinatorGrant restart of a linked environment", () => {
  it.effect("allows one with nothing to cut off while threads run here, and records it", () =>
    Effect.gen(function* () {
      yield* busyHere;
      const { grant, calls } = yield* linkedGrant(() => quiet);
      const store = yield* CoordinatorStore.CoordinatorStore;

      assert.isFalse((yield* grant.check(person, restart, false)).allowed);
      assert.isTrue((yield* grant.check(person, restartOf(OTHER_ENVIRONMENT), true)).allowed);

      assert.deepStrictEqual(calls, [
        {
          environmentId: OTHER_ENVIRONMENT,
          tool: "t3_environment_restart",
          arguments: { action: "status" },
          limits: { runtimeMode: "full-access", interactionMode: "default" },
        },
      ]);
      const uses = yield* store.listRecords({ kind: "grant-use", limit: 10 });
      assert.deepStrictEqual(
        uses.map((use) => use.body.environmentId),
        [OTHER_ENVIRONMENT],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses on anything short of an answer with both lists empty", () =>
    Effect.gen(function* () {
      yield* setup;
      let answer: Answer = {
        cutOff: { blockers: [{ kind: "turn", threadId: null, title: null }], unreadable: [] },
      };
      const { grant } = yield* linkedGrant(() => answer);
      const reason = (environmentId: EnvironmentId) =>
        Effect.map(
          grant.check(person, restartOf(environmentId), false),
          (result) => result.allowed === false && result.reason,
        );
      const refused = () =>
        Effect.map(reason(OTHER_ENVIRONMENT), (given) => assert.strictEqual(given, "not-idle"));

      yield* refused();
      answer = { cutOff: { blockers: [], unreadable: ["dispatch_parts"] } };
      yield* refused();
      // A server too old to report this, whatever else it says.
      answer = { state: "idle", waitingFor: [], unreadable: [] };
      yield* refused();
      answer = "unreachable";
      yield* refused();
      answer = quiet;
      assert.strictEqual(yield* reason(EnvironmentId.make("environment-unlinked")), "not-idle");
      answer = "silent";
      const waiting = yield* Effect.forkChild(reason(OTHER_ENVIRONMENT));
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(yield* Fiber.join(waiting), "not-idle");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("asks with the calling thread's own modes, never wider", () =>
    Effect.gen(function* () {
      yield* setup;
      const { grant, calls } = yield* linkedGrant(() => quiet);
      yield* grant.check(asCoordinator, restartOf(OTHER_ENVIRONMENT), false);
      yield* grant.check(asStranger, restartOf(OTHER_ENVIRONMENT), false);
      // The stranger thread does not exist, so it has no modes and nothing is asked for it.
      assert.deepStrictEqual(
        calls.map((call) => call.limits),
        [{ runtimeMode: "full-access", interactionMode: "default" }],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("treats this environment's own id as naming none", () =>
    Effect.gen(function* () {
      yield* busyHere;
      const { grant, calls } = yield* linkedGrant(() => quiet);
      assert.deepStrictEqual(
        yield* grant.check(person, restartOf(OWN_ENVIRONMENT), false),
        yield* grant.check(person, restart, false),
      );
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("CoordinatorGrant verdicts", () => {
  it.effect("allows a merge inside the grant and refuses one outside it with a call card", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const inside = yield* grant.check(person, merge("github.com/mayberuk/cc-plugins"), false);
      assert.deepStrictEqual(inside, {
        allowed: true,
        entryId: GrantEntryId.make("grant_seed-01-merge"),
      });

      const outside = yield* grant.check(person, merge("github.com/someone-else/repo"), false);
      assert.deepStrictEqual(outside, {
        allowed: false,
        reason: "outside-grant",
        entryId: null,
        needsCallCard: true,
        repositories: ["github.com/mayberuk/*"],
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("allows merging any github.com/mayberuk repository and no look-alike", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const allowed = (repository: string) =>
        grant
          .check(person, merge(repository), false)
          .pipe(Effect.map((verdict) => verdict.allowed));
      for (const repository of [
        "github.com/mayberuk/airspace",
        "mayberuk/airspace",
        "https://github.com/mayberuk/airspace.git",
      ]) {
        assert.isTrue(yield* allowed(repository), repository);
      }
      for (const repository of [
        "github.com/mayberuk-x/repo",
        "mayberuk-x/repo",
        "github.com/x-mayberuk/repo",
        "github.com/x/mayberuk",
        "x/mayberuk",
        "github.com/x/mayberuk/repo",
        "github.com/mayberuk/repo/extra",
        "github.com/mayberuk",
        "gitlab.com/mayberuk/airspace",
        "https://gitlab.com/mayberuk/airspace",
        "github.com.evil.com/mayberuk/airspace",
        "evil.com/github.com/mayberuk/airspace",
      ]) {
        assert.isFalse(yield* allowed(repository), repository);
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "allows a draft pull request on github.com/mayberuk and refuses upstream or ready ones",
    () =>
      Effect.gen(function* () {
        const grant = yield* setup;
        const open = (repository: string, draft: boolean): GrantRequest => ({
          action: "open-pull-request",
          repository,
          draft,
        });
        assert.deepStrictEqual(
          yield* grant.check(person, open("github.com/mayberuk/rucode", true), false),
          {
            allowed: true,
            entryId: GrantEntryId.make("grant_seed-08-draft-pull-requests"),
          },
        );
        assert.deepStrictEqual(
          yield* grant.check(person, open("github.com/pingdotgg/t3code", true), false),
          {
            allowed: false,
            reason: "outside-grant",
            entryId: null,
            needsCallCard: true,
            repositories: ["github.com/mayberuk/*"],
          },
        );
        const ready = yield* grant.check(person, open("github.com/mayberuk/rucode", false), false);
        assert.strictEqual(ready.allowed, false);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("allows deleting a ledger creation and refuses an unknown path with a call card", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const scratch = NodePath.join(NodeOS.tmpdir(), "coordinator-scratch");
      yield* grant.recordCreation(asCoordinator, { kind: "folder", path: scratch });

      assert.deepStrictEqual(yield* grant.check(person, deleting("folder", scratch), false), {
        allowed: true,
        entryId: GrantEntryId.make("grant_seed-09-delete-own"),
      });
      assert.deepStrictEqual(
        yield* grant.check(person, deleting("folder", "/home/biruk/documents"), false),
        {
          allowed: false,
          reason: "not-own-creation",
          entryId: GrantEntryId.make("grant_seed-09-delete-own"),
          needsCallCard: true,
        },
      );

      assert.isFalse(yield* grant.isOwnCreation({ kind: "worktree", path: scratch }));
      assert.strictEqual(
        (yield* grant.check(person, deleting("folder", `${scratch}/../../home/biruk`), false))
          .allowed,
        false,
      );
      assert.strictEqual(
        (yield* grant.check(person, deleting("folder", "   "), false)).allowed,
        false,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "owns the worktree and branch of a thread launched by the coordinator, not of other threads",
    () =>
      Effect.gen(function* () {
        const grant = yield* setup;
        const { launchedWorktree: LAUNCHED_WORKTREE, markedWorktree: MARKED_WORKTREE } =
          yield* places;
        const allowed = (request: GrantRequest) =>
          Effect.map(grant.check(person, request, false), (verdict) => verdict.allowed);

        assert.isTrue(yield* grant.isOwnCreation({ kind: "worktree", path: LAUNCHED_WORKTREE }));
        assert.isFalse(yield* grant.isOwnCreation({ kind: "worktree", path: MARKED_WORKTREE }));
        assert.isTrue(yield* allowed(deleting("branch", LAUNCHED_BRANCH)));
        assert.isFalse(yield* allowed(deleting("branch", MARKED_BRANCH)));
        assert.isFalse(yield* allowed(deleting("branch", LAUNCHED_WORKTREE)));
        assert.isFalse(yield* allowed(deleting("folder", LAUNCHED_WORKTREE)));
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("stops owning a launched thread's worktree once its link is released", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const { launchedWorktree: LAUNCHED_WORKTREE } = yield* places;
      const registry = yield* CoordinatorRegistry;
      yield* registry.release(launched);

      assert.isFalse(yield* grant.isOwnCreation({ kind: "worktree", path: LAUNCHED_WORKTREE }));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "deleting with record counts the use; completing the delete takes it off the ledger",
    () =>
      Effect.gen(function* () {
        const grant = yield* setup;
        yield* grant.recordCreation(asCoordinator, {
          kind: "branch",
          path: "tmp/coordinator-branch",
        });
        const request = deleting("branch", "tmp/coordinator-branch");

        assert.strictEqual((yield* grant.check(person, request, true)).allowed, true);
        assert.strictEqual((yield* entryFor(grant, "delete-own-creation"))[0]!.usedToday, 1);
        assert.strictEqual((yield* grant.check(person, request, false)).allowed, true);
        yield* grant.completeDeletion(asCoordinator, {
          kind: "branch",
          path: "tmp/coordinator-branch",
        });
        assert.strictEqual((yield* grant.check(person, request, false)).allowed, false);
        assert.isFalse(
          yield* grant.isOwnCreation({ kind: "branch", path: "tmp/coordinator-branch" }),
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("recording the same creation twice keeps one ledger entry", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const once = NodePath.join(NodeOS.tmpdir(), "once");
      const first = yield* grant.recordCreation(asCoordinator, {
        kind: "folder",
        path: `${once}/`,
      });
      const second = yield* grant.recordCreation(asCoordinator, { kind: "folder", path: once });
      assert.strictEqual(second.id, first.id);
      assert.strictEqual(first.path, once);
      assert.strictEqual(first.deletedAt, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "refuses file edits inside an overseen worktree and sends other paths to a call card",
    () =>
      Effect.gen(function* () {
        const grant = yield* setup;
        const { launchedWorktree: LAUNCHED_WORKTREE } = yield* places;
        const inside = yield* grant.check(
          person,
          { action: "edit-files", path: `${LAUNCHED_WORKTREE}/src/a.ts` },
          false,
        );
        assert.deepStrictEqual(inside, {
          allowed: false,
          reason: "still-yours",
          entryId: GrantEntryId.make("grant_seed-15-edit-overseen"),
          needsCallCard: false,
        });
        const outside = yield* grant.check(
          person,
          { action: "edit-files", path: "/work/elsewhere/a.ts" },
          false,
        );
        assert.deepStrictEqual(outside, {
          allowed: false,
          reason: "outside-grant",
          entryId: null,
          needsCallCard: true,
        });
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("no longer protects a worktree whose link was released", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const { markedWorktree: MARKED_WORKTREE } = yield* places;
      const registry = yield* CoordinatorRegistry;
      yield* registry.release(marked);
      const verdict = yield* grant.check(
        person,
        { action: "edit-files", path: `${MARKED_WORKTREE}/a.ts` },
        false,
      );
      assert.strictEqual(verdict.allowed === false && verdict.reason, "outside-grant");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("never grants making something public or a person-only decision", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      assert.deepStrictEqual(
        yield* grant.check(person, { action: "make-public", target: "a page" }, true),
        {
          allowed: false,
          reason: "still-yours",
          entryId: GrantEntryId.make("grant_seed-13-make-public"),
          needsCallCard: true,
        },
      );
      const secret = yield* grant.check(
        person,
        {
          action: "answer-dispatch-decision",
          dir: "/work",
          decisionId: "d-1",
          personOnly: "secret",
        },
        true,
      );
      assert.deepStrictEqual(secret, {
        allowed: false,
        reason: "person-only",
        entryId: GrantEntryId.make("grant_seed-10-secrets"),
        needsCallCard: true,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("raises a run's spend ceiling by up to a quarter in total and no more", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const raise = (currentUsd: number, newUsd: number, run = launched): GrantRequest => ({
        action: "raise-spend-ceiling",
        run,
        currentUsd,
        newUsd,
      });
      const allowed = (request: GrantRequest, record: boolean) =>
        Effect.map(grant.check(person, request, record), (verdict) => verdict.allowed);
      assert.isTrue(yield* allowed(raise(20, 25), false));
      assert.isFalse(yield* allowed(raise(20, 25.01), false));
      assert.isTrue(yield* allowed(raise(20, 23), true));
      yield* TestClock.adjust("1 minute");
      assert.isTrue(yield* allowed(raise(23, 24), true));
      yield* TestClock.adjust("1 minute");
      const over = yield* grant.check(person, raise(24, 26), false);
      assert.isTrue(!over.allowed && over.reason === "limit-exceeded" && over.agreedUsd === 20);
      assert.isTrue(yield* allowed(raise(24, 26, marked), false));
      const onLinkedMachine = ThreadId.make("mcp:launch:1f3a");
      assert.isTrue(yield* allowed(raise(20, 23, onLinkedMachine), true));
      yield* TestClock.adjust("1 minute");
      assert.isFalse(yield* allowed(raise(23, 26, onLinkedMachine), false));
      const renamed = yield* allowed(raise(24, 26, ThreadId.make("late-fees")), false).pipe(
        Effect.flip,
      );
      assert.include(renamed.message, "run is the driver's thread id");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("restarts RuCode only while no run is mid-step when the entry asks for that", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      assert.isTrue((yield* grant.check(person, restart, false)).allowed);

      const seeded = (yield* entryFor(grant, "restart-rucode"))[0]!;
      yield* grant.upsert(person, { ...seeded, limits: { requireIdle: "no-run-mid-step" } });
      yield* store.putDispatchRun({ pid: 41, openedAt: START, view: openRun("/work/run") });
      const busy = yield* grant.check(person, restart, false);
      assert.deepStrictEqual(busy, {
        allowed: false,
        reason: "not-idle",
        entryId: seeded.id,
        needsCallCard: false,
      });

      yield* store.putDispatchRun({
        pid: 41,
        openedAt: START,
        view: { ...openRun("/work/run"), state: "settled", outcome: "passed" },
      });
      assert.isTrue((yield* grant.check(person, restart, false)).allowed);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("allows a restart when the only subagent thread has finished its run", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const subagent = ThreadId.make("thread:subagent-finished");
      yield* sink.write({
        events: [threadCreated(subagent, null, null, launched), subagentRun(subagent, "completed")],
      });
      assert.deepStrictEqual(yield* projections.listActiveSubagentThreadIds(), [subagent]);

      assert.isTrue((yield* grant.check(person, restart, false)).allowed);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a restart while a subagent thread has an active run", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const sink = yield* EventSink.EventSinkV2;
      const subagent = ThreadId.make("thread:subagent-running");
      yield* sink.write({
        events: [threadCreated(subagent, null, null, launched), subagentRun(subagent, "running")],
      });

      const seeded = (yield* entryFor(grant, "restart-rucode"))[0]!;
      assert.deepStrictEqual(yield* grant.check(person, restart, false), {
        allowed: false,
        reason: "not-idle",
        entryId: seeded.id,
        needsCallCard: false,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a restart while an overseen thread waits on background work", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const registry = yield* CoordinatorRegistry;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* registry.start();
      assert.isTrue((yield* grant.check(person, restart, false)).allowed);

      yield* store.putFact({
        threadId: launched,
        factKey: "waitingOn",
        value: { kind: "background-work", label: "a build", since: START },
        source: "rucode-events",
        observedAt: START,
        budgetSeconds: null,
      });
      const verdict = yield* grant.check(person, restart, false);
      assert.strictEqual(verdict.allowed === false && verdict.reason, "not-idle");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("CoordinatorGrant uses", () => {
  it.effect("counts a use only for an allowed check that asks to record", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const used = Effect.map(grant.entries, (entries) =>
        Object.fromEntries(
          entries
            .filter((entry) => entry.usedToday > 0)
            .map((entry) => [entry.id, entry.usedToday]),
        ),
      );

      yield* grant.check(thread, merge("github.com/mayberuk/rucode"), false);
      assert.deepStrictEqual(yield* used, {});

      yield* grant.check(thread, merge("github.com/elsewhere/repo"), true);
      assert.deepStrictEqual(yield* used, {});

      yield* grant.check(thread, merge("github.com/mayberuk/rucode"), true);
      yield* grant.check(thread, merge("github.com/mayberuk/cc-plugins"), true);
      assert.deepStrictEqual(yield* used, { "grant_seed-01-merge": 2 });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("counts uses per local day", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      yield* grant.check(person, merge("github.com/mayberuk/rucode"), true);
      assert.strictEqual((yield* entryFor(grant, "merge"))[0]!.usedToday, 1);

      yield* TestClock.adjust("48 hours");
      assert.strictEqual((yield* entryFor(grant, "merge"))[0]!.usedToday, 0);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("CoordinatorGrant edits", () => {
  const input = {
    section: "without-asking",
    action: "merge",
    label: "Merge docs",
    words: "merge the docs repo",
    saidOn: "2026-12-13",
    limits: { repositories: ["github.com/someone-else/docs"] },
    enabled: true,
  } as const;

  it.effect(
    "refuses a thread caller editing or retiring a grant entry and leaves the grant alone",
    () =>
      Effect.gen(function* () {
        const grant = yield* setup;
        const before = yield* grant.entries;

        const upserted = yield* grant.upsert(thread, input).pipe(Effect.result);
        const retired = yield* grant.retire(thread, before[0]!.id).pipe(Effect.result);

        assert.isTrue(Result.isFailure(upserted));
        assert.isTrue(Result.isFailure(retired));
        if (Result.isFailure(upserted) && Result.isFailure(retired)) {
          assert.strictEqual(upserted.failure.reason, "grant_refused");
          assert.strictEqual(retired.failure.reason, "grant_refused");
        }
        assert.deepStrictEqual(yield* grant.entries, before);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets the person add, disable and retire entries, and the verdicts follow", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const docs = merge("github.com/someone-else/docs");
      assert.strictEqual((yield* grant.check(person, docs, false)).allowed, false);

      const added = yield* grant.upsert(person, input);
      assert.strictEqual(added.usedToday, 0);
      assert.strictEqual(added.retiredAt, null);
      assert.deepStrictEqual(yield* grant.check(person, docs, false), {
        allowed: true,
        entryId: added.id,
      });

      yield* grant.upsert(person, { ...input, id: added.id, enabled: false });
      const disabled = yield* grant.check(person, docs, false);
      assert.deepStrictEqual(disabled, {
        allowed: false,
        reason: "disabled",
        entryId: added.id,
        needsCallCard: true,
      });

      yield* grant.upsert(person, { ...input, id: added.id });
      yield* grant.retire(person, added.id);
      const retired = (yield* grant.entries).find((entry) => entry.id === added.id)!;
      assert.notStrictEqual(retired.retiredAt, null);
      assert.strictEqual((yield* grant.check(person, docs, false)).allowed, false);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails with not_found for an entry that does not exist", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const missing = GrantEntryId.make("grant_missing");
      const upserted = yield* grant.upsert(person, { ...input, id: missing }).pipe(Effect.result);
      const retired = yield* grant.retire(person, missing).pipe(Effect.result);
      assert.isTrue(Result.isFailure(upserted) && upserted.failure.reason === "not_found");
      assert.isTrue(Result.isFailure(retired) && retired.failure.reason === "not_found");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("CoordinatorGrant creation ledger", () => {
  const failureOf = <A>(effect: Effect.Effect<A, { readonly reason: string }>) =>
    Effect.map(Effect.result(effect), (result) =>
      Result.isFailure(result) ? result.failure.reason : "succeeded",
    );

  const ledger = Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    return yield* store.listRecords({ kind: "creation", limit: 100 });
  });

  it.effect("refuses a recorded creation that could make an unrelated path deletable", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const { markedWorktree: MARKED_WORKTREE } = yield* places;
      const home = yield* HostProcess.HomeDirectory;
      const fileSystem = yield* FileSystem.FileSystem;
      const scratch = yield* fileSystem.makeTempDirectoryScoped({ prefix: "coordinator-ledger-" });
      const escape = `${scratch}/escape`;
      yield* fileSystem.symlink("/usr", escape);

      const attacks: ReadonlyArray<readonly ["folder" | "worktree" | "branch", string]> = [
        ["folder", ""],
        ["folder", "   "],
        ["folder", "/"],
        ["folder", "~"],
        ["folder", "~/documents"],
        ["folder", "relative/path"],
        ["folder", home],
        ["folder", NodePath.dirname(home)],
        ["folder", MAIN_CHECKOUT],
        ["folder", NodePath.dirname(MAIN_CHECKOUT)],
        ["folder", NodeOS.tmpdir()],
        ["folder", `${scratch}/../../etc`],
        ["folder", `${scratch}/..`],
        ["folder", escape],
        ["folder", `${escape}/lib`],
        ["worktree", ""],
        ["worktree", "/"],
        ["worktree", MARKED_WORKTREE],
        ["worktree", MAIN_CHECKOUT],
        ["worktree", `${scratch}/not-a-managed-worktree`],
        ["branch", ""],
        ["branch", "/"],
        ["branch", ".."],
        ["branch", "../main"],
        ["branch", "--force"],
        ["branch", "main"],
        ["branch", "HEAD"],
      ];
      for (const [kind, path] of attacks) {
        const refused = yield* failureOf(grant.recordCreation(asCoordinator, { kind, path }));
        assert.strictEqual(
          refused,
          "grant_refused",
          `${kind} ${JSON.stringify(path)} was recorded`,
        );
        const verdict = yield* grant.check(person, deleting(kind, path), false);
        assert.isFalse(verdict.allowed, `${kind} ${JSON.stringify(path)} is deletable`);
      }
      assert.strictEqual((yield* ledger).length, 0);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("does not let a recorded empty path make deleting the root allowed", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      yield* grant.recordCreation(asStranger, { kind: "folder", path: "" }).pipe(Effect.ignore);
      yield* grant.recordCreation(asCoordinator, { kind: "folder", path: "" }).pipe(Effect.ignore);

      assert.deepStrictEqual(yield* grant.check(person, deleting("folder", "/"), false), {
        allowed: false,
        reason: "not-own-creation",
        entryId: GrantEntryId.make("grant_seed-09-delete-own"),
        needsCallCard: true,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("marks a creation deleted only when the delete is reported done", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const scratch = NodePath.join(NodeOS.tmpdir(), "coordinator-finished");
      yield* grant.recordCreation(asCoordinator, { kind: "folder", path: scratch });

      assert.isTrue((yield* grant.check(asCoordinator, deleting("folder", scratch), true)).allowed);
      assert.deepStrictEqual(
        (yield* ledger).map((record) => [record.status, record.body.deletedAt]),
        [["live", null]],
      );
      assert.isTrue((yield* grant.check(asCoordinator, deleting("folder", scratch), true)).allowed);

      assert.strictEqual(
        yield* failureOf(grant.completeDeletion(asStranger, { kind: "folder", path: scratch })),
        "grant_refused",
      );
      yield* grant.completeDeletion(asCoordinator, { kind: "folder", path: scratch });
      assert.deepStrictEqual(
        (yield* ledger).map((record) => [record.status, record.body.deletedAt]),
        [["deleted", START]],
      );
      assert.strictEqual(
        (yield* grant.check(asCoordinator, deleting("folder", scratch), true)).allowed,
        false,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("records worktree ownership without granting deletion", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const config = yield* ServerConfig.ServerConfig;
      const worktree = NodePath.join(config.worktreesDir, "rucode", "coordinator-made");

      const created = yield* grant.recordCreation(asCoordinator, {
        kind: "worktree",
        path: worktree,
      });

      assert.strictEqual(created.path, worktree);
      assert.deepStrictEqual(
        yield* grant.check(asCoordinator, deleting("worktree", worktree), true),
        cannotDeleteWorktree,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "refuses to record anything for a caller that is not the coordinator or its thread",
    () =>
      Effect.gen(function* () {
        const grant = yield* setup;
        const registry = yield* CoordinatorRegistry;
        const input = {
          kind: "folder",
          path: NodePath.join(NodeOS.tmpdir(), "ledger-caller"),
        } as const;

        assert.strictEqual(
          yield* failureOf(grant.recordCreation(asStranger, input)),
          "grant_refused",
        );
        assert.strictEqual(yield* failureOf(grant.recordCreation(person, input)), "grant_refused");
        assert.strictEqual((yield* ledger).length, 0);

        assert.strictEqual(
          yield* failureOf(grant.recordCreation(asMarked, input)),
          "grant_refused",
        );
        yield* registry.release(launched);
        assert.strictEqual(yield* failureOf(grant.recordCreation(thread, input)), "grant_refused");
        yield* registry.oversee({
          threadId: launched,
          reason: "launched-by-coordinator",
          createdBy: "coordinator",
        });

        const byOverseen = yield* grant.recordCreation(thread, input);
        const byCoordinator = yield* grant.recordCreation(asCoordinator, input);
        assert.strictEqual(byCoordinator.id, byOverseen.id);
        assert.strictEqual((yield* ledger).length, 1);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "stops trusting a ledger path once a symlink makes it lead out of the temporary directory",
    () =>
      Effect.gen(function* () {
        const grant = yield* setup;
        const fileSystem = yield* FileSystem.FileSystem;
        const scratch = yield* fileSystem.makeTempDirectoryScoped({ prefix: "coordinator-swap-" });
        const folder = `${scratch}/made`;
        yield* fileSystem.makeDirectory(folder);
        yield* grant.recordCreation(asCoordinator, { kind: "folder", path: folder });
        assert.isTrue(yield* grant.isOwnCreation({ kind: "folder", path: folder }));

        yield* fileSystem.remove(folder);
        yield* fileSystem.symlink("/usr", folder);

        assert.isFalse(yield* grant.isOwnCreation({ kind: "folder", path: folder }));
        assert.isFalse((yield* grant.check(person, deleting("folder", folder), false)).allowed);
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  const addThread = (id: ThreadId, worktreePath: string | null, branch: string | null) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events: [threadCreated(id, worktreePath, branch)] });
    });

  const notOwn = {
    allowed: false,
    reason: "not-own-creation",
    entryId: GrantEntryId.make("grant_seed-09-delete-own"),
    needsCallCard: true,
  } as const;

  it.effect("never owns a temporary folder that shares files with a person's thread", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const fileSystem = yield* FileSystem.FileSystem;
      const scratch = yield* fileSystem.makeTempDirectoryScoped({ prefix: "coordinator-used-" });
      const checkout = NodePath.join(scratch, "checkout");
      const inside = NodePath.join(checkout, "src");
      const beside = NodePath.join(scratch, "checkout-notes");
      const shared = [scratch, checkout, inside];
      for (const path of [...shared, beside])
        yield* grant.recordCreation(asCoordinator, { kind: "folder", path });

      yield* addThread(ThreadId.make("thread:in-temp"), checkout, null);

      for (const path of shared) {
        assert.isFalse(yield* grant.isOwnCreation({ kind: "folder", path }), path);
        assert.strictEqual(
          yield* failureOf(grant.recordCreation(asCoordinator, { kind: "folder", path })),
          "grant_refused",
          path,
        );
      }
      assert.isTrue(yield* grant.isOwnCreation({ kind: "folder", path: beside }));
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("refuses to record the branch of a thread the coordinator did not launch", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const registry = yield* CoordinatorRegistry;
      const plain = ThreadId.make("thread:plain");
      yield* addThread(plain, null, "feature/plain");

      for (const caller of [asCoordinator, asMarked, thread]) {
        for (const branch of [MARKED_BRANCH, "feature/plain"]) {
          assert.strictEqual(
            yield* failureOf(grant.recordCreation(caller, { kind: "branch", path: branch })),
            "grant_refused",
            `${branch} recorded for ${caller.threadId}`,
          );
        }
      }
      assert.strictEqual((yield* ledger).length, 0);
      assert.deepStrictEqual(
        yield* grant.check(person, deleting("branch", MARKED_BRANCH), true),
        notOwn,
      );
      assert.isFalse(yield* grant.isOwnCreation({ kind: "branch", path: MARKED_BRANCH }));

      yield* registry.oversee({ threadId: plain, reason: "marked-by-person", createdBy: "person" });
      assert.strictEqual(
        yield* failureOf(
          grant.recordCreation(asCoordinator, { kind: "branch", path: "feature/plain" }),
        ),
        "grant_refused",
      );
      const own = yield* grant.recordCreation(asCoordinator, {
        kind: "branch",
        path: LAUNCHED_BRANCH,
      });
      assert.strictEqual(own.path, LAUNCHED_BRANCH);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses to record a managed-directory worktree of a thread it did not launch", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const { launchedWorktree, markedWorktree } = yield* places;
      const plain = ThreadId.make("thread:plain");
      const plainWorktree = NodePath.join(config.worktreesDir, "rucode", "plain");
      yield* addThread(plain, plainWorktree, null);
      yield* fileSystem.makeDirectory(markedWorktree, { recursive: true });
      const alias = NodePath.join(config.worktreesDir, "rucode", "alias");
      yield* fileSystem.symlink(markedWorktree, alias);

      for (const path of [markedWorktree, plainWorktree, `${markedWorktree}/`, alias]) {
        for (const caller of [asCoordinator, asMarked]) {
          assert.strictEqual(
            yield* failureOf(grant.recordCreation(caller, { kind: "worktree", path })),
            "grant_refused",
            `${path} recorded for ${caller.threadId}`,
          );
        }
      }
      assert.strictEqual((yield* ledger).length, 0);
      assert.deepStrictEqual(
        yield* grant.check(person, deleting("worktree", markedWorktree), true),
        cannotDeleteWorktree,
      );
      assert.isFalse(yield* grant.isOwnCreation({ kind: "worktree", path: alias }));

      const own = yield* grant.recordCreation(thread, { kind: "worktree", path: launchedWorktree });
      assert.strictEqual(own.path, launchedWorktree);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("refuses a record from a dispatch thread, which is the person's own", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const registry = yield* CoordinatorRegistry;
      const scratch = NodePath.join(NodeOS.tmpdir(), "dispatch-caller");
      const reasons = ["dispatch-driver", "dispatch-planner", "dispatch-pair"] as const;
      for (const reason of reasons) {
        const id = ThreadId.make(`thread:${reason}`);
        yield* addThread(id, null, null);
        yield* registry.oversee({ threadId: id, reason, createdBy: "person" });
        assert.strictEqual(
          yield* failureOf(
            grant.recordCreation(
              { kind: "thread", threadId: id },
              { kind: "folder", path: scratch },
            ),
          ),
          "grant_refused",
          reason,
        );
        assert.strictEqual(
          yield* failureOf(
            grant.completeDeletion(
              { kind: "thread", threadId: id },
              { kind: "folder", path: scratch },
            ),
          ),
          "grant_refused",
          reason,
        );
      }
      assert.strictEqual((yield* ledger).length, 0);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets an evidence helper record what it made", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const registry = yield* CoordinatorRegistry;
      const helper = ThreadId.make("thread:helper");
      yield* addThread(helper, null, null);
      yield* registry.oversee({
        threadId: helper,
        reason: "evidence-helper",
        createdBy: "coordinator",
      });
      const scratch = NodePath.join(NodeOS.tmpdir(), "helper-scratch");

      const made = yield* grant.recordCreation(
        { kind: "thread", threadId: helper },
        { kind: "folder", path: scratch },
      );

      assert.strictEqual(made.path, scratch);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("never owns the worktree or branch of a thread it launched on its own", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const registry = yield* CoordinatorRegistry;
      const config = yield* ServerConfig.ServerConfig;
      const sink = yield* EventSink.EventSinkV2;
      const id = ThreadId.make("thread:alone");
      const folder = (name: string) => NodePath.join(config.worktreesDir, "rucode", name);
      const created = threadCreated(id, folder("alone"), "feature/alone", null, {
        createdBy: "agent",
      });
      const payload = { ...created.payload, launchedFrom: { threadId: coordinator } };
      const targets = [
        { kind: "worktree", path: folder("alone") },
        { kind: "branch", path: "feature/alone" },
      ] as const;
      const notOwned = Effect.fnUntraced(function* (step: string) {
        for (const target of targets)
          assert.isFalse(yield* grant.isOwnCreation(target), `${step}: ${target.kind}`);
      });
      const notRecordable = Effect.fnUntraced(function* (step: string) {
        for (const target of targets)
          assert.strictEqual(
            yield* failureOf(grant.recordCreation(asCoordinator, target)),
            "grant_refused",
            `${step}: ${target.kind}`,
          );
      });

      yield* sink.write({ events: [{ ...created, payload }] });
      yield* registry.oversee({
        threadId: id,
        reason: "launched-by-coordinator",
        createdBy: "coordinator",
      });
      yield* notOwned("launched");
      yield* notRecordable("launched");

      yield* sink.write({
        events: [
          {
            ...created,
            type: "thread.metadata-updated",
            id: EventId.make(`event:${id}:move`),
            payload: { ...payload, branch: "feature/other", worktreePath: folder("other") },
          },
        ],
      });
      yield* notOwned("moved away");

      yield* sink.write({
        events: [
          threadCreated(ThreadId.make("thread:helper"), folder("alone"), "feature/alone", id, {
            createdBy: "agent",
          }),
        ],
      });
      yield* notRecordable("its helper stays");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("never owns a protected branch or an unmanaged worktree, even on a launched link", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const registry = yield* CoordinatorRegistry;
      const home = yield* HostProcess.HomeDirectory;
      const config = yield* ServerConfig.ServerConfig;
      const onMain = ThreadId.make("thread:on-main");
      const outside = ThreadId.make("thread:outside");
      const inHome = ThreadId.make("thread:in-home");
      yield* addThread(onMain, NodePath.join(config.worktreesDir, "rucode", "on-main"), "main");
      yield* addThread(outside, "/work/unmanaged", "feature/unmanaged");
      yield* addThread(inHome, home, null);
      for (const threadId of [onMain, outside, inHome]) {
        yield* registry.oversee({
          threadId,
          reason: "launched-by-coordinator",
          createdBy: "coordinator",
        });
      }

      for (const target of [
        { kind: "branch", path: "main" },
        { kind: "worktree", path: "/work/unmanaged" },
        { kind: "worktree", path: home },
      ] as const) {
        assert.isFalse(yield* grant.isOwnCreation(target), `${target.kind} ${target.path}`);
        assert.deepStrictEqual(
          yield* grant.check(person, { action: "delete", target }, false),
          target.kind === "worktree" ? cannotDeleteWorktree : notOwn,
        );
      }
      assert.isTrue(yield* grant.isOwnCreation({ kind: "branch", path: "feature/unmanaged" }));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "keeps a person's thread out of the own creations when the coordinator oversees it",
    () =>
      Effect.gen(function* () {
        const grant = yield* setup;
        const { markedWorktree: MARKED_WORKTREE } = yield* places;
        const registry = yield* CoordinatorRegistry;

        const retry = yield* failureOf(
          registry.oversee({
            threadId: marked,
            reason: "launched-by-coordinator",
            createdBy: "coordinator",
          }),
        );

        assert.strictEqual(retry, "grant_refused");
        assert.strictEqual((yield* registry.record(marked)).link.reason, "marked-by-person");
        assert.isFalse(yield* grant.isOwnCreation({ kind: "worktree", path: MARKED_WORKTREE }));
        assert.isFalse(yield* grant.isOwnCreation({ kind: "branch", path: MARKED_BRANCH }));
        assert.isFalse(
          (yield* grant.check(person, deleting("worktree", MARKED_WORKTREE), true)).allowed,
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("stops owning a recorded branch once the person takes the thread over", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const registry = yield* CoordinatorRegistry;
      const target = { kind: "branch", path: LAUNCHED_BRANCH } as const;
      yield* grant.recordCreation(thread, target);
      assert.isTrue(yield* grant.isOwnCreation(target));

      yield* registry.release(launched);
      yield* registry.oversee({
        threadId: launched,
        reason: "marked-by-person",
        createdBy: "person",
      });

      assert.isFalse(yield* grant.isOwnCreation(target));
      assert.deepStrictEqual(
        yield* grant.check(person, { action: "delete", target }, true),
        notOwn,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("stops owning a recorded worktree once a person's thread opens it", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const { launchedWorktree } = yield* places;
      const target = { kind: "worktree", path: launchedWorktree } as const;
      yield* grant.recordCreation(thread, target);
      assert.isTrue(yield* grant.isOwnCreation(target));

      yield* addThread(ThreadId.make("thread:later"), launchedWorktree, null);

      assert.isFalse(yield* grant.isOwnCreation(target));
      assert.deepStrictEqual(
        yield* grant.check(person, { action: "delete", target }, true),
        cannotDeleteWorktree,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a branch spelled so that it reaches a protected or marked ref", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const spellings = [
        "refs/heads/main",
        "heads/main",
        "refs/heads/feature/marked",
        "remotes/origin/main",
        "Refs/Heads/Main",
        "Main",
        "MAIN",
        "Feature/Marked",
      ];
      for (const path of spellings) {
        assert.strictEqual(
          yield* failureOf(grant.recordCreation(asCoordinator, { kind: "branch", path })),
          "grant_refused",
          path,
        );
        yield* store.putRecord({
          kind: "creation",
          id: `made_${path}`,
          status: "live",
          threadId: null,
          createdAt: START,
          updatedAt: START,
          body: {
            id: CreationId.make(`made_${path}`),
            kind: "branch",
            path,
            threadId: null,
            createdAt: START,
            deletedAt: null,
          },
        });
        assert.isFalse(yield* grant.isOwnCreation({ kind: "branch", path }), path);
        assert.deepStrictEqual(
          yield* grant.check(person, deleting("branch", path), false),
          notOwn,
          path,
        );
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a branch whose spelling is not a plain branch name", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      for (const path of ["feature/launched@{1}", "feature/@{upstream}", "-feature", "feature x"]) {
        assert.strictEqual(
          yield* failureOf(grant.recordCreation(asCoordinator, { kind: "branch", path })),
          "grant_refused",
          path,
        );
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("accepts a record made before the ingest has linked the thread it launched", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const registry = yield* CoordinatorRegistry;
      const sink = yield* EventSink.EventSinkV2;
      const { launchedWorktree } = yield* places;
      const fresh = ThreadId.make("thread:fresh");
      const freshWorktree = NodePath.join(NodePath.dirname(launchedWorktree), "fresh");
      yield* sink.write({
        events: [
          threadCreated(fresh, freshWorktree, "feature/fresh", coordinator, {
            createdBy: "agent",
          }),
        ],
      });

      const branch = yield* grant.recordCreation(asCoordinator, {
        kind: "branch",
        path: "feature/fresh",
      });
      const worktree = yield* grant.recordCreation(asCoordinator, {
        kind: "worktree",
        path: freshWorktree,
      });
      assert.strictEqual(branch.path, "feature/fresh");
      assert.strictEqual(worktree.path, freshWorktree);
      assert.isTrue(yield* grant.isOwnCreation({ kind: "branch", path: "feature/fresh" }));

      yield* registry.oversee({
        threadId: fresh,
        reason: "launched-by-coordinator",
        createdBy: "coordinator",
      });
      yield* registry.release(fresh);
      assert.isFalse(yield* grant.isOwnCreation({ kind: "branch", path: "feature/fresh" }));
      assert.isFalse(yield* grant.isOwnCreation({ kind: "worktree", path: freshWorktree }));
    }).pipe(Effect.provide(testLayer)),
  );

  const refusesPersonShell = (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
    branch: string,
    worktree: string,
  ) =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events });
      for (const target of [
        { kind: "branch", path: branch },
        { kind: "worktree", path: worktree },
      ] as const) {
        assert.strictEqual(
          yield* failureOf(grant.recordCreation(asCoordinator, target)),
          "grant_refused",
          target.kind,
        );
        yield* store.putRecord({
          kind: "creation",
          id: `made_${target.kind}`,
          status: "live",
          threadId: null,
          createdAt: START,
          updatedAt: START,
          body: {
            id: CreationId.make(`made_${target.kind}`),
            kind: target.kind,
            path: target.path,
            threadId: null,
            createdAt: START,
            deletedAt: null,
          },
        });
        assert.isFalse(yield* grant.isOwnCreation(target), target.kind);
        assert.deepStrictEqual(
          yield* grant.check(person, deleting(target.kind, target.path), false),
          target.kind === "worktree" ? cannotDeleteWorktree : notOwn,
          target.kind,
        );
      }
    });

  it.effect("keeps an archived child of a thread that predates the coordinator out of reach", () =>
    Effect.gen(function* () {
      const { launchedWorktree } = yield* places;
      const worktree = NodePath.join(NodePath.dirname(launchedWorktree), "old-child");
      yield* refusesPersonShell(
        [
          threadCreated(
            ThreadId.make("thread:old-child"),
            worktree,
            "feature/old-child",
            coordinator,
            {
              createdBy: "agent",
              createdAt: "2026-12-12T08:00:00.000Z",
              archived: true,
            },
          ),
        ],
        "feature/old-child",
        worktree,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps the person's own fork of a launched thread out of reach", () =>
    Effect.gen(function* () {
      const { launchedWorktree } = yield* places;
      const worktree = NodePath.join(NodePath.dirname(launchedWorktree), "my-fork");
      yield* refusesPersonShell(
        [
          threadCreated(ThreadId.make("thread:my-fork"), worktree, "feature/my-fork", launched, {
            createdBy: "user",
            relationship: "fork",
          }),
        ],
        "feature/my-fork",
        worktree,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps an agent-made fork of a launched thread out of reach", () =>
    Effect.gen(function* () {
      const { launchedWorktree } = yield* places;
      const worktree = NodePath.join(NodePath.dirname(launchedWorktree), "agent-fork");
      yield* refusesPersonShell(
        [
          threadCreated(
            ThreadId.make("thread:agent-fork"),
            worktree,
            "feature/agent-fork",
            launched,
            {
              createdBy: "agent",
              createdAt: "2026-12-13T10:31:00.000Z",
              relationship: "fork",
            },
          ),
        ],
        "feature/agent-fork",
        worktree,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("still owns a subagent of a launched thread created after the coordinator", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const sink = yield* EventSink.EventSinkV2;
      const { launchedWorktree } = yield* places;
      const worktree = NodePath.join(NodePath.dirname(launchedWorktree), "grandchild");
      yield* sink.write({
        events: [
          threadCreated(
            ThreadId.make("thread:grandchild"),
            worktree,
            "feature/grandchild",
            launched,
            {
              createdBy: "agent",
              createdAt: "2026-12-13T10:31:00.000Z",
            },
          ),
        ],
      });
      assert.strictEqual(
        (yield* grant.recordCreation(asCoordinator, { kind: "branch", path: "feature/grandchild" }))
          .path,
        "feature/grandchild",
      );
      assert.strictEqual(
        (yield* grant.recordCreation(asCoordinator, { kind: "worktree", path: worktree })).path,
        worktree,
      );
      assert.isTrue(yield* grant.isOwnCreation({ kind: "worktree", path: worktree }));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("still owns a child the coordinator launched after it became coordinator", () =>
    Effect.gen(function* () {
      const grant = yield* setup;
      const sink = yield* EventSink.EventSinkV2;
      const { launchedWorktree } = yield* places;
      const worktree = NodePath.join(NodePath.dirname(launchedWorktree), "new-child");
      yield* sink.write({
        events: [
          threadCreated(
            ThreadId.make("thread:new-child"),
            worktree,
            "feature/new-child",
            coordinator,
            {
              createdBy: "agent",
              createdAt: "2026-12-13T10:31:00.000Z",
            },
          ),
        ],
      });
      assert.strictEqual(
        (yield* grant.recordCreation(asCoordinator, { kind: "branch", path: "feature/new-child" }))
          .path,
        "feature/new-child",
      );
      assert.strictEqual(
        (yield* grant.recordCreation(asCoordinator, { kind: "worktree", path: worktree })).path,
        worktree,
      );
      assert.isTrue(yield* grant.isOwnCreation({ kind: "worktree", path: worktree }));
    }).pipe(Effect.provide(testLayer)),
  );
});
