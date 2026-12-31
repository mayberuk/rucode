// oxlint-disable-next-line effecttsgo/node-builtin-import -- The launcher spawns its children through the Node interface directly.
import type * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { LaunchFenceHeldError } from "@t3tools/contracts/launchFence";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { pinnedRuntimePaths } from "../cloud/pinnedRuntime.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  type ServiceLauncherParentMessage,
} from "../cloud/serviceProtocol.ts";
import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { Launcher, readServiceState, writeServiceState } from "../serviceLauncher.ts";
import { recordedMigrations } from "./databaseMigrationHead.ts";
import { runMigrations } from "./Migrations.ts";

const fenceAccount = "scratch";
// Inside the closed golden's window: renewed 11:00, expires 13:00.
const noon = Date.parse("2026-12-10T12:00:00Z");
const oldVersion = "1.0.0";
const targetVersion = "1.1.0";

const threadId = "thread:before-upstream-merge";
const runId = "run:before-upstream-merge";
const requestedAt = "2026-11-02T09:00:00.000Z";
const startedAt = "2026-11-02T09:00:01.000Z";
const completedAt = "2026-11-02T09:00:30.000Z";
const modelSelection = { instanceId: "codex", model: "gpt-5-codex" };

const storedThread = {
  id: threadId,
  projectId: "project:before-upstream-merge",
  title: "Thread written before the upstream merge",
  providerInstanceId: "codex",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: requestedAt,
  updatedAt: completedAt,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
};

const storedRun = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: "codex",
  modelSelection,
  providerThreadId: null,
  userMessageId: "message:before-upstream-merge:user",
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt,
  startedAt,
  completedAt,
  checkpointId: null,
  contextHandoffId: null,
};

const storedMessages = [
  {
    id: "message:before-upstream-merge:user",
    threadId,
    runId,
    nodeId: null,
    role: "user",
    text: "Summarise the release notes.",
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "web",
    createdAt: requestedAt,
    updatedAt: requestedAt,
  },
  {
    id: "message:before-upstream-merge:assistant",
    threadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "The release adds scheduled task recovery.",
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "server",
    createdAt: completedAt,
    updatedAt: completedAt,
  },
] as const;

const utc = (iso: string) => DateTime.makeUnsafe(iso);

const expectedThread = {
  ...storedThread,
  createdAt: utc(requestedAt),
  updatedAt: utc(completedAt),
};
const expectedRun = {
  ...storedRun,
  requestedAt: utc(requestedAt),
  startedAt: utc(startedAt),
  completedAt: utc(completedAt),
};
const expectedMessages = storedMessages.map((message) => ({
  ...message,
  createdAt: utc(message.createdAt),
  updatedAt: utc(message.updatedAt),
}));

