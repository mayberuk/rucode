import { CoordinatorThread } from "./IdleCompaction.ts";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  EventId,
  RuntimeRequestId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitManagerError } from "@t3tools/contracts/git";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ContractServerSettings,
} from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { isIdleSettlementCommandId } from "./idleSettlement.ts";
import { SettlementHolds } from "./SettlementHolds.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const upper = {
      ...link,
      number: 43,
      url: "https://example.test/owner/repository/pull/43",
      snapshot: {
        ...link.snapshot!,
        baseBranch: "feature",
        headBranch: "follow-up",
        mergedAt: DateTime.formatIso(at(-500)),
      },
    };
    const optedOut = {
      ...thread,
      pullRequests: [link, upper],
      settleOnMerge: { "example.test/owner/repository#42": false },
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: optedOut }),
    ).toBeNull();

    const requested = { ...thread, settleOnMerge: { "example.test/owner/repository#42": true } };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: requested }),
    ).toEqual(thread.latestRunCompletedAt);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: requested,
        autoSettleOnMerge: false,
      }),
    ).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = {
      ...thread,
      branch: "review/pr-42",
      worktreePath: "/reviews/pr-42",
      branchPullRequest: null,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    const open = { ...persistedLink("open", at(-60_000)), number: 43 };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review, open] },
      }),
    ).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("settles an idle thread whose link was never synced only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });

  const MINUTE_MS = 60 * 1_000;
  const HOUR_MS = 60 * MINUTE_MS;

  it.each([
    {
      name: "agent thread 9 minutes after the merge",
      createdBy: "agent",
      activity: { latestUserMessageAt: at(-HOUR_MS) },
      mergedAt: at(-9 * MINUTE_MS),
      expected: null,
    },
    {
      name: "agent thread 10 minutes after the merge",
      createdBy: "agent",
      activity: { latestUserMessageAt: at(-HOUR_MS) },
      mergedAt: at(-10 * MINUTE_MS),
      expected: at(-HOUR_MS),
    },
    {
      name: "agent thread whose run ended 9 minutes ago, after the merge",
      createdBy: "agent",
      activity: { latestRunCompletedAt: at(-9 * MINUTE_MS) },
      mergedAt: at(-30 * MINUTE_MS),
      expected: null,
    },
    {
      name: "agent thread whose run ended 10 minutes ago, after the merge",
      createdBy: "agent",
      activity: { latestRunCompletedAt: at(-10 * MINUTE_MS) },
      mergedAt: at(-30 * MINUTE_MS),
      expected: at(-10 * MINUTE_MS),
    },
    {
      name: "person's thread right after the merge",
      createdBy: "user",
      activity: { latestUserMessageAt: at(-HOUR_MS) },
      mergedAt: at(-1),
      expected: at(-HOUR_MS),
    },
    {
      name: "agent thread 9 minutes after a second pull request closed",
      createdBy: "agent",
      activity: { latestUserMessageAt: at(-HOUR_MS) },
      mergedAt: at(-30 * MINUTE_MS),
      closedAt: at(-9 * MINUTE_MS),
      expected: null,
    },
    {
      name: "agent thread 10 minutes after a second pull request closed",
      createdBy: "agent",
      activity: { latestUserMessageAt: at(-HOUR_MS) },
      mergedAt: at(-30 * MINUTE_MS),
      closedAt: at(-10 * MINUTE_MS),
      expected: at(-HOUR_MS),
    },
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly createdBy: "agent" | "user";
    readonly activity: Partial<SettlementShell>;
    readonly mergedAt: DateTime.Utc;
    readonly closedAt?: DateTime.Utc;
    readonly expected: DateTime.Utc | null;
  }>)("merged pull request: $name", ({ createdBy, activity, mergedAt, closedAt, expected }) => {
    const link = (number: number, state: "merged" | "closed", terminalAt: DateTime.Utc) => {
      const open = persistedLink("open", at(-HOUR_MS));
      const iso = DateTime.formatIso(terminalAt);
      return {
        ...open,
        number,
        url: `https://example.test/owner/repository/pull/${number}`,
        snapshot: {
          ...open.snapshot!,
          state,
          ...(state === "merged" ? { mergedAt: iso } : { closedAt: iso }),
        },
      };
    };
    const links = closedAt ? [link(1, "merged", mergedAt), link(2, "closed", closedAt)] : [];
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: shell({ createdBy, ...activity, pullRequests: links }),
        pullRequest: closedAt ? null : { state: "merged", mergedAt: DateTime.formatIso(mergedAt) },
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: true,
      }),
    ).toEqual(expected);
  });

  it.each([
    { name: "agent thread idle 24 hours", createdBy: "agent", days: 7, expected: true },
    {
      name: "agent thread idle 24 hours, day rule off",
      createdBy: "agent",
      days: null,
      expected: true,
    },
    {
      name: "agent thread idle 23 hours",
      createdBy: "agent",
      days: 7,
      idleMs: 23 * HOUR_MS,
      expected: false,
    },
    {
      name: "pinned agent thread idle 24 hours",
      createdBy: "agent",
      days: 7,
      overrides: { pinnedAt: at(-DAY_MS) },
      expected: false,
    },
    {
      name: "agent thread idle 24 hours waiting on a request",
      createdBy: "agent",
      days: 7,
      overrides: {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("question"),
          kind: "user_input",
          createdAt: at(-DAY_MS),
        },
      },
      expected: false,
    },
    {
      name: "agent thread idle 24 hours that may have asked a question",
      createdBy: "agent",
      days: 7,
      overrides: { possibleQuestionAt: at(-DAY_MS) },
      expected: false,
    },
    { name: "person's thread idle 24 hours", createdBy: "user", days: 7, expected: false },
    {
      name: "person's thread idle 24 hours, day rule at 1",
      createdBy: "user",
      days: 1,
      expected: false,
    },
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly createdBy: "agent" | "user";
    readonly days: number | null;
    readonly idleMs?: number;
    readonly overrides?: Partial<SettlementShell>;
    readonly expected: boolean;
  }>)("idle rule: $name", ({ createdBy, days, idleMs = DAY_MS, overrides, expected }) => {
    const endedAt = at(-idleMs);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: shell({
          createdBy,
          latestUserMessageAt: at(-idleMs - HOUR_MS),
          latestRunId: RunId.make("run-1"),
          latestRunRequestedAt: at(-idleMs - HOUR_MS),
          latestRunStartedAt: at(-idleMs - HOUR_MS),
          latestRunCompletedAt: endedAt,
          ...overrides,
        }),
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: days,
        autoSettleOnMerge: true,
      }),
    ).toEqual(expected ? endedAt : null);
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");

