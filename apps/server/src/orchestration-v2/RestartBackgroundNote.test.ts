import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import { ExternalSessionHolds } from "./ExternalSessionHolds.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import {
  cancelledTurnItemWork,
  delegatedDeliveryFailedBeforePrompt,
  delegatedDeliveryStartRetry,
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  pendingStoppedDelegatedTasks,
  restartAdoptedBackgroundWorkNote,
  restartCancelledBackgroundWorkNote,
  pendingStoppedPullRequestWatches,
  previousTurnInterruptedOnFailure,
  restartContinuationNote,
  restartResumableSubagentsNote,
  stoppedDelegatedTasksNote,
  stoppedPullRequestWatchesNote,
} from "./RestartBackgroundNote.ts";
import {
  continueRestartedRun,
  restartContinuationBlocked,
  restartContinuationRun,
} from "./RestartContinuation.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const claudeThread = ProviderThreadId.make("provider-thread:claude");
const codexThread = ProviderThreadId.make("provider-thread:codex");
const lost = [{ kind: "subagent" as const, label: "Background subagent test" }];

function run(
  ordinal: number,
  providerThreadId: ProviderThreadId,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    providerThreadId,
    userMessageId: MessageId.make(`message:${ordinal}`),
    activeAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
    status: "completed",
    ...extra,
  } as OrchestrationV2Run;
}

const turnFor = (source: OrchestrationV2Run) => ({
  runAttemptId: source.activeAttemptId,
  providerThreadId: source.providerThreadId!,
  status: "completed" as const,
});

it("keeps the note for the provider thread that lost the work across a provider switch", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const onCodex = run(2, codexThread);
  const backOnClaude = run(3, claudeThread);
  const pending = (target: OrchestrationV2Run, runs: ReadonlyArray<OrchestrationV2Run>) =>
    pendingRestartCancelledBackgroundWork({
      runs,
      providerTurns: runs.filter((source) => source.id !== target.id).map(turnFor),
      compactionMessageIds: () => new Set(),
      run: target,
      attempts: [{ id: target.activeAttemptId!, runId: target.id }],
    });

  assert.deepEqual(pending(onCodex, [root, onCodex]), []);
  assert.deepEqual(pending(backOnClaude, [root, onCodex, backOnClaude]), lost);
  const later = run(4, claudeThread);
  assert.deepEqual(pending(later, [root, onCodex, backOnClaude, later]), []);
});

it("lists each native child once across unfinished restarts, including pre-upgrade runs", () => {
  const shell = { kind: "shell" as const, id: "resume:codex:child-a", label: "build" };
  const runs: OrchestrationV2Run[] = [];
  for (let ordinal = 1; ordinal <= 6; ordinal++) {
    const children = ["child-a", "child-b", "child-c"].map((resumeId) => {
      if (ordinal <= 2) {
        return {
          kind: "subagent" as const,
          id: `turn-item:provider:codex:native-item:call_${ordinal}%3A${resumeId}`,
          label: `Audit (id ${resumeId})`,
        };
      }
      return cancelledTurnItemWork(
        {
          type: "subagent",
          origin: "provider_native",
          driver: ProviderDriverKind.make("codex"),
          id: TurnItemId.make(`item:${ordinal}:${resumeId}`),
          title: "Resume audit",
        } as OrchestrationV2TurnItem,
        resumeId,
      )!;
    });
    runs.push(
      run(ordinal, codexThread, {
        status: "cancelled",
        restartContinuationOfRunId: runs.at(-1)?.id,
        restartCancelledBackgroundWork: ordinal === 6 ? [...children, shell] : children,
      }),
    );
  }
  const { work } = restartContinuationNote(runs.at(-1)!, runs, [], []);
  assert.deepEqual(work, [...runs[0]!.restartCancelledBackgroundWork!, shell]);
});