const migrationsAfter120: ReadonlyArray<readonly [number, string]> = [
  [121, "AgentFeedbackErrorCode"],
  [122, "WorkflowOpenedRunReceipts"],
  [123, "WorkflowRunTagIndex"],
  [124, "PullRequestThreadIndex"],
  [125, "WorkflowRunReferenceLookup"],
  [126, "ScheduledTaskPendingOutcome"],
  [127, "ScheduledRunPromptIndex"],
  [128, "RunRestartContinuationIndex"],
  [129, "PendingSettleScripts"],
  [130, "CleanMessageSearchIndex"],
  [131, "WorkflowRunResultPreviews"],
  [132, "DropCommandReceiptSequenceIndex"],
  [133, "StripStoredToolOutputImageBytes"],
  [134, "RefreshLinkLabelSearchText"],
  [135, "ScheduledTaskGateScript"],
  [136, "DropUnusedNodeAndTurnItemIndexes"],
  [137, "EffectClaimIndex"],
  [138, "ActiveShellIndexDelegatedFrom"],
  [139, "TurnItemFoldPlanningIndexes"],
  [140, "LimitRecoveryWakeIndex"],
  [141, "PendingHandoffIndex"],
  [142, "ThreadWorktreeLookupIndex"],
  [143, "IssueThreadIndex"],
  [144, "ScheduledTaskSendMode"],
  [145, "SubagentResultTransferIndex"],
  [146, "EffectOutboxPruneIndex"],
  [147, "WorkflowStepThreadIndex"],
  [148, "HomeWidgets"],
  [149, "HomeWidgetInlineWorkOutput"],
  [150, "ActiveThreadGroupIndex"],
  [151, "WebhookTaskDueIndex"],
  [152, "GuestShareLookupIndex"],
  [153, "RunUpdatedEventIndex"],
  [154, "WorkflowRunsByWorkflowIndex"],
  [155, "WorkflowExpiryIndexes"],
  [156, "WorkflowRunningStepIndex"],
  [157, "FreshContextRunIndex"],
  [158, "WorkflowRunsParentWaitIndex"],
  [159, "LiveRunForkIndex"],
  [160, "ProjectSettledThreadsIndex"],
  [161, "TimelineHistoryReadIndexes"],
  [162, "LegacyCommandReceiptsIndex"],
  [163, "ThreadMessageCjkSearch"],
  [164, "ProviderThreadNativeIdIndex"],
  [165, "ProviderTurnUsageIndex"],
  [166, "PendingMergeBackTransferIndex"],
  [167, "RemoteDelegatedTaskIndex"],
  [168, "TurnPlanningIndexes"],
  [169, "LiveWindowReadIndexes"],
  [170, "TaskFolderBaseBranch"],
  [171, "DeletedThreadWorktreeIndex"],
  [172, "PullRequestWatchCandidateIndex"],
  [173, "RemoteResultIndex"],
  [174, "DeletedThreadIndex"],
  [175, "RunProviderInstanceIndex"],
  [176, "WorkflowStepThreadIndexes"],
  [177, "ProviderAutoUpdateReleases"],
  [178, "ScheduledTaskCreatedFrom"],
  [179, "ContextHandoffWindowIndex"],
  [180, "ScopedMessageSearchThreadTriggers"],
  [181, "RefreshEscapeSearchText"],
  [182, "WorkflowStepMessage"],
  [183, "DeletedThreadCleanupClaims"],
  [184, "LatestAuthoredMessageIndex"],
  [185, "FewerEventIndexWrites"],
  [186, "ResumingMessageIndex"],
  [187, "RunningNativeSubagentIndex"],
  [188, "RefreshMultilineInlineCodeSearchText"],
  [189, "SharedSessionSubagentIndexes"],
  [190, "LaunchNotices"],
  [191, "SubagentThreadIndex"],
  [192, "RunInstanceExecutionOrder"],
];

const FORK_TABLES = [
  "account_asks",
  "coordinator_dispatch_runs",
  "coordinator_facts",
  "coordinator_kv",
  "coordinator_links",
  "coordinator_phase_durations",
  "coordinator_records",
  "coordinator_stage_segments",
  "scheduled_task_checks",
  "send_later_messages",
  "slack_conversations",
  "slack_history_sync",
  "slack_list_entries",
  "slack_list_fetches",
  "slack_messages",
  "slack_meta",
  "slack_people",
  "thread_news",
  "thread_owner_causes",
  "thread_owner_facts",
  "thread_owner_mode",
  "thread_owner_unjudged",
];

const HEAD = 192;
const idsThrough = (head: number) => Array.from({ length: head }, (_, index) => index + 1);

// Raw rows rather than ProjectionStore.apply, which writes this build's shape, not the old build's.
const seedOldThread = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* runMigrations({ toMigrationInclusive: 120 });
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
      interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at,
      payload_json
    ) VALUES (
      ${threadId}, ${storedThread.projectId}, ${storedThread.title}, 'codex', 'codex',
      'full-access', 'default', NULL, ${requestedAt}, ${completedAt}, NULL, NULL,
      ${JSON.stringify(storedThread)}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_instance_id, provider_thread_id, status,
      requested_at, completed_at, payload_json
    ) VALUES (
      ${runId}, ${threadId}, 1, 'codex', 'codex', NULL, 'completed', ${requestedAt},
      ${completedAt}, ${JSON.stringify(storedRun)}
    )
  `;
  for (const message of storedMessages) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
        payload_json, search_text
      ) VALUES (
        ${message.id}, ${threadId}, ${runId}, NULL, ${message.role}, 0, ${message.createdAt},
        ${message.updatedAt}, ${JSON.stringify(message)}, ${message.text}
      )
    `;
  }
});