type AutoSettleCommand = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

function makeProject(
  id: ProjectId = PROJECT_ID,
  workspaceRoot = "/workspace/project",
): OrchestrationProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: NOW,
  };
}

function makeThread(id: string, overrides: Partial<SettlementShell> = {}): SettlementShell {
  return shell({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    ...overrides,
  });
}

type SettlementSnapshot = Omit<OrchestrationV2ShellSnapshot, "threads"> & {
  readonly threads: ReadonlyArray<SettlementShell>;
};

function makeSnapshot(
  threads: ReadonlyArray<SettlementShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [makeProject()],
): SettlementSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects,
    threads,
    archivedThreads: [],
  };
}

function makePullRequestSummary(input: {
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt?: string;
}): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: input.projectId,
    repository: input.repository,
    number: input.number,
    title: "Pull request",
    url: `https://example.test/${input.repository}/pull/${input.number}`,
    state: input.state,
    headBranch: "feature",
    baseBranch: "main",
    updatedAt: input.updatedAt ?? NOW,
  };
}

function makeBranchPullRequest(state: "open" | "closed" | "merged") {
  return {
    number: 42,
    title: "Pull request",
    url: "https://example.test/owner/repository/pull/42",
    baseRef: "main",
    headRef: "feature",
    state,
    repositoryKey: "example.test/owner/repository",
    updatedAt: NOW,
    closedAt: state === "closed" ? NOW : null,
    mergedAt: state === "merged" ? NOW : null,
  } satisfies GitManager.GitBranchPullRequest;
}

interface HarnessOptions {
  readonly snapshot: SettlementSnapshot;
  readonly settings?: ContractServerSettings;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestSummary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly existingWorktreePaths?: ReadonlyArray<string>;
  readonly onDispatch?: (command: AutoSettleCommand) => Effect.Effect<void>;
  readonly currentThreads?: ReadonlyArray<OrchestrationV2AppThread>;
}