it("counts a prompted mid-turn or chained continuation as delivering the note", () => {
  const cut = run(1, claudeThread, { status: "cancelled", restartCancelledBackgroundWork: lost });
  const cutTurn = { ...turnFor(cut), status: "cancelled" as const };
  const continuation = run(2, claudeThread, { restartContinuationOfRunId: cut.id });
  assert.isTrue(isRestartNoteContinuation(continuation, [cut, continuation], [cutTurn], []));
  assert.isFalse(
    isRestartNoteContinuation(
      continuation,
      [{ ...cut, restartCancelledBackgroundWork: [] }, continuation],
      [cutTurn],
      [],
    ),
  );
  const later = run(3, claudeThread);
  const pending = (delivered: boolean) =>
    pendingRestartCancelledBackgroundWork({
      runs: [cut, continuation, later],
      providerTurns: [cutTurn, ...(delivered ? [turnFor(continuation)] : [])],
      compactionMessageIds: () => new Set(),
      run: later,
      attempts: [{ id: later.activeAttemptId!, runId: later.id }],
    });
  assert.deepEqual(pending(true), []);
  assert.deepEqual(pending(false), lost);

  const unstarted = { ...continuation, status: "cancelled" as const };
  const chained = run(3, claudeThread, { restartContinuationOfRunId: unstarted.id });
  assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], [cutTurn], []), {
    work: lost,
    settled: false,
  });
  assert.isTrue(isRestartNoteContinuation(chained, [cut, unstarted, chained], [cutTurn], []));
  for (const status of ["running", "cancelled"] as const) {
    const turns = [cutTurn, { ...turnFor(unstarted), status }];
    assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], turns, []), {
      work: lost,
      settled: false,
    });
    assert.deepEqual(
      pendingRestartCancelledBackgroundWork({
        runs: [cut, unstarted, later],
        providerTurns: turns,
        compactionMessageIds: () => new Set(),
        run: later,
        attempts: [{ id: later.activeAttemptId!, runId: later.id }],
      }),
      lost,
    );
  }

  // Cut after its agent acted on the note: only the work this run itself lost is still owed.
  const command = [{ kind: "shell" as const, id: "command", label: "sleep 900" }];
  const cutAgain = {
    ...unstarted,
    restartCancelledBackgroundWork: command,
    restartNoteRead: true as const,
  };
  const cutTurns = [cutTurn, { ...turnFor(cutAgain), status: "cancelled" as const }];
  assert.deepEqual(restartContinuationNote(cutAgain, [cut, cutAgain], cutTurns, []).work, command);
  assert.deepEqual(
    pendingRestartCancelledBackgroundWork({
      runs: [cut, cutAgain, later],
      providerTurns: cutTurns,
      compactionMessageIds: () => new Set(),
      run: later,
      attempts: [],
    }),
    command,
  );

  const steered = { ...unstarted, activeAttemptId: RunAttemptId.make("attempt:replacement") };
  const attempts = [{ id: unstarted.activeAttemptId!, runId: steered.id }];
  const turns = [
    cutTurn,
    turnFor(unstarted),
    { ...turnFor(steered), status: "cancelled" as const },
  ];
  assert.deepEqual(restartContinuationNote(steered, [cut, steered], turns, attempts).work, []);
  assert.isFalse(isRestartNoteContinuation(chained, [cut, steered, chained], turns, attempts));
  assert.deepEqual(
    pendingRestartCancelledBackgroundWork({
      runs: [cut, steered, later],
      providerTurns: turns,
      compactionMessageIds: () => new Set(),
      run: later,
      attempts,
    }),
    [],
  );
});

// regression: #34401 Stop interrupted a parent's delegated tasks without telling its agent
it("tells the next completed turn about delegated tasks its Stop interrupted, once", () => {
  const at = (minute: number) => DateTime.makeUnsafe(`2026-10-03T10:0${minute}:00.000Z`);
  const spawning = run(1, claudeThread, {
    requestedAt: at(0),
    delegatedCompletion: { disposition: "stopped", nextGeneration: 1, delivery: null },
  });
  const task = (id: string, extra: Partial<OrchestrationV2Subagent> = {}) =>
    ({
      id: NodeId.make(id),
      runId: spawning.id,
      origin: "app_owned",
      prompt: `Run ${id}.`,
      title: null,
      status: "interrupted",
      completionDelivery: { state: "disposed", observedByRunId: null },
      completedAt: at(1),
      ...extra,
    }) as OrchestrationV2Subagent;
  const stopped = task("stopped", { title: "Build A" });
  const subagents = [
    stopped,
    task("cancelled", { cancelledRunId: RunId.make("run:child") }),
    task("finished", { status: "completed" }),
    task("delivered", { completionDelivery: { state: "delivered", observedByRunId: null } }),
  ];
  const pending = (runs: ReadonlyArray<OrchestrationV2Run>, providerThreadId = claudeThread) =>
    pendingStoppedDelegatedTasks({
      providerThreadId,
      runs,
      providerTurns: runs.map(turnFor),
      attempts: runs.map((source) => ({ id: source.activeAttemptId!, runId: source.id })),
      subagents,
      compactionMessageIds: new Set(),
    });

  assert.deepEqual(pending([spawning]), [stopped]);
  // A /clear turn starts a fresh provider thread that never saw the stopped tasks.
  assert.deepEqual(pending([spawning], codexThread), []);
  assert.equal(stoppedDelegatedTasksNote([stopped]).split("\n")[1], "- Build A (task stopped)");
  // Requested while the task was still settling, so its turn start could not see it.
  const racing = run(2, claudeThread, { requestedAt: at(0), startedAt: at(2) });
  assert.deepEqual(pending([spawning, racing]), [stopped]);
  assert.deepEqual(pending([spawning, racing, run(3, claudeThread, { requestedAt: at(2) })]), []);
  // A fresh-context turn on another provider thread never carried the note.
  assert.deepEqual(pending([spawning, run(3, codexThread, { requestedAt: at(2) })]), [stopped]);
  // Rolling back the turn that delivered the note must not suppress re-delivery.
  assert.deepEqual(
    pending([spawning, run(3, claudeThread, { requestedAt: at(2), status: "rolled_back" })]),
    [stopped],
  );
  // Rolling back the stopped turn itself must not inject a stale note.
  assert.deepEqual(pending([{ ...spawning, status: "rolled_back" }]), []);
});