const headOf = (databasePath: string) => {
  const recorded = recordedMigrations(databasePath);
  if (recorded === null || "message" in recorded) assert.fail("cannot read the migration ledger");
  return recorded.map(({ id }) => id);
};

const integrityOf = (databasePath: string) => {
  try {
    using db = new NodeSqlite.DatabaseSync(databasePath);
    return String(db.prepare("PRAGMA integrity_check").get()?.integrity_check);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

const oldThreadRows = (databasePath: string) => {
  using db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  const rows = (table: string, order: string) =>
    db.prepare(`SELECT * FROM ${table} WHERE thread_id = ? ORDER BY ${order}`).all(threadId);
  return {
    threads: rows("orchestration_v2_projection_threads", "thread_id"),
    runs: rows("orchestration_v2_projection_runs", "run_id"),
    messages: rows("orchestration_v2_projection_messages", "message_id"),
  };
};

const launcherSpawn = vi.hoisted(() => ({
  current: undefined as typeof NodeChildProcess.spawn | undefined,
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the launcher spawns through Node itself; only its server children are replaced.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    if (args[2]?.env?.[SERVICE_LAUNCHER_CONTEXT_ENV] !== undefined) {
      if (launcherSpawn.current === undefined) throw new Error("Unexpected server child");
      return launcherSpawn.current(...args);
    }
    return actual.spawn(...args);
  };
  return { ...actual, spawn: spawn as typeof actual.spawn };
});

class ServerChild extends NodeEvents.EventEmitter {
  readonly parentMessages: Queue.Queue<ServiceLauncherParentMessage>;
  readonly env: NodeJS.ProcessEnv;
  readonly stdout = null;
  readonly stderr = null;
  exitCode: number | null = null;
  signalCode = null;
  connected = true;
  readonly ready = Promise.withResolvers<void>();

  constructor(env: NodeJS.ProcessEnv, parentMessages: Queue.Queue<ServiceLauncherParentMessage>) {
    super();
    this.env = env;
    this.parentMessages = parentMessages;
    this.on("newListener", (event) => {
      if (event === "exit") this.ready.resolve();
    });
  }

  get context() {
    return JSON.parse(this.env[SERVICE_LAUNCHER_CONTEXT_ENV] ?? "null");
  }

  exit(code: number) {
    this.connected = false;
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("disconnect");
  }

  kill() {
    this.exit(0);
    return true;
  }

  send(message: ServiceLauncherParentMessage, callback: (error: Error | null) => void) {
    Queue.offerUnsafe(this.parentMessages, message);
    callback(null);
    if (message.type === "stop") this.kill();
    return true;
  }
}

const migrateUnderHeldFence = Effect.fnUntraced(function* () {
  yield* TestClock.setTime(noon);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-upstream-migration-rehearsal-" });
  const baseDir = path.join(root, "service-home");
  const fenceDir = path.join(root, "operator-fence");
  const referencePath = path.join(root, "old-build", "state.sqlite");
  const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");
  const statePath = path.join(baseDir, "runtime", "service-state.json");
  for (const dir of [fenceDir, path.dirname(referencePath), path.dirname(dbPath)]) {
    yield* fs.makeDirectory(dir, { recursive: true });
  }

  const golden = yield* fs.readFileString(
    path.join(import.meta.dirname, "..", "launchFence", "testdata", "records", "closed.json"),
  );
  const fencePath = path.join(fenceDir, `${fenceAccount}.json`);
  yield* fs.writeFileString(fencePath, golden);
  const fence = yield* LaunchFence.make({ dir: fenceDir, account: fenceAccount, enforced: true });
  const assertLaunchRefused = Effect.gen(function* () {
    const refusal = yield* LaunchFence.refuseLaunch.pipe(
      Effect.provideService(LaunchFence.LaunchFence, fence),
      Effect.flip,
    );
    assert.instanceOf(refusal, LaunchFenceHeldError);
    assert.strictEqual(refusal.hold.state, "closed");
    assert.strictEqual(refusal.hold.record?.id, "f-1234abcd");
  });
  const assertFenceUnchanged = Effect.gen(function* () {
    assert.deepStrictEqual(yield* fs.readDirectory(fenceDir), [`${fenceAccount}.json`]);
    assert.strictEqual(yield* fs.readFileString(fencePath), golden);
  });

  yield* seedOldThread.pipe(Effect.provide(NodeSqliteClient.layer({ filename: referencePath })));
  assert.isFalse(yield* fs.exists(`${referencePath}-wal`));
  yield* fs.copyFile(referencePath, dbPath);
  assert.strictEqual(integrityOf(dbPath), "ok");
  assert.deepStrictEqual(headOf(dbPath), idsThrough(120));
  const referenceRows = oldThreadRows(referencePath);
  assert.lengthOf(referenceRows.messages, 2);
  yield* assertLaunchRefused;

  for (const version of [oldVersion, targetVersion]) {
    const paths = pinnedRuntimePaths(path, baseDir, version, "linux");
    yield* fs.makeDirectory(path.dirname(paths.entryPath), { recursive: true });
    yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n");
    yield* fs.writeFileString(paths.sentinelPath, `${version}\n`);
  }
  const initialState = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: oldVersion };
  yield* Effect.promise(() => writeServiceState(statePath, initialState));

  const children = yield* Queue.unbounded<ServerChild>();
  const messages = yield* Queue.unbounded<ServiceLauncherParentMessage>();
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      vi.useFakeTimers({ now: noon, toFake: ["Date", "setTimeout", "clearTimeout"] });
      launcherSpawn.current = ((
        _command: string,
        _arguments: readonly string[],
        options: NodeChildProcess.SpawnOptions,
      ) => {
        const child = new ServerChild(options.env ?? {}, messages);
        Queue.offerUnsafe(children, child);
        queueMicrotask(() => child.emit("spawn"));
        return child;
      }) as unknown as typeof NodeChildProcess.spawn;
    }),
    () =>
      Effect.sync(() => {
        launcherSpawn.current = undefined;
        vi.useRealTimers();
      }),
  );
  const launcher = new Launcher(baseDir, initialState, {
    environment: {
      HOME: root,
      DP_FENCE_DIR: fenceDir,
      DP_FENCE_ACCOUNT: fenceAccount,
      T3CODE_LAUNCH_FENCE_ENFORCE: "true",
    },
    backupSpaceProbe: { canClone: async () => true, readFreeBytes: async () => 1024 ** 4 },
    stopChildOverIpc: true,
  });
  const running = launcher.run();
  void running.catch((error: unknown) => Queue.failCauseUnsafe(messages, Cause.die(error)));
  yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
  const nextChild = Effect.gen(function* () {
    const child = yield* Queue.take(children);
    yield* Effect.promise(() => child.ready.promise);
    return child;
  });
  const selection = Effect.promise(() => readServiceState(statePath));

  const active = yield* nextChild;
  assert.strictEqual(active.context.childVersion, oldVersion);
  active.emit("message", { type: "request-update", targetVersion, dbPath });
  const accepted = yield* Queue.take(messages);
  assert.strictEqual(accepted.type, "update-accepted");
  const updateId = accepted.type === "update-accepted" ? accepted.updateId : "";
  yield* assertLaunchRefused;

  yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000));
  const quietCheck = yield* Queue.take(messages);
  assert.strictEqual(quietCheck.type, "quiet-check");
  const checkId = quietCheck.type === "quiet-check" ? quietCheck.checkId : "";
  active.emit("message", { type: "quiet-report", checkId, quiet: true });
  assert.strictEqual((yield* Queue.take(messages)).type, "stop");

  const trial = yield* nextChild;
  assert.strictEqual(trial.context.childVersion, targetVersion);
  assert.deepInclude(trial.context.update, { id: updateId, status: "pending", dbPath });
  const backupDir = path.join(baseDir, "runtime", "db-backup", updateId);
  assert.isTrue(yield* fs.exists(path.join(backupDir, "database")));

  const { applied, forkTables, snapshot } = yield* Effect.gen(function* () {
    const applied = yield* runMigrations();
    yield* assertLaunchRefused;
    const sql = yield* SqlClient.SqlClient;
    const forkTables = (yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ${sql.in(FORK_TABLES)}
      ORDER BY name
    `).map((row) => row.name);
    const snapshot = yield* Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      return yield* store.getThreadSnapshot(ThreadId.make(threadId));
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))));
    return { applied, forkTables, snapshot };
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: trial.context.update.dbPath })));

  return {
    fs,
    path,
    dbPath,
    backupDir,
    updateId,
    referenceRows,
    trial,
    launcher,
    running,
    children,
    nextChild,
    selection,
    applied,
    forkTables,
    snapshot,
    assertLaunchRefused,
    assertFenceUnchanged,
  };
});

it.layer(NodeServices.layer)("upstream migrations from 121 under a held fence", (it) => {
  it.effect(
    "migrates an old thread, reads it back, then restores the old runtime and verified backup",
    () =>
      Effect.gen(function* () {
        const rehearsal = yield* migrateUnderHeldFence();

        assert.deepStrictEqual(rehearsal.applied, migrationsAfter120);
        assert.deepStrictEqual(headOf(rehearsal.dbPath), idsThrough(HEAD));
        assert.deepStrictEqual(rehearsal.forkTables, FORK_TABLES);
        assert.deepEqual<unknown>(rehearsal.snapshot.projection.thread, expectedThread);
        assert.deepEqual<unknown>(rehearsal.snapshot.projection.runs, [expectedRun]);
        assert.deepEqual<unknown>(rehearsal.snapshot.projection.messages, expectedMessages);
        yield* rehearsal.assertLaunchRefused;

        rehearsal.trial.exit(1);
        const restarted = yield* rehearsal.nextChild;
        assert.strictEqual(restarted.context.childVersion, oldVersion);
        const rollback = {
          id: rehearsal.updateId,
          status: "rolled-back",
          reason: "candidate-exited:1",
        } as const;
        assert.deepInclude(restarted.context.update, rollback);
        const selection = yield* rehearsal.selection;
        assert.strictEqual(selection.activeVersion, oldVersion);
        assert.deepInclude(selection.update, rollback);
        yield* rehearsal.assertLaunchRefused;

        assert.strictEqual(integrityOf(rehearsal.dbPath), "ok");
        assert.deepStrictEqual(headOf(rehearsal.dbPath), idsThrough(120));
        assert.deepStrictEqual(oldThreadRows(rehearsal.dbPath), rehearsal.referenceRows);
        yield* rehearsal.assertLaunchRefused;
        yield* rehearsal.assertFenceUnchanged;
      }),
  );

  it.effect("refuses a truncated backup and leaves the migrated database untouched", () =>
    Effect.gen(function* () {
      const rehearsal = yield* migrateUnderHeldFence();
      const { fs, path, dbPath, backupDir, launcher, running, children } = rehearsal;
      const fileSha256 = (filePath: string) =>
        fs.readFile(filePath).pipe(
          Effect.flatMap((bytes) => Effect.promise(() => crypto.subtle.digest("SHA-256", bytes))),
          Effect.map((digest) => Hex.encode(new Uint8Array(digest))),
        );
      const walPath = `${dbPath}-wal`;
      const walSha256 = Effect.gen(function* () {
        return (yield* fs.exists(walPath)) ? yield* fileSha256(walPath) : undefined;
      });
      const backupPath = path.join(backupDir, "database");
      const databaseBeforeExit = yield* fileSha256(dbPath);
      const walBeforeExit = yield* walSha256;
      const pendingSelection = yield* rehearsal.selection;
      assert.strictEqual(pendingSelection.update?.status, "pending");
      const backupBeforeTruncation = yield* fileSha256(backupPath);
      const { size } = yield* fs.stat(backupPath);
      yield* fs.truncate(backupPath, Math.floor(Number(size) / 2) + 17);
      const truncatedBackup = yield* fileSha256(backupPath);
      assert.notStrictEqual(truncatedBackup, backupBeforeTruncation);

      rehearsal.trial.exit(1);
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      assert.strictEqual(yield* Queue.size(children), 0);
      assert.strictEqual(yield* fileSha256(dbPath), databaseBeforeExit);
      assert.strictEqual(yield* walSha256, walBeforeExit);
      assert.deepStrictEqual(headOf(dbPath), idsThrough(HEAD));
      assert.strictEqual(integrityOf(dbPath), "ok");
      assert.strictEqual(yield* fileSha256(backupPath), truncatedBackup);
      assert.isFalse(yield* fs.exists(path.join(backupDir, ".restore-pending")));
      assert.deepStrictEqual(yield* rehearsal.selection, pendingSelection);
      yield* rehearsal.assertLaunchRefused;
      yield* rehearsal.assertFenceUnchanged;
    }),
  );
});