const acceptSettlement = Effect.fn("test.acceptSettlement")(function* (
  threadId: ThreadId,
  commandId: CommandId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_command_receipts ${sql.insert({
    command_id: commandId,
    aggregate_kind: "thread",
    aggregate_id: threadId,
    command_type: "thread.auto-settle",
    accepted_at: NOW,
    result_sequence: 1,
    status: "accepted",
    error: null,
  })}`;
});

// The settlement's own projection write queues its script.
const persistSettleScript = (threadId: ThreadId, settledAt: DateTime.Utc) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO pending_settle_scripts (thread_id, settled_at)
      VALUES (${threadId}, ${DateTime.formatIso(settledAt)})
    `,
  );

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReads = yield* Queue.unbounded<void>();
  const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const mergedPullRequests = yield* PubSub.unbounded<PullRequestService.PullRequestMergeEvent>();
  const pullRequestRefreshes = yield* PubSub.unbounded<number>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const closedIdle = yield* Queue.unbounded<{ readonly threadId: string }>();
  const scriptRuns =
    yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();

  const pullRequestSummary: PullRequestService.PullRequestService["Service"]["summary"] = (
    input,
    readOptions,
  ) =>
    options.pullRequestSummary?.(input, readOptions) ??
    Effect.succeed(makePullRequestSummary({ ...input, state: "open" }));

  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) => {
    if (command.type !== "thread.auto-settle") {
      return Effect.die(new Error(`Unexpected command: ${command.type}`));
    }
    return Ref.update(commands, (recorded) => [...recorded, command]).pipe(
      Effect.andThen(options.onDispatch?.(command) ?? Effect.void),
      Effect.as({ sequence: 1, storedEvents: [] }),
    );
  };

  const serverSettings = ServerSettings.ServerSettingsService.of({
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.get(settings),
    updateSettings: () => Effect.die("Unexpected settings update"),
    updateProviderInstance: () => Effect.die("Unexpected provider mutation"),
    updateProjectSettingsOverrides: () => Effect.die("Unexpected project settings update"),
    updateProjectMcpServer: () => Effect.die("Unexpected MCP server update"),
    withSettingsSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });

  const layerDependencies = Layer.mergeAll(
    PendingSettleScripts.layer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Ref.get(snapshots).pipe(Effect.map((snapshot) => snapshot.projects)),
      getShell: (projectId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: (_threadId, readOptions) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) => readOptions?.includeArchived === true || thread.archivedAt === null,
              )
              .map((thread) => ({ ...thread, pullRequests: thread.pullRequests ?? [] })),
          ),
        ),
      getSettlementCandidates: (threadId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            threadId === undefined
              ? snapshot.threads
              : snapshot.threads.filter((thread) => thread.id === threadId),
          ),
          Effect.tap(() => Queue.offer(snapshotReads, undefined)),
        ),
      // No other thread uses the worktrees these cases settle.
      getShellSnapshot: () => Effect.succeed(makeSnapshot([])),
      getThread: (threadId) => {
        const thread = options.currentThreads?.find((candidate) => candidate.id === threadId);
        return thread
          ? Effect.succeed(thread)
          : Effect.die(new Error(`Unexpected thread read: ${threadId}`));
      },
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamReactorEvents: () => Stream.fromPubSub(domainEvents),
      dispatch,
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      closeOnSettle: (input) => Queue.offer(closedIdle, input).pipe(Effect.asVoid),
      hasActiveSubprocess: () => Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(Effect.as({ status: "no-script" } as const)),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest: options.branchPullRequest ?? (() => Effect.succeed(null)),
      invalidateStatus: () => Effect.void,
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      summary: pullRequestSummary,
      pollsChecks: () => false,
      subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
      subscribeRefreshes: Stream.fromPubSub(pullRequestRefreshes),
    }),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: () => Effect.succeed(null),
    }),
    Layer.succeed(ServerSettings.ServerSettingsService, serverSettings),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    FileSystem.layerNoop({
      exists: (path) => Effect.succeed(options.existingWorktreePaths?.includes(path) ?? false),
    }),
    Path.layer,
  ).pipe(
    // Reuse the test's database, so what a harness stores outlives it as across a restart.
    Layer.provideMerge(
      Layer.unwrap(
        Effect.serviceOption(SqlClient.SqlClient).pipe(
          Effect.map(
            Option.match({
              onNone: () => SqlitePersistence.layerMemory,
              onSome: (sql) => Layer.succeed(SqlClient.SqlClient, sql),
            }),
          ),
        ),
      ),
    ),
  );

  return {
    activation,
    snapshots,
    snapshotReads,
    commands,
    closedIdle,
    scriptRuns,
    publishEvent: (event: OrchestrationV2DomainEvent) => PubSub.publish(domainEvents, event),
    layer: Layer.effect(
      ThreadSettlementService.ThreadSettlementServiceV2,
      ThreadSettlementService.make,
    ).pipe(Layer.provideMerge(layerDependencies)),
  };
});

const startHarness = Effect.fn("startThreadSettlementHarness")(function* (
  reactor: ThreadSettlementService.ThreadSettlementServiceV2["Service"],
  activation: Deferred.Deferred<void>,
  snapshotReads: Queue.Queue<void>,
) {
  yield* reactor.start();
  yield* Deferred.succeed(activation, undefined);
  yield* Queue.take(snapshotReads);
  yield* reactor.drain;
});

const appThread = (
  id: string,
  settledOverride: OrchestrationV2AppThread["settledOverride"],
  worktreePath: string | null = null,
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride,
    settledAt: settledOverride === "settled" ? DateTime.makeUnsafe(NOW) : null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};
const settledEvent = (thread: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  type: "thread.settled",
  id: EventId.make(`event:settled:${thread.id}`),
  threadId: thread.id,
  occurredAt: DateTime.makeUnsafe(NOW),
  payload: thread,
});