it("lists still-running work in its own note, bounded like the cancelled-work note", () => {
  assert.equal(
    restartAdoptedBackgroundWorkNote([
      { kind: "shell", label: "npm test (id bg-1)" },
      { kind: "monitor", label: "tail -f deploy.log (id bg-2)" },
    ]),
    [
      "Note: the RuCode server restarted. This background work is still running; RuCode will wake you when it finishes, so do not restart it:",
      "- shell: npm test (id bg-1)",
      "- monitor: tail -f deploy.log (id bg-2)",
    ].join("\n"),
  );
  const many = Array.from({ length: 12 }, (_, index) => ({
    kind: "shell" as const,
    label: `job ${index + 1}`,
  }));
  const lines = restartAdoptedBackgroundWorkNote(many).split("\n");
  assert.lengthOf(lines, 12);
  assert.equal(lines[10], "- shell: job 10");
  assert.equal(lines[11], "- and 2 more");
  assert.lengthOf(restartAdoptedBackgroundWorkNote(many.slice(0, 10)).split("\n"), 11);
});

it("keeps the cancelled-work note's text", () => {
  const work = [
    { kind: "shell" as const, label: "vp run dev" },
    { kind: "subagent" as const, label: "Explore (id agent-1)" },
  ];
  assert.equal(
    restartCancelledBackgroundWorkNote(work),
    "Note: the RuCode server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n- shell: vp run dev\n- subagent: Explore (id agent-1)",
  );
  assert.equal(
    restartCancelledBackgroundWorkNote(work, "provider_exit"),
    "Note: the agent runtime process exited, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n- shell: vp run dev\n- subagent: Explore (id agent-1)",
  );
});

it("includes a SendMessage target for every resumable subagent", () => {
  const tasks = Array.from({ length: 12 }, (_, index) => ({
    id: NodeId.make(`agent:${index}`),
    title: "Long description ".repeat(30),
    origin: "provider_native",
    driver: "claudeAgent",
    status: "waiting",
    result: null,
    nativeTaskRef: { driver: "claudeAgent", strength: "strong", nativeId: `agent:${index}` },
  })) as unknown as OrchestrationV2Subagent[];
  const note = restartResumableSubagentsNote(tasks);
  assert.isDefined(note);
  for (const task of tasks) {
    assert.include(note, `SendMessage to '${task.nativeTaskRef?.nativeId}'`);
  }
  assert.notInclude(note, tasks[0]!.title!);
});

it("tells the next completed turn about pull request watches Stop ended, once", () => {
  const at = (minute: number) => DateTime.makeUnsafe(`2026-10-03T10:0${minute}:00.000Z`);
  const iso = (minute: number) => DateTime.formatIso(at(minute));
  const watch = (extra: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
    startedAt: iso(0),
    headSha: "abc123",
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: iso(0),
    remarkIds: [],
    conflicting: false,
    wakes: 0,
    ...extra,
  });
  const pr = (
    number: number,
    extra: Partial<ThreadPullRequestLink> = {},
  ): ThreadPullRequestLink => ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    source: "created",
    linkedAt: iso(0),
    snapshot: null,
    stack: null,
    ...extra,
  });
  const stopped = pr(147, { endedWatch: watch({ stoppedAt: iso(1) }) });
  const pullRequests = [
    stopped,
    pr(148, { endedWatch: watch() }),
    pr(149, { watch: watch(), endedWatch: watch({ stoppedAt: iso(1) }) }),
    pr(150, {
      endedWatch: watch({ stoppedAt: iso(1) }),
      snapshot: {
        state: "merged",
        title: "Merged",
        headBranch: "feat/a",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: iso(1),
      },
    }),
    pr(151, { source: "stack-dismissed", endedWatch: watch({ stoppedAt: iso(1) }) }),
  ];
  const initial = run(1, claudeThread, { requestedAt: at(0) });
  const pending = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    providerThreadId = claudeThread,
    compactionMessageIds: ReadonlySet<string> = new Set(),
  ) =>
    pendingStoppedPullRequestWatches({
      providerThreadId,
      runs,
      providerTurns: runs.map(turnFor),
      attempts: runs.map((source) => ({ id: source.activeAttemptId!, runId: source.id })),
      pullRequests,
      compactionMessageIds,
    });

  assert.deepEqual(pending([initial]), [stopped]);
  assert.equal(
    stoppedPullRequestWatchesNote([stopped]).split("\n")[1],
    "- #147 (https://github.com/acme/app/pull/147)",
  );
  // A /clear turn starts a fresh provider thread after Stop and never saw the old watch.
  assert.deepEqual(
    pending([initial, run(2, codexThread, { requestedAt: at(2) })], codexThread),
    [],
  );
  // A compaction turn after Stop does not count as telling the agent.
  const compact = run(2, claudeThread, { requestedAt: at(2) });
  assert.deepEqual(pending([initial, compact], claudeThread, new Set([compact.userMessageId])), [
    stopped,
  ]);
  assert.deepEqual(pending([initial, run(2, claudeThread, { requestedAt: at(2) })]), []);
  // Rolling back the only pre-stop run leaves no conversation that knew about the watch.
  assert.deepEqual(pending([{ ...initial, status: "rolled_back" }]), []);
});