describe("ThreadSettlementServiceV2 worker", () => {
  it.effect.each([
    { coordinator: null, expected: ["delegated", "merged", "quiet"] },
    { coordinator: "quiet", expected: ["delegated", "merged"] },
    { coordinator: "merged", expected: ["delegated", "quiet"] },
    { coordinator: "delegated", expected: ["merged", "quiet"] },
  ])(
    "stamps automatic command ids except for the coordinator ($coordinator)",
    ({ coordinator, expected }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const quiet = makeThread("quiet");
        const recent = DateTime.subtract(DateTime.makeUnsafe(NOW), { days: 1 });
        const merged = makeThread("merged", {
          updatedAt: DateTime.makeUnsafe(NOW),
          latestUserMessageAt: recent,
          branch: "merged",
          pullRequests: [
            {
              ...persistedLink("open", recent),
              snapshot: {
                state: "merged",
                title: "Pull request",
                headBranch: "merged",
                baseBranch: "main",
                isDraft: false,
                updatedAt: NOW,
                syncedAt: NOW,
                mergedAt: NOW,
              },
            },
          ],
        });
        const delegated = makeThread("delegated", {
          delegatedFrom: {
            environmentId: EnvironmentId.make("linked-environment"),
            threadId: ThreadId.make("linked-parent"),
            title: "Linked parent",
          },
        });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([quiet, merged, delegated]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: 3,
            sidebarAutoSettleOnMerge: true,
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          const holder = yield* CoordinatorThread;
          holder.read = Effect.succeed(coordinator === null ? null : ThreadId.make(coordinator));
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(commands.map((command) => command.threadId).toSorted()).toEqual(expected);
          for (const command of commands) {
            expect(command.commandId).toBe(
              `server:auto-settle:${command.threadId}:01010101-0101-4101-8101-010101010101`,
            );
            expect(ThreadSettlementService.isAutomaticSettlementCommandId(command.commandId)).toBe(
              true,
            );
          }
        }).pipe(
          Effect.provide(fixture.layer),
          Effect.provideService(CoordinatorThread, { read: Effect.succeed(null) }),
        );
      }),
  );
});