it("tells the next turn only after a failed run whose turn T3 interrupted", () => {
  const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1000);
  const started = (ordinal: number, extra: Partial<OrchestrationV2Run> = {}) =>
    run(ordinal, claudeThread, {
      startedAt: at(ordinal),
      completedAt: at(ordinal + 0.5),
      ...extra,
    });
  const turn = (source: OrchestrationV2Run, status: "interrupted" | "failed") => ({
    runAttemptId: source.activeAttemptId!,
    ordinal: source.ordinal,
    status,
  });
  const failed = started(1, { status: "failed" });
  const next = run(2, claudeThread, { status: "starting", startedAt: at(2), completedAt: null });
  const told = (runs: ReadonlyArray<OrchestrationV2Run>, status: "interrupted" | "failed") =>
    previousTurnInterruptedOnFailure({
      run: runs.at(-1)!,
      runs,
      providerTurns: runs.filter((source) => source.id === failed.id).map((s) => turn(s, status)),
    });

  assert.isTrue(told([failed, next], "interrupted"));
  // The provider failed the turn itself, so nothing was presented as the user's.
  assert.isFalse(told([failed, next], "failed"));
  // A user Stop interrupts the run, not fails it.
  assert.isFalse(
    previousTurnInterruptedOnFailure({
      run: next,
      runs: [started(1, { status: "interrupted" }), next],
      providerTurns: [turn(failed, "interrupted")],
    }),
  );
  const later = run(3, claudeThread, { status: "starting", startedAt: at(3), completedAt: null });
  assert.isFalse(told([failed, started(2), later], "interrupted"));
});

it("computes per-task bounded backoff for delegated completion wakes that fail before prompt delivery", () => {
  const parent = run(1, codexThread);
  const taskA = NodeId.make("node:delegated-task:a");
  const taskB = NodeId.make("node:delegated-task:b");
  const taskC = NodeId.make("node:delegated-task:c");
  const deliveryRun = (ordinal: number, status: "failed" | "interrupted" = "failed") =>
    run(ordinal, codexThread, {
      status,
      rootNodeId: null,
      startedAt: DateTime.makeUnsafe(ordinal * 1_000),
      completedAt: DateTime.makeUnsafe(ordinal * 1_000),
    });
  const deliveryMessage = (
    ordinal: number,
    generation: number,
    taskIds: ReadonlyArray<NodeId>,
  ) => ({
    id: MessageId.make(`message:${ordinal}`),
    delegatedCompletion: { parentRunId: parent.id, generation, taskIds },
  });
  const errorItem = (
    runId: RunId,
    failureClass: "provider_error" | "usage_limit" | "permission_error" | "validation_error",
  ) =>
    ({
      id: TurnItemId.make(`item:err:${runId}`),
      runId,
      nodeId: null,
      ordinal: 1,
      status: "failed",
      updatedAt: DateTime.makeUnsafe(1_000),
      type: "error",
      failure: { class: failureClass, message: failureClass },
    }) as unknown as OrchestrationV2TurnItem;

  const attempt1 = deliveryRun(2);
  const attempt2 = deliveryRun(3);
  const attempt3 = deliveryRun(4);
  const messages = [
    deliveryMessage(2, 1, [taskA]),
    deliveryMessage(3, 2, [taskA]),
    deliveryMessage(4, 3, [taskA]),
  ];

  // Prompt never accepted -> 5s, 30s, then stop.
  assert.isTrue(delegatedDeliveryFailedBeforePrompt(attempt1, []));
  assert.deepEqual(
    delegatedDeliveryStartRetry(attempt1, parent.id, [taskA], {
      runs: [parent, attempt1],
      messages,
      providerTurns: [],
      turnItems: [errorItem(attempt1.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskA]), delayMs: 5_000 },
  );
  assert.deepEqual(
    delegatedDeliveryStartRetry(attempt2, parent.id, [taskA], {
      runs: [parent, attempt1, attempt2],
      messages,
      providerTurns: [{ runAttemptId: attempt2.activeAttemptId, promptDropped: true }],
      turnItems: [errorItem(attempt2.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskA]), delayMs: 30_000 },
  );
  assert.isUndefined(
    delegatedDeliveryStartRetry(attempt3, parent.id, [taskA], {
      runs: [parent, attempt1, attempt2, attempt3],
      messages,
      providerTurns: [],
      turnItems: [errorItem(attempt3.id, "provider_error")],
    }),
  );

  // Interrupted turns only retry when the provider explicitly reported promptDropped.
  const interruptedRun = deliveryRun(2, "interrupted");
  assert.isFalse(delegatedDeliveryFailedBeforePrompt(interruptedRun, []));
  assert.isFalse(
    delegatedDeliveryFailedBeforePrompt(interruptedRun, [
      { runAttemptId: interruptedRun.activeAttemptId },
    ]),
  );
  assert.isTrue(
    delegatedDeliveryFailedBeforePrompt(interruptedRun, [
      { runAttemptId: interruptedRun.activeAttemptId, promptDropped: true },
    ]),
  );
  assert.deepEqual(
    delegatedDeliveryStartRetry(interruptedRun, parent.id, [taskA], {
      runs: [parent, interruptedRun],
      messages,
      providerTurns: [{ runAttemptId: interruptedRun.activeAttemptId, promptDropped: true }],
      turnItems: [],
    }),
    { retryTaskIds: new Set([taskA]), delayMs: 5_000 },
  );

  // Delivered provider turn must not retry.
  assert.isFalse(
    delegatedDeliveryFailedBeforePrompt(attempt1, [{ runAttemptId: attempt1.activeAttemptId }]),
  );
  assert.isUndefined(
    delegatedDeliveryStartRetry(attempt1, parent.id, [taskA], {
      runs: [parent, attempt1],
      messages,
      providerTurns: [{ runAttemptId: attempt1.activeAttemptId }],
      turnItems: [],
    }),
  );

  // Non-retryable failure classes must not retry.
  for (const failureClass of ["usage_limit", "permission_error", "validation_error"] as const) {
    assert.isUndefined(
      delegatedDeliveryStartRetry(attempt1, parent.id, [taskA], {
        runs: [parent, attempt1],
        messages,
        providerTurns: [],
        turnItems: [errorItem(attempt1.id, failureClass)],
      }),
    );
  }

  // A sibling joining an exhausted task's batch keeps its own retry budget while the exhausted task stops.
  const sharedBatchAttempt = deliveryRun(4);
  assert.deepEqual(
    delegatedDeliveryStartRetry(sharedBatchAttempt, parent.id, [taskA, taskB], {
      runs: [parent, attempt1, attempt2, sharedBatchAttempt],
      messages: [
        deliveryMessage(2, 1, [taskA]),
        deliveryMessage(3, 2, [taskA]),
        deliveryMessage(4, 3, [taskA, taskB]),
      ],
      providerTurns: [],
      turnItems: [errorItem(sharedBatchAttempt.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskB]), delayMs: 5_000 },
  );

  // A batch mixing 1-failure and 2-failure tasks keeps both and uses the longer backoff.
  const mixedAttempt1 = deliveryRun(5);
  const mixedAttempt2 = deliveryRun(6);
  assert.deepEqual(
    delegatedDeliveryStartRetry(mixedAttempt2, parent.id, [taskB, taskC], {
      runs: [parent, mixedAttempt1, mixedAttempt2],
      messages: [deliveryMessage(5, 4, [taskC]), deliveryMessage(6, 5, [taskB, taskC])],
      providerTurns: [],
      turnItems: [errorItem(mixedAttempt2.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskB, taskC]), delayMs: 30_000 },
  );
});

const threadId = ThreadId.make("thread:restart");
const runId = RunId.make("run:restart");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("provider-thread:restart");
const sessionId = ProviderSessionId.make("session:restart");
const attemptId = RunAttemptId.make("attempt:restart");

const now = DateTime.makeUnsafe("2026-10-03T12:00:00.000Z");

function makeProjection() {
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("restart-project"),
      providerInstanceId: instanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
    },
    runs: [
      {
        id: runId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6" },
        providerThreadId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        completedAt: null,
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        status: "active",
      },
    ],
    providerSessions: [
      { id: sessionId, driver, providerInstanceId: instanceId, status: "running" },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("turn:restart"),
        providerThreadId,
        runAttemptId: attemptId,
        status: "running",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;
}

it("lets a server rule's snooze hold back only a run that began before it", () => {
  const minutes = (offset: number) => DateTime.add(now, { minutes: offset });
  const blocked = (
    run: { requestedAt: DateTime.Utc; startedAt: DateTime.Utc | null },
    snooze: {
      snoozedAt: DateTime.Utc | null;
      snoozedUntil: DateTime.Utc;
      ruleSnoozedUntil?: DateTime.Utc | null;
    },
  ) => {
    const base = makeProjection();
    const thread = { ...base.thread, ...snooze };
    const live = { ...base, thread, runs: [{ ...base.runs[0]!, ...run }] };
    const cutOff = { ...live.runs[0]!, status: "cancelled" as const };
    const after = {
      ...live,
      providerTurns: [{ ...base.providerTurns[0]!, status: "cancelled" as const }],
    };
    const result = restartContinuationBlocked(after, cutOff, now, false);
    if (run.startedAt !== null)
      assert.equal(restartContinuationRun(live, now) === undefined, result);
    return result;
  };
  const standing = {
    snoozedAt: minutes(-30),
    snoozedUntil: minutes(60),
    ruleSnoozedUntil: minutes(60),
  };
  const later = { requestedAt: minutes(-20), startedAt: minutes(-20) };
  for (const ruleSnoozedUntil of [undefined, null, minutes(30)])
    assert.isTrue(
      blocked(later, { ...standing, ruleSnoozedUntil } as typeof standing),
      "a person's snooze holds every run",
    );
  assert.isFalse(blocked({ requestedAt: minutes(-20), startedAt: minutes(-20) }, standing));
  assert.isFalse(blocked({ requestedAt: minutes(-40), startedAt: minutes(-20) }, standing));
  assert.isFalse(blocked({ requestedAt: minutes(-20), startedAt: null }, standing));
  assert.isTrue(blocked({ requestedAt: minutes(-40), startedAt: minutes(-40) }, standing));
  assert.isTrue(
    blocked(
      { requestedAt: minutes(-20), startedAt: minutes(-20) },
      { ...standing, snoozedAt: null },
    ),
  );
  assert.isFalse(
    blocked(
      { requestedAt: minutes(-40), startedAt: minutes(-40) },
      { snoozedAt: minutes(-30), snoozedUntil: minutes(-1) },
    ),
  );
});

it.effect.each([
  ["completed", false],
  ["completed", true],
] as const)(
  "wakes a %s run whose awaited monitor the restart cancelled, with the note as its prompt (adopted: %s)",
  ([status, adopted]) =>
    Effect.gen(function* () {
      const base = makeProjection();
      const monitor = {
        kind: "monitor" as const,
        label: "Watch CI run 42",
        awaited: true as const,
      };
      const shell = { kind: "shell" as const, label: "vp run dev" };
      // An adopted monitor is still running, so recovery neither cancels nor notes it.
      const work = adopted ? [shell] : [monitor, shell];
      const projection = {
        ...base,
        runs: [{ ...base.runs[0]!, status, restartCancelledBackgroundWork: work }],
        providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
        providerThreads: [
          {
            ...base.providerThreads[0]!,
            pendingBackgroundTasks: adopted
              ? [
                  {
                    taskId: "bg-ci",
                    kind: "monitor",
                    description: "Watch CI run 42",
                    awaited: true,
                  },
                ]
              : [],
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const commands: Parameters<
        ThreadManagementService.ThreadManagementService["Service"]["dispatch"]
      >[0][] = [];
      yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(projection),
              recoverDelegatedTask: () => Effect.void,
              dispatch: (command) => {
                commands.push(command);
                return Effect.succeed({ storedEvents: [] } as never);
              },
            }),
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          ),
        ),
      );
      if (adopted) {
        assert.deepEqual(commands, []);
        return;
      }
      assert.lengthOf(commands, 1);
      const command = commands[0]!;
      assert.equal(command.type, "message.dispatch");
      if (command.type !== "message.dispatch") return;
      assert.equal(command.restartContinuationOfRunId, runId);
      assert.include(command.text, "- monitor: Watch CI run 42");
      assert.include(command.text, "- shell: vp run dev");
    }),
);

const continuationDispatches = (
  projection: OrchestrationV2ThreadProjection,
  sourceRunId: RunId = runId,
  continuedThreadId: ThreadId = threadId,
) =>
  Effect.gen(function* () {
    const dispatches: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
    yield* continueRestartedRun({ threadId: continuedThreadId, sourceRunId }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            recoverDelegatedTask: () => Effect.void,
            dispatch: (command) => {
              if (command.type === "message.dispatch") dispatches.push(command);
              return Effect.succeed({ storedEvents: [] } as never);
            },
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    return dispatches;
  });

const continuationTexts = (projection: OrchestrationV2ThreadProjection) =>
  continuationDispatches(projection).pipe(
    Effect.map((dispatches) => dispatches.map((command) => command.text)),
  );

const withThreadId = (projection: OrchestrationV2ThreadProjection, id: string) => {
  const appThreadId = ThreadId.make(id);
  return {
    ...projection,
    thread: { ...projection.thread, id: appThreadId },
    providerThreads: projection.providerThreads.map((providerThread) => ({
      ...providerThread,
      appThreadId,
    })),
  } as OrchestrationV2ThreadProjection;
};

const seatThreadId = "thread:dp-pair:dpi-0123456789abcdef0123456789abcdef01234567";
const lookalikeThreadIds = ["thread:dp-pair-notes", "thread:restart:dp-pair:x"];

it("never restarts a leftover dispatch pair seat", () => {
  assert.isUndefined(restartContinuationRun(withThreadId(makeProjection(), seatThreadId), now));
  for (const id of lookalikeThreadIds)
    assert.equal(restartContinuationRun(withThreadId(makeProjection(), id), now)?.id, runId, id);
});

it.effect("sends no continue prompt to a dispatch pair seat that a restart cut", () =>
  Effect.gen(function* () {
    const seat = withThreadId(cutMidTurn(), seatThreadId);
    assert.deepEqual(yield* continuationDispatches(seat, runId, ThreadId.make(seatThreadId)), []);
    assert.lengthOf(yield* continuationDispatches(cutMidTurn()), 1);
    for (const id of lookalikeThreadIds)
      assert.lengthOf(
        yield* continuationDispatches(withThreadId(cutMidTurn(), id), runId, ThreadId.make(id)),
        1,
        id,
      );
  }),
);

const cutMidTurn = (extra: Record<string, unknown> = {}) => {
  const base = makeProjection();
  return {
    ...base,
    runs: [
      {
        ...base.runs[0]!,
        status: "cancelled",
        completedAt: now,
        userMessageId: MessageId.make("message:user"),
        ...extra,
      },
    ],
    providerTurns: [{ ...base.providerTurns[0]!, status: "cancelled" }],
  } as unknown as OrchestrationV2ThreadProjection;
};

it.effect("does not continue a session another process has open", () =>
  Effect.gen(function* () {
    const texts = yield* continuationTexts(cutMidTurn()).pipe(
      Effect.provideService(ExternalSessionHolds, {
        heldBy: () => ({ owner: "terminal", name: null }),
      }),
    );
    assert.deepEqual(texts, []);
    assert.lengthOf(yield* continuationTexts(cutMidTurn()), 1);
  }),
);

const CONTINUE_TEXT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

const withAdoptedRoster = (projection: OrchestrationV2ThreadProjection) =>
  ({
    ...projection,
    providerThreads: [
      {
        ...projection.providerThreads[0]!,
        pendingBackgroundTasks: [
          { taskId: "bg-shell", kind: "command", description: "npm test", awaited: true },
          { taskId: "bg-deploy", kind: "monitor", description: "Watch deploy" },
          { taskId: "agent-1", kind: "subagent", description: "Explore" },
        ],
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;

it.effect(
  "tells a cut running run which background work is still running before it continues",
  () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* continuationTexts(withAdoptedRoster(cutMidTurn())), [
        [
          "Note: the RuCode server restarted. This background work is still running; RuCode will wake you when it finishes, so do not restart it:",
          "- shell: npm test (id bg-shell)",
          "- monitor: Watch deploy (id bg-deploy)",
          "",
          CONTINUE_TEXT,
        ].join("\n"),
      ]);
      const lost = [{ kind: "subagent" as const, label: "Explore (id agent-1)" }];
      const [withLostWork] = yield* continuationTexts(
        withAdoptedRoster(cutMidTurn({ restartCancelledBackgroundWork: lost })),
      );
      assert.isTrue(
        withLostWork?.startsWith(
          "Note: the RuCode server restarted. This background work is still running;",
        ),
      );
      assert.include(
        withLostWork,
        "\n\nNote: the RuCode server restarted, and this background work was cancelled",
      );
      assert.include(withLostWork, "- subagent: Explore (id agent-1)");
    }),
);

it.effect("promises no wake for work left behind when the agent runtime exited", () =>
  Effect.gen(function* () {
    const dispatches: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
    yield* continueRestartedRun({ threadId, sourceRunId: runId, cause: "provider_exit" }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(withAdoptedRoster(cutMidTurn())),
            recoverDelegatedTask: () => Effect.void,
            dispatch: (command) => {
              if (command.type === "message.dispatch") dispatches.push(command);
              return Effect.succeed({ storedEvents: [] } as never);
            },
          }),
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
    assert.deepEqual(
      dispatches.map((command) => command.text),
      [CONTINUE_TEXT],
    );
  }),
);

it.effect("keeps a waiting native subagent resumable through graceful shutdown", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const claude = ProviderDriverKind.make("claudeAgent");
    const subagentId = NodeId.make("subagent:resumable");
    let projection = {
      ...base,
      runs: [{ ...base.runs[0]!, status: "waiting" }],
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" }],
      providerSessions: [{ ...base.providerSessions[0]!, driver: claude }],
      providerThreads: [
        {
          ...base.providerThreads[0]!,
          driver: claude,
          status: "idle",
          nativeThreadRef: { driver: claude, nativeId: "claude-session", strength: "strong" },
          pendingBackgroundTasks: [{ kind: "subagent", taskId: "agent:resumable", awaited: true }],
        },
      ],
      subagents: [
        {
          id: subagentId,
          runId,
          providerInstanceId: instanceId,
          origin: "provider_native",
          driver: claude,
          status: "running",
          title: "Investigate",
          result: null,
          nativeTaskRef: { driver: claude, nativeId: "agent:resumable", strength: "strong" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    let resumeRequestedFor: RunId | undefined;
    const settings = ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true });
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          settings,
          SqlitePersistence.layerMemory,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([threadId]),
            getRuntimeRecoveryProjection: () => Effect.succeed(projection),
            endDeletedThreadProviderWork: Effect.void,
          }),
          Layer.mock(EventSink.EventSinkV2)({
            writeWithEffects: ({ effects }) =>
              Effect.sync(() => {
                const request = effects?.[0]?.request;
                if (request?.type === "provider-runtime.continue") {
                  resumeRequestedFor = request.sourceRunId;
                }
                return {} as never;
              }),
            commitCommand: ({ events }) =>
              Effect.sync(() => {
                const run = events.find((event) => event.type === "run.updated");
                const subagent = events.find((event) => event.type === "subagent.updated");
                const providerThread = events.find(
                  (event) => event.type === "provider-thread.updated",
                );
                const session = events.find((event) => event.type === "provider-session.updated");
                projection = {
                  ...projection,
                  runs: run === undefined ? projection.runs : [run.payload],
                  subagents: subagent === undefined ? projection.subagents : [subagent.payload],
                  providerThreads:
                    providerThread === undefined
                      ? projection.providerThreads
                      : [providerThread.payload],
                  providerSessions:
                    session?.type === "provider-session.updated"
                      ? [session.payload]
                      : projection.providerSessions,
                };
                return { committed: true, cancelledEffectCount: 0 } as never;
              }),
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            listByCommandId: () => Effect.succeed([]),
            cancelUnsettled: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.prepareForShutdown;
    yield* recovery.reconcile("shutdown");
    yield* recovery.reconcile("startup");
    assert.equal(resumeRequestedFor, runId);
    assert.equal(projection.runs[0]?.status, "waiting");
    assert.equal(projection.subagents[0]?.status, "waiting");

    const messages: string[] = [];
    yield* continueRestartedRun({ threadId, sourceRunId: runId }).pipe(
      Effect.provide(
        Layer.merge(
          settings,
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(projection),
            recoverDelegatedTask: () => Effect.void,
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "message.dispatch") messages.push(command.text);
                return { storedEvents: [] } as never;
              }),
          }),
        ),
      ),
    );
    assert.lengthOf(messages, 1);
    assert.include(messages[0], "SendMessage to 'agent:resumable'");
  }),
);