describe("ThreadSettlementServiceV2 agent threads", () => {
  const nowMs = Date.parse(NOW);
  const minutesAgo = (minutes: number) => DateTime.makeUnsafe(nowMs - minutes * 60 * 1_000);
  const testUuid = "01010101-0101-4101-8101-010101010101";
  const nextMinute = Effect.fn(function* (
    service: ThreadSettlementService.ThreadSettlementServiceV2["Service"],
    snapshotReads: Queue.Queue<void>,
  ) {
    yield* TestClock.adjust("1 minute");
    yield* Queue.take(snapshotReads);
    yield* service.drain;
  });

  it.effect("settles a merged agent thread after 10 quiet minutes, not at 9", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const merged = makeThread("merged-agent", {
        createdBy: "agent",
        latestUserMessageAt: minutesAgo(60),
        pullRequests: [
          {
            ...persistedLink("open", minutesAgo(60)),
            snapshot: {
              ...persistedLink("open", minutesAgo(60)).snapshot!,
              state: "merged",
              mergedAt: DateTime.formatIso(minutesAgo(9)),
            },
          },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([merged]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: true,
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
        yield* nextMinute(service, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.commands)).toEqual([
          {
            type: "thread.auto-settle",
            commandId: `server:auto-settle:${merged.id}:${testUuid}`,
            threadId: merged.id,
            snapshotAt: merged.updatedAt,
            settledAt: minutesAgo(60),
          },
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each<{ kind: string; origin: Partial<SettlementShell> }>([
    {
      kind: "linked-machine",
      origin: {
        delegatedFrom: {
          environmentId: EnvironmentId.make("linked-environment"),
          threadId: ThreadId.make("linked-parent"),
          title: "Linked parent",
        },
      },
    },
    {
      kind: "subagent",
      origin: {
        lineage: {
          rootThreadId: ThreadId.make("parent"),
          parentThreadId: ThreadId.make("parent"),
          relationshipToParent: "subagent",
        },
      },
    },
  ])("settles a $kind helper 10 minutes after its run, restarting on new activity", ({ origin }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const helper = makeThread("helper-agent", {
        createdBy: "agent",
        ...origin,
        latestRunId: RunId.make("run-helper-1"),
        latestRunRequestedAt: minutesAgo(30),
        latestRunStartedAt: minutesAgo(30),
        latestRunCompletedAt: minutesAgo(8),
      });
      const fixture = yield* makeHarness({ snapshot: makeSnapshot([helper]) });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* nextMinute(service, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
        // A second run ends 9 minutes into the quiet window, which starts over from there.
        const rerun = {
          ...helper,
          latestRunId: RunId.make("run-helper-2"),
          latestRunRequestedAt: minutesAgo(5),
          latestRunStartedAt: minutesAgo(5),
          latestRunCompletedAt: minutesAgo(-1),
          updatedAt: minutesAgo(-1),
        };
        yield* Ref.set(fixture.snapshots, makeSnapshot([rerun]));
        yield* nextMinute(service, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
        for (let quietMinutes = 2; quietMinutes <= 9; quietMinutes++) {
          yield* nextMinute(service, fixture.snapshotReads);
        }
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
        yield* nextMinute(service, fixture.snapshotReads);
        expect(yield* Ref.get(fixture.commands)).toEqual([
          {
            type: "thread.auto-settle",
            commandId: `server:auto-settle:${helper.id}:${testUuid}`,
            threadId: helper.id,
            snapshotAt: rerun.updatedAt,
          },
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { rules: "the day rule on", sidebarAutoSettleAfterDays: 7, sidebarAutoSettleOnMerge: true },
    {
      rules: "both sidebar settle settings off",
      sidebarAutoSettleAfterDays: null,
      sidebarAutoSettleOnMerge: false,
    },
  ])(
    "settles an agent thread idle 24 hours with the idle command, and nothing it must not, with $rules",
    ({ sidebarAutoSettleAfterDays, sidebarAutoSettleOnMerge }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const idle = (id: string, overrides: Partial<SettlementShell> = {}) =>
          makeThread(id, {
            createdBy: "agent",
            latestUserMessageAt: minutesAgo(25 * 60),
            latestRunId: RunId.make(`run-${id}`),
            latestRunRequestedAt: minutesAgo(25 * 60),
            latestRunStartedAt: minutesAgo(25 * 60),
            latestRunCompletedAt: minutesAgo(24 * 60),
            ...overrides,
          });
        const agent = idle("idle-agent");
        const recent = idle("recent-agent", { latestRunCompletedAt: minutesAgo(23 * 60) });
        const pinned = idle("pinned-agent", { pinnedAt: minutesAgo(48 * 60) });
        const asking = idle("asking-agent", {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("question"),
            kind: "user_input",
            createdAt: minutesAgo(24 * 60),
          },
        });
        const person = idle("idle-person", { createdBy: "user" });
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([agent, recent, pinned, asking, person]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays,
            sidebarAutoSettleOnMerge,
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(commands).toEqual([
            {
              type: "thread.auto-settle",
              commandId: `server:idle-settle:${agent.id}:${testUuid}`,
              threadId: agent.id,
              snapshotAt: agent.updatedAt,
              settledAt: minutesAgo(24 * 60),
            },
          ]);
          expect(isIdleSettlementCommandId(commands[0]!.commandId)).toBe(true);
          // Linked notes stay open, as for every other automatic settlement.
          expect(
            ThreadSettlementService.isAutomaticSettlementCommandId(commands[0]!.commandId),
          ).toBe(true);
          expect(
            isIdleSettlementCommandId(
              ThreadSettlementService.automaticSettlementCommandId(agent.id, testUuid),
            ),
          ).toBe(false);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  const idleAgent = (id: string, overrides: Partial<SettlementShell>) =>
    makeThread(id, {
      createdBy: "agent",
      latestUserMessageAt: minutesAgo(25 * 60),
      latestRunId: RunId.make(`run-${id}`),
      latestRunRequestedAt: minutesAgo(25 * 60),
      latestRunStartedAt: minutesAgo(25 * 60),
      latestRunCompletedAt: minutesAgo(24 * 60),
      ...overrides,
    });

  it.effect(
    "waits for an idle agent thread's open pull request, then settles it with cleanup",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const open = persistedLink("open", minutesAgo(26 * 60));
        const agent = idleAgent("agent-in-review", { pullRequests: [open] });
        const fixture = yield* makeHarness({ snapshot: makeSnapshot([agent]) });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          const merged = {
            ...open,
            snapshot: {
              ...open.snapshot!,
              state: "merged" as const,
              mergedAt: DateTime.formatIso(minutesAgo(10)),
            },
          };
          yield* Ref.set(fixture.snapshots, makeSnapshot([{ ...agent, pullRequests: [merged] }]));
          yield* nextMinute(service, fixture.snapshotReads);
          expect((yield* Ref.get(fixture.commands)).map((command) => command.commandId)).toEqual([
            `server:auto-settle:${agent.id}:${testUuid}`,
          ]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("looks up an idle agent thread's branch before choosing how to settle it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const inReview = idleAgent("branch-in-review", { branch: "open" });
      const landed = idleAgent("branch-landed", { branch: "merged" });
      const unopened = idleAgent("branch-unopened", { branch: "none" });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([inReview, landed, unopened]),
        branchPullRequest: ({ branch }) =>
          Effect.succeed(
            branch === "open"
              ? makeBranchPullRequest("open")
              : branch === "merged"
                ? {
                    ...makeBranchPullRequest("merged"),
                    number: 43,
                    mergedAt: DateTime.formatIso(minutesAgo(60)),
                  }
                : null,
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const settled = (yield* Ref.get(fixture.commands)).map((command) => command.commandId);
        expect(settled).toHaveLength(2);
        expect(settled).toContainEqual(expect.stringMatching(`^server:auto-settle:${landed.id}:`));
        expect(settled).toContainEqual(
          expect.stringMatching(`^server:idle-settle:${unopened.id}:`),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  const storedReference = {
    projectId: PROJECT_ID,
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
  };

  it.effect.each([
    { found: "on its branch", state: "merged", overrides: { branch: "feature" } },
    { found: "on its branch", state: "closed", overrides: { branch: "feature" } },
    {
      found: "from its stored reference",
      state: "merged",
      overrides: { branch: "feature", branchPullRequest: storedReference },
    },
    {
      found: "from a stored reference with no branch",
      state: "merged",
      overrides: { branchPullRequest: storedReference },
    },
  ] as const)(
    "settles an idle agent thread with cleanup 10 minutes after the pull request $found is $state",
    ({ state, overrides }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const agent = idleAgent("agent-landed", overrides);
        const landedAt = DateTime.formatIso(minutesAgo(0));
        const landed = {
          state,
          mergedAt: state === "merged" ? landedAt : null,
          closedAt: state === "closed" ? landedAt : null,
        };
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([agent]),
          branchPullRequest: () => Effect.succeed({ ...makeBranchPullRequest(state), ...landed }),
          pullRequestSummary: (input) =>
            Effect.succeed({ ...makePullRequestSummary({ ...input, state }), ...landed }),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          for (let minute = 1; minute <= 9; minute++) {
            yield* nextMinute(service, fixture.snapshotReads);
          }
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          yield* nextMinute(service, fixture.snapshotReads);
          expect((yield* Ref.get(fixture.commands)).map((command) => command.commandId)).toEqual([
            `server:auto-settle:${agent.id}:${testUuid}`,
          ]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("leaves an idle agent thread alone until its pull request can be read", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const agent = idleAgent("agent-unread", { branch: "feature" });
      const orphan = idleAgent("agent-without-project", {
        branch: "feature",
        projectId: ProjectId.make("project-gone"),
      });
      const readable = yield* Ref.make(false);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([agent, orphan]),
        branchPullRequest: ({ cwd }) =>
          Ref.get(readable).pipe(
            Effect.flatMap((ready) =>
              ready
                ? Effect.succeed({
                    ...makeBranchPullRequest("merged"),
                    mergedAt: DateTime.formatIso(minutesAgo(60)),
                  })
                : Effect.fail(
                    new GitManagerError({ operation: "branchPullRequest", cwd, detail: "offline" }),
                  ),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const orphanSettled = expect.stringMatching(`^server:idle-settle:${orphan.id}:`);
        const settled = Ref.get(fixture.commands).pipe(
          Effect.map((commands) => commands.map((command) => command.commandId)),
        );
        expect(yield* settled).toEqual([orphanSettled]);
        yield* Ref.set(fixture.snapshots, makeSnapshot([agent]));
        yield* Ref.set(readable, true);
        yield* nextMinute(service, fixture.snapshotReads);
        expect(yield* settled).toEqual([
          orphanSettled,
          expect.stringMatching(`^server:auto-settle:${agent.id}:`),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});

describe("ThreadSettlementServiceV2 terminals", () => {
  it.effect("leaves terminals and the settle script alone after an idle settlement", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const endedAt = DateTime.makeUnsafe(Date.parse(NOW) - DAY_MS);
      const idle = makeThread("idle-agent", {
        createdBy: "agent",
        worktreePath: "/worktrees/idle",
        latestUserMessageAt: DateTime.subtract(endedAt, { hours: 1 }),
        latestRunId: RunId.make("run-idle-agent"),
        latestRunRequestedAt: DateTime.subtract(endedAt, { hours: 1 }),
        latestRunStartedAt: DateTime.subtract(endedAt, { hours: 1 }),
        latestRunCompletedAt: endedAt,
      });
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const currentThreads: Array<OrchestrationV2AppThread> = [marker];
      let settledIdle: OrchestrationV2AppThread | undefined;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([idle]),
        currentThreads,
        existingWorktreePaths: ["/worktrees/idle", "/worktrees/marker"],
        onDispatch: (command) =>
          Effect.sync(() => {
            settledIdle = {
              ...appThread(idle.id, "settled", "/worktrees/idle"),
              createdBy: "agent",
              settledAt: command.settledAt ?? null,
            };
            currentThreads.push(settledIdle);
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const [command] = yield* Ref.get(fixture.commands);
        expect(command?.commandId).toBe(
          `server:idle-settle:${idle.id}:01010101-0101-4101-8101-010101010101`,
        );
        expect(command?.settledAt).toEqual(endedAt);
        yield* persistSettleScript(idle.id, endedAt);
        yield* persistSettleScript(marker.id, DateTime.makeUnsafe(NOW));
        yield* pending.enqueue(idle.id, endedAt);
        yield* acceptSettlement(idle.id, command!.commandId);
        yield* fixture.publishEvent(settledEvent(settledIdle!));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: marker.id });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
        expect(pending.has(idle.id)).toBe(false);
        const afterRestart = yield* Effect.provide(
          Effect.service(PendingSettleScripts.PendingSettleScripts),
          Layer.fresh(PendingSettleScripts.layer),
        );
        expect(afterRestart.unstarted.map((script) => script.threadId)).not.toContain(idle.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("closes terminals and runs the settle script after an automatic settlement", () =>
    Effect.gen(function* () {
      const settled = appThread("finished-thread", "settled", "/worktrees/finished");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [settled, marker],
        existingWorktreePaths: ["/worktrees/finished", "/worktrees/marker"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* acceptSettlement(
          settled.id,
          ThreadSettlementService.automaticSettlementCommandId(settled.id, "stored"),
        );
        yield* persistSettleScript(settled.id, DateTime.makeUnsafe(NOW));
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(settled));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: settled.id });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, settled.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs no settle script for an idle settlement still queued after a restart", () =>
    Effect.gen(function* () {
      const settledAt = DateTime.makeUnsafe(NOW);
      const idle = appThread("idle-agent", "settled", "/worktrees/idle");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      yield* Effect.gen(function* () {
        // The previous process stopped after the settlement's write, before handling its event.
        yield* persistSettleScript(idle.id, settledAt);
        yield* persistSettleScript(marker.id, settledAt);
        yield* acceptSettlement(idle.id, CommandId.make(`server:idle-settle:${idle.id}:stored`));
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [idle, marker],
          existingWorktreePaths: ["/worktrees/idle", "/worktrees/marker"],
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
          assert.strictEqual(yield* Queue.size(fixture.scriptRuns), 0);
          const pending = yield* PendingSettleScripts.PendingSettleScripts;
          assert.isFalse(pending.has(idle.id));
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(
        // Fresh, so the harness builds its own queue and reads the rows left behind.
        Effect.provide(
          Layer.fresh(PendingSettleScripts.layer).pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
          ),
        ),
      );
    }),
  );
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    const archivedParent = sibling("archived-parent", { archivedAt: at(-1) });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
  });
});

describe("ThreadSettlementServiceV2 holds", () => {
  const nowMs = Date.parse(NOW);
  const minutesAgo = (minutes: number) => DateTime.makeUnsafe(nowMs - minutes * 60 * 1_000);
  const linked = persistedLink("open", minutesAgo(48 * 60));
  const mergedLink = {
    ...linked,
    snapshot: {
      ...linked.snapshot!,
      state: "merged" as const,
      mergedAt: DateTime.formatIso(minutesAgo(60)),
    },
  };
  const recent = (id: string, overrides: Partial<SettlementShell> = {}) =>
    makeThread(id, { latestUserMessageAt: minutesAgo(120), ...overrides });
  const landed = (id: string, overrides: Partial<SettlementShell> = {}) =>
    recent(id, { pullRequests: [mergedLink], ...overrides });
  const idleFor = (id: string, days: number, overrides: Partial<SettlementShell> = {}) =>
    makeThread(id, { latestUserMessageAt: minutesAgo(days * 24 * 60), ...overrides });

  const makeHolds = Effect.gen(function* () {
    const held = yield* Ref.make({
      withOpenQuestion: new Set<ThreadId>(),
      awaitingReady: new Set<ThreadId>(),
    });
    const changes = yield* Queue.unbounded<ThreadId>();
    const set = (withOpenQuestion: ReadonlyArray<string>, awaitingReady: ReadonlyArray<string>) =>
      Ref.set(held, {
        withOpenQuestion: new Set(withOpenQuestion.map((id) => ThreadId.make(id))),
        awaitingReady: new Set(awaitingReady.map((id) => ThreadId.make(id))),
      });
    return {
      set,
      announce: (id: string) => Queue.offer(changes, ThreadId.make(id)),
      service: { read: Ref.get(held), changes: Stream.fromQueue(changes) },
    };
  });

  const settledIds = (commands: Ref.Ref<ReadonlyArray<AutoSettleCommand>>) =>
    Ref.get(commands).pipe(
      Effect.map((recorded) => recorded.map((command) => command.threadId as string).toSorted()),
    );

  it.effect.each([
    {
      hold: "no hold",
      withOpenQuestion: false,
      awaitingReady: false,
      expected: {
        idle: "auto",
        "idle-agent": "idle",
        merged: "auto",
        "merged-idle": "auto",
        "merged-idle-agent": "auto",
        quiet: "auto",
        sub: "auto",
      },
    },
    {
      hold: "an open question",
      withOpenQuestion: true,
      awaitingReady: false,
      expected: {},
    },
    {
      hold: "no ready report",
      withOpenQuestion: false,
      awaitingReady: true,
      expected: {
        idle: "auto",
        "idle-agent": "idle",
        "merged-idle": "auto",
        "merged-idle-agent": "idle",
        quiet: "auto",
        sub: "auto",
      },
    },
  ])(
    "with $hold, settles only what that hold allows",
    ({ withOpenQuestion, awaitingReady, expected }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const threads = [
          landed("merged"),
          idleFor("merged-idle", 4, { pullRequests: [mergedLink] }),
          idleFor("merged-idle-agent", 2, { createdBy: "agent", pullRequests: [mergedLink] }),
          idleFor("idle", 4),
          idleFor("idle-agent", 2, { createdBy: "agent" }),
          recent("sub", {
            lineage: {
              rootThreadId: ThreadId.make("parent"),
              parentThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            },
          }),
          recent("quiet", {
            delegatedFrom: {
              environmentId: EnvironmentId.make("linked-environment"),
              threadId: ThreadId.make("linked-parent"),
              title: "Linked parent",
            },
          }),
        ];
        const ids = threads.map((thread) => thread.id as string);
        const holds = yield* makeHolds;
        yield* holds.set(withOpenQuestion ? ids : [], awaitingReady ? ids : []);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot(threads),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: 3,
            sidebarAutoSettleOnMerge: true,
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(
            Object.fromEntries(
              commands.map((command) => [
                command.threadId,
                isIdleSettlementCommandId(command.commandId) ? "idle" : "auto",
              ]),
            ),
          ).toEqual(expected);
          expect(commands).toHaveLength(Object.keys(expected).length);
        }).pipe(
          Effect.provide(fixture.layer),
          Effect.provideService(SettlementHolds, holds.service),
        );
      }),
  );

  it.effect.each([{ last: "open question" }, { last: "missing ready report" }])(
    "settles a merged thread only once its last hold, the $last, ends",
    ({ last }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const thread = landed("held");
        const holds = yield* makeHolds;
        yield* holds.set([thread.id], [thread.id]);
        const dispatched = yield* Queue.unbounded<ThreadId>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          onDispatch: (command) => Queue.offer(dispatched, command.threadId).pipe(Effect.asVoid),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          // The clock never moves, so only an announced change can start the sweeps below.
          yield* last === "open question" ? holds.set([thread.id], []) : holds.set([], [thread.id]);
          yield* holds.announce(thread.id);
          yield* Queue.take(fixture.snapshotReads);
          yield* service.drain;
          expect(yield* settledIds(fixture.commands)).toEqual([]);
          yield* holds.set([], []);
          yield* holds.announce(thread.id);
          expect(yield* Queue.take(dispatched)).toBe(thread.id);
        }).pipe(
          Effect.provide(fixture.layer),
          Effect.provideService(SettlementHolds, holds.service),
        );
      }),
  );

  it.effect("reads a released branch's pull request fresh, past the cached open answer", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const thread = recent("held-branch", { branch: "feature" });
      const holds = yield* makeHolds;
      yield* holds.set([thread.id], []);
      const dispatched = yield* Queue.unbounded<ThreadId>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        onDispatch: (command) => Queue.offer(dispatched, command.threadId).pipe(Effect.asVoid),
        branchPullRequest: (_input, readOptions) =>
          Effect.succeed(
            readOptions?.refresh === true
              ? { ...makeBranchPullRequest("merged"), mergedAt: DateTime.formatIso(minutesAgo(60)) }
              : makeBranchPullRequest("open"),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* holds.set([], []);
        yield* holds.announce(thread.id);
        expect(yield* Queue.take(dispatched)).toBe(thread.id);
      }).pipe(Effect.provide(fixture.layer), Effect.provideService(SettlementHolds, holds.service));
    }),
  );

  it.effect.each([
    { arriving: "open question", kind: "merged" },
    { arriving: "open question", kind: "subagent" },
    { arriving: "missing ready report", kind: "merged" },
  ])(
    "leaves a $kind thread alone when its $arriving arrives during the sweep",
    ({ arriving, kind }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const thread =
          kind === "merged"
            ? landed("late")
            : recent("late", {
                lineage: {
                  rootThreadId: ThreadId.make("parent"),
                  parentThreadId: ThreadId.make("parent"),
                  relationshipToParent: "subagent",
                },
              });
        const holds = yield* makeHolds;
        // The sweep's first read sees no hold; every later read sees it.
        let reads = 0;
        const read = Effect.suspend(() => {
          const first = reads++ === 0;
          return first
            ? holds.service.read
            : (arriving === "open question"
                ? holds.set([thread.id], [])
                : holds.set([], [thread.id])
              ).pipe(Effect.andThen(holds.service.read));
        });
        const fixture = yield* makeHarness({ snapshot: makeSnapshot([thread]) });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(reads).toBeGreaterThan(1);
          expect(yield* settledIds(fixture.commands)).toEqual([]);
        }).pipe(
          Effect.provide(fixture.layer),
          Effect.provideService(SettlementHolds, { ...holds.service, read }),
        );
      }),
  );
});