it.effect("resumes subagents alongside cancelled work and limits retries", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const claude = ProviderDriverKind.make("claudeAgent");
    const prepared = {
      ...base.runs[0]!,
      startedAt: now,
      completedAt: now,
      status: "completed" as const,
      restartCancelledBackgroundWork: [
        { kind: "monitor" as const, label: "Watch deployment", awaited: true as const },
      ],
    };
    const runs: OrchestrationV2ThreadProjection["runs"][number][] = [prepared];
    const projection: OrchestrationV2ThreadProjection = {
      ...base,
      runs,
      providerTurns: [{ ...base.providerTurns[0]!, status: "completed" as const }],
      providerThreads: [
        {
          ...base.providerThreads[0]!,
          driver: claude,
          nativeThreadRef: {
            driver: claude,
            nativeId: "claude-session",
            strength: "strong" as const,
          },
        },
      ],
      subagents: [
        {
          id: NodeId.make("subagent:resumable"),
          runId,
          providerInstanceId: instanceId,
          origin: "provider_native",
          driver: claude,
          status: "waiting",
          title: "Investigate",
          result: null,
          nativeTaskRef: { driver: claude, nativeId: "agent:resumable", strength: "strong" },
        } as unknown as OrchestrationV2ThreadProjection["subagents"][number],
      ],
    } satisfies OrchestrationV2ThreadProjection;
    const messages: Extract<OrchestrationV2Command, { type: "message.dispatch" }>[] = [];
    const continueRun = (sourceRunId: RunId) =>
      continueRestartedRun({ threadId, sourceRunId }).pipe(
        Effect.provide(
          Layer.merge(
            ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(projection),
              recoverDelegatedTask: () => Effect.void,
              dispatch: (command) =>
                Effect.sync(() => {
                  if (command.type === "message.dispatch") messages.push(command);
                  return { storedEvents: [] } as never;
                }),
            }),
          ),
        ),
      );
    yield* continueRun(runId);
    assert.lengthOf(messages, 1);
    assert.equal(messages[0]?.restartContinuationOfRunId, runId);
    assert.include(messages[0]?.text ?? "", "SendMessage to 'agent:resumable'");
    assert.include(messages[0]?.text ?? "", "- monitor: Watch deployment");
    for (const ordinal of [2, 3, 4]) {
      const previous = runs.at(-1)!;
      runs.push({
        ...prepared,
        id: RunId.make(`run:crashed:${ordinal}`),
        ordinal,
        restartContinuationOfRunId: previous.id,
        status: "cancelled",
      });
    }
    yield* continueRun(projection.runs.at(-1)!.id);
    assert.lengthOf(messages, 1);
  }),
);
