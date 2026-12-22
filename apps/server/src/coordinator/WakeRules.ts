// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import {
  CoordinatorError,
  RuleId,
  type CoordinatorRuleState,
  type CoordinatorSource,
  type CoordinatorThreadRecord,
  type DispatchRunView,
  type Fact,
  type FrictionFlag,
  type HostView,
  type IsoDateTime,
  type MessageId,
  type ModelMix,
  type RuleEffect,
  type RunId,
  type RuntimeRequestId,
  ThreadId,
  type RemoteThread,
  type PeerReportResult,
  type WakeItem,
} from "@t3tools/contracts";
import { readFact } from "@t3tools/shared/coordinator";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { CoordinatorCalls, type CallChange } from "./CoordinatorCalls.ts";
import {
  CoordinatorGrant,
  nowIso,
  startOfLocalDay,
  storeFailed,
  truncate,
  type GrantCaller,
} from "./CoordinatorGrant.ts";
import { CoordinatorRegistry, type RegistryChange } from "./CoordinatorRegistry.ts";
import { DispatchFeedIngest, type DispatchFeedChange } from "./DispatchFeedIngest.ts";
import { StandingOrders } from "./StandingOrders.ts";
import { WakeScheduler } from "./WakeScheduler.ts";

interface WakeThread {
  readonly title: string;
  readonly parentThreadId: ThreadId | null;
  readonly worktreePath: string | null;
}

export interface OpenThreadQuestion {
  readonly runId: RunId;
  readonly text: string;
}

/**
 * What the rules observe beyond the coordinator's own services. The snapshot reads the same host,
 * flags and model mix, so whoever builds it supplies these instead of sampling twice.
 */
export class WakeInputs extends Context.Service<
  WakeInputs,
  {
    readonly thread: (threadId: ThreadId) => Effect.Effect<WakeThread | null>;
    /** What the thread's messages still ask, oldest first; empty unless this coordinator runs it. */
    readonly openQuestions: (
      threadId: ThreadId,
      coordinatorThreadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<OpenThreadQuestion>>;
    /** The newest request for input the thread's run still waits on. */
    readonly pendingInputRequest: (threadId: ThreadId) => Effect.Effect<RuntimeRequestId | null>;
    readonly machine: Effect.Effect<Fact<HostView>>;
    /** Null while the flags file is unreadable. */
    readonly flags: Effect.Effect<ReadonlyArray<FrictionFlag> | null>;
    readonly modelMix: Effect.Effect<Fact<ModelMix>>;
  }
>()("t3/coordinator/WakeRules/WakeInputs") {}

export class WakeRules extends Context.Service<
  WakeRules,
  {
    /** Follows every change source and checks the clock-driven rules every 30 s. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly states: Effect.Effect<ReadonlyArray<CoordinatorRuleState>, CoordinatorError>;
    readonly peerReport: (
      report: RemoteThread,
    ) => Effect.Effect<PeerReportResult, CoordinatorError>;
    readonly agentMessage: (
      item: WakeItem,
      messageId: MessageId,
    ) => Effect.Effect<void, CoordinatorError>;
    /** Person only. */
    readonly setEffect: (
      caller: GrantCaller,
      ruleId: RuleId,
      effect: RuleEffect,
    ) => Effect.Effect<void, CoordinatorError>;
    /** Person only; a null `until` lifts the snooze. */
    readonly snooze: (
      caller: GrantCaller,
      ruleId: RuleId,
      until: IsoDateTime | null,
    ) => Effect.Effect<void, CoordinatorError>;
  }
>()("t3/coordinator/WakeRules") {}

const DEFAULT_EFFECTS: { readonly [Id in RuleId]: RuleEffect } = {
  "thread-failed": "now",
  "usage-limit-hit": "now",
  "thread-asks-question": "now",
  "decision-opened": "now",
  "machine-overloaded": "now",
  "process-silent": "now",
  "person-acted-on-call": "now",
  "idle-nothing-to-wait-on": "batch",
  "test-run-under-share": "batch",
  "pull-request-green-in-grant": "batch",
  "deadline-passed": "batch",
  "routing-drift": "batch",
  "thread-spend": "batch",
  "person-messaged-thread": "batch",
  "agent-message": "batch",
  "watch-due": "batch",
  "friction-flag-opened": "batch",
  "pause-reached-end": "panel",
};

const TICK = "30 seconds";
const FAILURE_RESTORE_WINDOW_MS = 24 * 60 * 60 * 1000;
const SUMMARY_MAX = 160;
/** Wire budget for the panel: the newest fires of each rule today. */
const FIRES_TODAY_PER_RULE = 50;
const FIRES_LISTING_LIMIT = 2000;
const LOAD_SUSTAINED_MS = 2 * 60_000;
const MEMORY_OVERLOADED = 0.9;
const DISK_OVERLOADED = 0.95;
const UNDER_SHARE = 0.25;
const UNDER_SHARE_MS = 10 * 60_000;
const TOP_JOBS = 3;
const HOUR_MS = 60 * 60_000;
const OVERLOAD_LASTING_MS = 15 * 60_000;
const OVERLOADS_PER_HOUR = 3;
/** The model mix covers 24 hours, so a correction shows in full only after that long. */
const DRIFT_REPEAT_MS = 24 * HOUR_MS;
/** Of 74 threads recorded by 2026-12-22, 48 cost under $30 and 24 passed this. */
const FIRST_SPEND_MARK_USD = 50;
const CEILING_NEAR = 0.8;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const clock = (iso: string) =>
  Option.match(DateTime.make(iso), {
    onNone: () => iso,
    onSome: (time) => `${DateTime.formatIso(time).slice(11, 16)}Z`,
  });
const sameDir = (left: string, right: string) =>
  left.replace(/\/+$/, "") === right.replace(/\/+$/, "");
const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;

interface Fire {
  readonly ruleId: RuleId;
  readonly threadId: ThreadId | null;
  readonly threadTitle: string | null;
  readonly kind: string;
  readonly text: string;
  readonly source: CoordinatorSource;
  readonly observedAt: IsoDateTime;
  /** Threads whose hold silences this fire; the subject thread when absent. */
  readonly heldBy?: ReadonlyArray<ThreadId>;
  /** A condition that fires once ever, recorded under this key so a restart cannot repeat it. */
  readonly onceKey?: string;
  /** Shown on the panel but never wakes, whatever the rule's effect: the coordinator caused it. */
  readonly panelOnly?: boolean;
}

type RuleState = CoordinatorStore.CoordinatorRecordBody<"rule-state">;

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const registry = yield* CoordinatorRegistry;
  const ingest = yield* DispatchFeedIngest;
  const calls = yield* CoordinatorCalls;
  const orders = yield* StandingOrders;
  const grant = yield* CoordinatorGrant;
  const scheduler = yield* WakeScheduler;
  const inputs = yield* WakeInputs;
  const startedAt = yield* nowIso;
  const lastReadAt = new Map<RuleId, IsoDateTime>();

  const requirePerson = (caller: GrantCaller) =>
    caller.kind === "person"
      ? Effect.void
      : Effect.fail(
          new CoordinatorError({ reason: "grant_refused", detail: "only the person edits rules" }),
        );

  const defaultRuleState = (id: RuleId) => ({
    id,
    effect: DEFAULT_EFFECTS[id],
    defaultEffect: DEFAULT_EFFECTS[id],
    snoozedUntil: null,
    lastFiredAt: null,
  });

  /** A stored effect equal to its stored default was never overridden, so it follows the table. */
  const readRuleState = Effect.fnUntraced(function* (ruleId: RuleId) {
    const stored = yield* store
      .getRecord("rule-state", ruleId)
      .pipe(Effect.catchTags({ PersistenceDecodeError: () => Effect.succeed(null) }));
    if (stored === null) {
      return {
        state: defaultRuleState(ruleId),
        unreadableSince: lastReadAt.get(ruleId) ?? startedAt,
      };
    }
    lastReadAt.set(ruleId, yield* nowIso);
    const defaultEffect = DEFAULT_EFFECTS[ruleId];
    const state = Option.match(stored, {
      onNone: () => defaultRuleState(ruleId),
      onSome: ({ body }) => ({
        ...body,
        effect: body.effect === body.defaultEffect ? defaultEffect : body.effect,
        defaultEffect,
      }),
    });
    return { state, unreadableSince: undefined };
  });

  const putRuleState = (state: RuleState, now: IsoDateTime) =>
    store.putRecord({
      kind: "rule-state",
      id: state.id,
      status: null,
      threadId: null,
      createdAt: now,
      updatedAt: now,
      body: state,
    });

  const recordOf = (threadId: ThreadId) =>
    registry.record(threadId).pipe(
      Effect.map((record): CoordinatorThreadRecord | null => record),
      Effect.catchIf(
        (error) => error.reason === "not_found",
        () => Effect.succeed(null),
      ),
    );

  const holdActive = (record: CoordinatorThreadRecord | null, nowMs: number) =>
    record?.hold != null && Date.parse(record.hold.until) > nowMs;

  const recordFire = Effect.fn("WakeRules.recordFire")(function* (
    input: Pick<Fire, "ruleId" | "threadId" | "threadTitle" | "source" | "panelOnly">,
    recordId: string,
    text: string,
    nowMs: number,
    held = false,
  ) {
    const now = yield* nowIso;
    const { state, unreadableSince } = yield* readRuleState(input.ruleId);
    const snoozed = state.snoozedUntil !== null && Date.parse(state.snoozedUntil) > nowMs;
    const outcome = held ? "held" : snoozed ? "snoozed" : input.panelOnly ? "panel" : state.effect;
    yield* store.putRecord({
      kind: "rule-fire",
      id: recordId,
      status: outcome,
      threadId: input.threadId,
      createdAt: now,
      updatedAt: now,
      body: {
        ruleId: input.ruleId,
        at: now,
        threadId: input.threadId,
        summary: truncate(`${input.threadTitle ?? "host"}: ${text}`, SUMMARY_MAX),
        source: input.source,
      },
    });
    if (unreadableSince === undefined) {
      yield* putRuleState({ ...state, lastFiredAt: now }, now);
    }
    return outcome;
  });

  const fire = Effect.fn("WakeRules.fire")(function* (input: Fire) {
    const nowMs = yield* Clock.currentTimeMillis;
    if (input.ruleId !== "pause-reached-end") {
      for (const threadId of input.heldBy ?? (input.threadId === null ? [] : [input.threadId])) {
        if (holdActive(yield* recordOf(threadId), nowMs)) return;
      }
    }
    const recordId =
      input.onceKey === undefined
        ? `fire_${NodeCrypto.randomUUID()}`
        : `fire_once:${input.ruleId}:${input.onceKey}`;
    if (input.onceKey !== undefined) {
      const seen = yield* store.getRecord("rule-fire", recordId).pipe(Effect.mapError(storeFailed));
      if (Option.isSome(seen)) return;
    }
    const text = truncate(oneLine(input.text), SUMMARY_MAX);
    const outcome = yield* store
      .inTransaction(recordFire(input, recordId, text, nowMs))
      .pipe(Effect.mapError(storeFailed));
    if (outcome !== "now" && outcome !== "batch") return;
    yield* scheduler.enqueue(
      {
        ruleId: input.ruleId,
        threadId: input.threadId,
        threadTitle: input.threadTitle,
        fact: { kind: input.kind, text },
        source: input.source,
        observedAt: input.observedAt,
        count: 1,
      },
      outcome === "now",
    );
  });

  const peerReport = Effect.fn("WakeRules.peerReport")(function* (report: RemoteThread) {
    const id = `${report.environmentId}:${report.threadId}`;
    const item: WakeItem = {
      ruleId: "thread-asks-question",
      threadId: ThreadId.make(id),
      threadTitle: `${report.environmentLabel} · ${report.title}`,
      fact: { kind: "question", text: truncate(oneLine(report.question ?? ""), SUMMARY_MAX) },
      source: "status-tool",
      observedAt: report.reportedAt,
      count: 1,
    };
    let woke = false;
    // The report and the pending question must commit together or a retry could lose the wake.
    yield* scheduler.enqueueByRule(
      item,
      Effect.gen(function* () {
        const previous = Option.getOrNull(yield* store.getRecord("remote-thread", id));
        if (previous && previous.body.environmentId !== report.environmentId) {
          return yield* new CoordinatorError({
            reason: "grant_refused",
            detail: "That thread belongs to another linked environment.",
          });
        }
        const newQuestion = report.question !== null && report.question !== previous?.body.question;
        if (
          previous &&
          ((previous.status === "released" && !newQuestion) ||
            Date.parse(previous.body.reportedAt) > Date.parse(report.reportedAt))
        )
          return "queued" as const;
        const now = yield* nowIso;
        yield* store.putRecord({
          kind: "remote-thread",
          id,
          threadId: report.threadId,
          status: "active",
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          body: report,
        });
        if (!newQuestion) return "queued" as const;
        const outcome = yield* recordFire(
          item,
          `fire_${NodeCrypto.randomUUID()}`,
          item.fact.text,
          yield* Clock.currentTimeMillis,
        );
        woke = outcome === "now";
        return outcome === "now" || outcome === "batch" ? outcome : ("queued" as const);
      }).pipe(
        Effect.mapError((error) =>
          error._tag === "CoordinatorError" ? error : storeFailed(error),
        ),
      ),
    );
    return { woke };
  });

  const agentMessage = Effect.fn("WakeRules.agentMessage")((item: WakeItem, messageId: MessageId) =>
    scheduler.enqueueByRule(
      item,
      Effect.gen(function* () {
        const recordId = `fire_once:agent-message:${messageId}`;
        const seen = yield* store
          .getRecord("rule-fire", recordId)
          .pipe(Effect.mapError(storeFailed));
        if (Option.isSome(seen)) return "queued";
        const nowMs = yield* Clock.currentTimeMillis;
        const held = item.threadId !== null && holdActive(yield* recordOf(item.threadId), nowMs);
        const outcome = yield* recordFire(item, recordId, item.fact.text, nowMs, held).pipe(
          Effect.mapError(storeFailed),
        );
        return outcome === "now" ? "now" : "batch";
      }),
    ),
  );

  const titleOf = (threadId: ThreadId) =>
    Effect.map(inputs.thread(threadId), (thread) => thread?.title ?? null);

  const onThreadFailed = Effect.fnUntraced(function* (
    change: Extract<RegistryChange, { kind: "thread-run-failed" }>,
  ) {
    const thread = yield* inputs.thread(change.threadId);
    const parentId = thread?.parentThreadId ?? null;
    const parent = parentId === null ? null : yield* recordOf(parentId);
    const self = yield* recordOf(change.threadId);
    if (self === null && parent === null) return;
    const title = thread?.title ?? self?.title ?? null;
    const observedAt = yield* nowIso;
    const heldBy = [change.threadId, ...(parent === null ? [] : [parent.threadId])];
    if (change.errorClass === "usage_limit") {
      return yield* fire({
        ruleId: "usage-limit-hit",
        threadId: change.threadId,
        threadTitle: title,
        kind: "usage-limit",
        text:
          change.resetAt === undefined
            ? "hit its provider usage limit"
            : `hit its provider usage limit; it resets at ${clock(change.resetAt)}`,
        source: "rucode-events",
        observedAt,
        heldBy,
      });
    }
    yield* fire({
      ruleId: "thread-failed",
      threadId: change.threadId,
      threadTitle: title,
      kind: parent === null ? "run-failed" : "child-failed",
      text:
        parent === null
          ? "its run failed"
          : `child thread failed; its overseen parent is ${parent.title}`,
      source: "rucode-events",
      observedAt,
      heldBy,
    });
  });

  const onThreadAsks = Effect.fnUntraced(function* (
    change: Extract<RegistryChange, { kind: "thread-needs-input" }>,
  ) {
    const onceId = change.asked?.runId ?? change.requestId;
    yield* fire({
      ruleId: "thread-asks-question",
      threadId: change.threadId,
      threadTitle: yield* titleOf(change.threadId),
      kind: "question",
      text:
        change.asked === undefined
          ? "is waiting for an answer to its question"
          : `asks: ${change.asked.text}`,
      source: "rucode-events",
      observedAt: yield* nowIso,
      ...(onceId === undefined ? {} : { onceKey: `${change.threadId}:${onceId}` }),
    });
  });

  /** The hold dropped the wake for what the thread asked meanwhile, and nothing asks again. */
  const askAfterHold = Effect.fnUntraced(function* (threadId: ThreadId) {
    const requestId = yield* inputs.pendingInputRequest(threadId);
    if (requestId !== null) {
      return yield* onThreadAsks({ kind: "thread-needs-input", threadId, requestId });
    }
    const coordinator = yield* registry.coordinatorThreadId;
    if (coordinator === null) return;
    const open = yield* inputs.openQuestions(threadId, coordinator);
    const newest = open.at(-1);
    if (newest === undefined) return;
    yield* onThreadAsks({
      kind: "thread-needs-input",
      threadId,
      asked: { runId: newest.runId, text: open.map(({ text }) => text).join(" / ") },
    });
  });

  const lastChecks = new Map<string, string>();

  const onRegistryChange = Effect.fn("WakeRules.onRegistryChange")(function* (
    change: RegistryChange,
  ) {
    switch (change.kind) {
      case "thread-run-failed":
        return yield* onThreadFailed(change);
      case "thread-needs-input":
        return yield* onThreadAsks(change);
      case "coordinator-addressed":
        return yield* scheduler.replan;
      case "status-reported": {
        if (change.needs === "nothing") return;
        const remote = yield* store
          .getRecord("remote-oversight", change.threadId)
          .pipe(Effect.mapError(storeFailed));
        if (Option.isSome(remote) && remote.value.body.releasedAt === null) return;
        const record = yield* recordOf(change.threadId);
        const detail = record?.waitingOn.value?.label;
        return yield* fire({
          ruleId: "thread-asks-question",
          threadId: change.threadId,
          threadTitle: record?.title ?? (yield* titleOf(change.threadId)),
          kind: "status-needs",
          text:
            detail === undefined || detail === change.needs
              ? `reported it needs ${change.needs}`
              : `reported it needs ${change.needs}: ${detail}`,
          source: "status-tool",
          observedAt: yield* nowIso,
        });
      }
      case "person-message":
        return yield* fire({
          ruleId: "person-messaged-thread",
          threadId: change.threadId,
          threadTitle: yield* titleOf(change.threadId),
          kind: "person-message",
          text: "the person sent it a message",
          source: "rucode-events",
          observedAt: change.at,
        });
      case "pull-request-checks": {
        const key = `${change.threadId} ${change.repository}#${change.number}`;
        const previous = lastChecks.get(key);
        lastChecks.set(key, change.checks);
        if (change.checks !== "passing" || previous === "passing") return;
        const record = yield* recordOf(change.threadId);
        const pullRequest = record?.pullRequests.value?.find(
          (candidate) =>
            candidate.number === change.number && candidate.repository === change.repository,
        );
        if (pullRequest !== undefined && pullRequest.state !== "open") return;
        const verdict = yield* grant.check(
          { kind: "person" },
          { action: "merge", repository: change.repository, pullRequest: change.number },
          false,
        );
        if (!verdict.allowed) return;
        return yield* fire({
          ruleId: "pull-request-green-in-grant",
          threadId: change.threadId,
          threadTitle: record?.title ?? (yield* titleOf(change.threadId)),
          kind: "pull-request",
          text: `pull request #${change.number} in ${change.repository} passes its checks and the grant allows merging it`,
          source: "rucode-events",
          observedAt: yield* nowIso,
        });
      }
      case "hold-ended":
        yield* fire({
          ruleId: "pause-reached-end",
          threadId: change.threadId,
          threadTitle: yield* titleOf(change.threadId),
          kind: "hold-ended",
          text: "its pause was lifted",
          source: "coordinator",
          observedAt: yield* nowIso,
        });
        return yield* askAfterHold(change.threadId);
      case "thread-idle": {
        const record = yield* recordOf(change.threadId);
        if (record === null || record.stage.value?.stage === "done") return;
        return yield* fire({
          ruleId: "idle-nothing-to-wait-on",
          threadId: change.threadId,
          threadTitle: record.title,
          kind: "idle",
          text: `idle since ${clock(change.since)} with no background work, no pause and its stage not done`,
          source: "rucode-events",
          observedAt: yield* nowIso,
        });
      }
      case "thread-run-continued":
      case "record-changed":
        return;
    }
  });

  const threadForRun = Effect.fnUntraced(function* (run: DispatchRunView) {
    for (const record of yield* registry.records) {
      if (record.run.value !== null && sameDir(record.run.value.dir, run.dir)) return record;
      const worktree = (yield* inputs.thread(record.threadId))?.worktreePath ?? null;
      if (worktree !== null && sameDir(worktree, run.dir)) return record;
    }
    return null;
  });

  const failures = new Map<string, { run: DispatchRunView; due: number }>();
  const rememberFailure = (run: DispatchRunView) => {
    const key = JSON.stringify([run.dir, run.part, run.wave, run.run, run.lastRowAt]);
    failures.set(key, {
      run,
      due: Date.parse(run.lastRowAt) + Math.max(600, 3 * run.everySeconds) * 1000,
    });
  };

  const restoreFailures = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const cutoff = now - FAILURE_RESTORE_WINDOW_MS;
    for (const { view } of yield* store.listDispatchRuns({ state: "settled" })) {
      const failedAt = Date.parse(view.lastRowAt);
      if (
        failedAt >= cutoff &&
        failedAt <= now &&
        view.role === "wave-run" &&
        (view.outcome === "failed" || view.outcome === "aborted")
      )
        rememberFailure(view);
    }
  });

  const checkFailures = Effect.fn("WakeRules.checkFailures")(function* (nowMs: number) {
    let refreshed = false;
    for (const [key, { run, due }] of failures) {
      if (nowMs < due) continue;
      if (!refreshed) {
        yield* ingest.refresh;
        refreshed = true;
      }
      const recovery = yield* ingest.latestLaunchAfter(
        run.dir,
        run.part,
        run.wave,
        run.lastRowAt,
        DateTime.formatIso(DateTime.makeUnsafe(due)),
      );
      if (recovery === undefined) continue;
      if (recovery === null) {
        const record = yield* threadForRun(run);
        const where = `dispatch part ${run.part} wave ${run.wave}`;
        yield* fire({
          ruleId: "thread-failed",
          threadId: record?.threadId ?? null,
          threadTitle: record?.title ?? where,
          kind: "run-failed",
          text: `${where} failed${run.outcome === null ? "" : ` (${run.outcome})`}`,
          source: "dispatch-feed",
          observedAt: run.lastRowAt,
          onceKey: `dispatch:${key}`,
        });
      }
      failures.delete(key);
    }
  });

  const onDispatchChange = Effect.fn("WakeRules.onDispatchChange")(function* (
    change: DispatchFeedChange,
  ) {
    if (change.kind === "decision-resolved") {
      yield* calls.supersedeForDecision(change.dir, change.decisionId, change.choice);
      return;
    }
    const run = change.run;
    const where = `dispatch part ${run.part} wave ${run.wave}`;
    if (change.kind === "run-failed") {
      rememberFailure(run);
      return;
    }
    if (change.kind === "run-silent") {
      const record = yield* threadForRun(run);
      return yield* fire({
        ruleId: "process-silent",
        threadId: record?.threadId ?? null,
        threadTitle: record?.title ?? where,
        kind: change.kind,
        text: `${where} went silent; its process is ${run.silenceConfirmed ?? "unknown"}`,
        source: "dispatch-feed",
        observedAt: run.lastRowAt,
      });
    }
    if (change.kind === "decision-opened") {
      const record = yield* threadForRun(run);
      const decision = run.openDecisions.at(-1);
      if (record === null || decision === undefined) return;
      return yield* fire({
        ruleId: "decision-opened",
        threadId: record.threadId,
        threadTitle: record.title,
        kind: "dispatch-decision",
        text: `${where} opened a ${decision.kind} decision${decision.needsPerson ? " that needs a person" : ""} (${decision.id} in ${run.dir})`,
        source: "dispatch-feed",
        observedAt: run.lastRowAt,
      });
    }
  });

  // The feed starts before the rules follow it, so an answer it read first is only in its runs.
  const settleAnsweredCalls = Effect.gen(function* () {
    const linked = (yield* calls.open).flatMap(({ status, dispatchDecision, createdAt }) =>
      status === "waits-for-you" && dispatchDecision !== null
        ? [{ ...dispatchDecision, createdAt }]
        : [],
    );
    if (linked.length === 0) return;
    const runs = yield* ingest.runs;
    for (const { dir, id, createdAt } of linked) {
      const settled = runs.some(
        (run) =>
          run.dir === dir &&
          run.resolvedDecisions.some((decision) => decision.id === id && decision.at >= createdAt),
      );
      if (settled) yield* calls.supersedeForDecision(dir, id, null);
    }
  });

  const onCallChange = Effect.fn("WakeRules.onCallChange")(function* (change: CallChange) {
    if (change.kind === "decision-opened") {
      return yield* fire({
        ruleId: "decision-opened",
        threadId: change.threadId,
        threadTitle: change.threadId === null ? null : yield* titleOf(change.threadId),
        kind: "call",
        text: change.question,
        source: "coordinator",
        observedAt: yield* nowIso,
        onceKey: change.callId,
        panelOnly: true,
      });
    }
    if (change.kind !== "person-acted-on-call") return;
    const verb = { approve: "approved", reverse: "asked to reverse", "ask-why": "asked why about" }[
      change.action
    ];
    yield* fire({
      ruleId: "person-acted-on-call",
      threadId: change.threadId,
      threadTitle: change.threadId === null ? null : yield* titleOf(change.threadId),
      kind: change.action,
      text: `the person ${verb} call ${change.callId}`,
      source: "person",
      observedAt: yield* nowIso,
    });
  });

  let loadHighSince: number | null = null;
  let overloadedSince: number | null = null;
  let overloadStarts: ReadonlyArray<number> = [];
  let overloadRepeatedAt: number | null = null;
  let lastSampleAt: number | null = null;
  const underShareSince = new Map<string, number>();
  let driftFiredAt: number | null = null;
  /** Until the first reading after a start, when the last alarm is read back from the store. */
  let driftUnknown = true;

  const checkMachine = Effect.fnUntraced(function* (machine: Fact<HostView>, nowMs: number) {
    const reading = readFact(machine, [], DateTime.toDateUtc(DateTime.makeUnsafe(nowMs)));
    if (reading.kind === "unknown") return;
    const host = reading.value;
    const sampledAt = Date.parse(machine.observedAt);

    const loadHigh = host.load1 !== null && host.load1 > host.cores.total;
    loadHighSince = loadHigh ? (loadHighSince ?? sampledAt) : null;
    const memory =
      host.memory.totalBytes > 0 ? host.memory.usedBytes / host.memory.totalBytes : null;
    const reasons = [
      ...(loadHighSince !== null && sampledAt - loadHighSince >= LOAD_SUSTAINED_MS
        ? [`load ${host.load1} on ${host.cores.total} cores for 2 min`]
        : []),
      ...(memory !== null && memory > MEMORY_OVERLOADED ? [`memory ${percent(memory)} used`] : []),
      ...(host.disk.usedFraction !== null && host.disk.usedFraction > DISK_OVERLOADED
        ? [`disk ${percent(host.disk.usedFraction)} used`]
        : []),
    ];
    const started = reasons.length > 0 && overloadedSince === null;
    // The machine is only sampled while a run is open or someone watches, so a gap proves nothing.
    const unbroken = lastSampleAt !== null && sampledAt - lastSampleAt <= LOAD_SUSTAINED_MS;
    lastSampleAt = sampledAt;
    if (reasons.length === 0) overloadedSince = null;
    else if (overloadedSince === null || !unbroken) overloadedSince = sampledAt;
    overloadStarts = [...overloadStarts, ...(started ? [sampledAt] : [])].filter(
      (at) => sampledAt - at < HOUR_MS,
    );
    const lasting = overloadedSince !== null && sampledAt - overloadedSince >= OVERLOAD_LASTING_MS;
    const pattern =
      reasons.length === 0 ||
      (overloadRepeatedAt !== null && sampledAt - overloadRepeatedAt < HOUR_MS)
        ? null
        : lasting
          ? "overloaded for 15 min"
          : overloadStarts.length >= OVERLOADS_PER_HOUR
            ? `overloaded ${overloadStarts.length} times in an hour`
            : null;
    if (started || pattern !== null) {
      if (pattern !== null) overloadRepeatedAt = sampledAt;
      const top = host.jobs
        .toSorted((left, right) => (right.use.cpus ?? 0) - (left.use.cpus ?? 0))
        .slice(0, TOP_JOBS)
        .map((job) => `${job.label}${job.requestedByCoordinator ? " (requested by you)" : ""}`);
      yield* fire({
        ruleId: "machine-overloaded",
        threadId: null,
        threadTitle: null,
        kind: "machine",
        text: `${pattern === null ? "" : `${pattern}, hold new parallel work until it clears; `}${reasons.join(", ")}${top.length === 0 ? "" : `; top jobs: ${top.join(", ")}`}`,
        source: machine.source,
        observedAt: machine.observedAt,
      });
    }

    const present = new Set<string>();
    for (const job of host.jobs) {
      if (job.kind !== "test" && job.kind !== "gate") continue;
      present.add(job.id);
      if (job.shareUsed === null || job.shareUsed >= UNDER_SHARE) {
        underShareSince.delete(job.id);
        continue;
      }
      const since = underShareSince.get(job.id) ?? sampledAt;
      underShareSince.set(job.id, since);
      if (sampledAt - since < UNDER_SHARE_MS) continue;
      yield* fire({
        ruleId: "test-run-under-share",
        threadId: job.threadId,
        threadTitle: job.threadId === null ? job.label : yield* titleOf(job.threadId),
        kind: "under-share",
        text: `${job.kind} job ${job.label} used ${percent(job.shareUsed)} of its ${job.share.cpus ?? "?"}-CPU share for 10 min`,
        source: machine.source,
        observedAt: machine.observedAt,
        onceKey: `${job.id}:${job.startedAt ?? ""}`,
      });
    }
    for (const id of underShareSince.keys()) if (!present.has(id)) underShareSince.delete(id);
  });

  // Flags open at the very first start are old news and never fire. The set is stored: a later
  // start must not silence flags opened while the server was down, nor re-announce these.
  let alreadyOpen: ReadonlySet<string> | null = null;
  const flagKey = (flag: FrictionFlag) => `${flag.at}\u0000${flag.summary}`;

  const checkFlags = Effect.fnUntraced(function* (now: IsoDateTime) {
    const flags = yield* inputs.flags;
    if (flags === null) return;
    if (alreadyOpen === null) {
      const seeded = yield* store.getSetting("flagsSeeded").pipe(Effect.mapError(storeFailed));
      if (Option.isSome(seeded)) {
        alreadyOpen = new Set(seeded.value);
      } else {
        const open = flags.filter((flag) => flag.status === "open").map(flagKey);
        yield* store.putSetting("flagsSeeded", open, now).pipe(Effect.mapError(storeFailed));
        alreadyOpen = new Set(open);
        return;
      }
    }
    for (const flag of flags) {
      if (flag.status !== "open" || alreadyOpen.has(flagKey(flag))) continue;
      yield* fire({
        ruleId: "friction-flag-opened",
        threadId: null,
        threadTitle: null,
        kind: "friction-flag",
        text: `${flag.area}: ${flag.summary}`,
        source: "flags-file",
        observedAt: now,
        onceKey: flagKey(flag),
      });
    }
  });

  const checkModelMix = Effect.fnUntraced(function* (nowMs: number) {
    const mix = yield* inputs.modelMix;
    const reading = readFact(mix, [], DateTime.toDateUtc(DateTime.makeUnsafe(nowMs)));
    if (reading.kind === "unknown") return;
    const { codexShare, target } = reading.value;
    if (codexShare === null || target === null) return;
    if (target.codexShare - codexShare <= target.tolerance) {
      driftUnknown = false;
      driftFiredAt = null;
      return;
    }
    if (driftUnknown) {
      const { lastFiredAt } = (yield* readRuleState("routing-drift")).state;
      driftFiredAt = lastFiredAt === null ? null : Date.parse(lastFiredAt);
      driftUnknown = false;
    }
    if (driftFiredAt === null || nowMs - driftFiredAt >= DRIFT_REPEAT_MS) {
      yield* fire({
        ruleId: "routing-drift",
        threadId: null,
        threadTitle: null,
        kind: "model-mix",
        text: `Codex took ${percent(codexShare)} of the last 24 hours against a ${percent(target.codexShare)} target (tolerance ${percent(target.tolerance)})`,
        source: mix.source,
        observedAt: mix.observedAt,
      });
      driftFiredAt = nowMs;
    }
  });

  const checkWatches = Effect.fnUntraced(function* (nowMs: number) {
    for (const watch of yield* orders.watches) {
      if (watch.removedAt !== null || watch.firedAt !== null) continue;
      if (Date.parse(watch.dueAt) > nowMs) continue;
      yield* fire({
        ruleId: "watch-due",
        threadId: watch.threadId,
        threadTitle: watch.threadId === null ? null : yield* titleOf(watch.threadId),
        kind: "watch",
        text: `${watch.label}: ${watch.condition}`,
        source: "coordinator",
        observedAt: watch.dueAt,
        onceKey: watch.id,
      });
      yield* orders.markWatchFired(watch.id);
    }
  });

  const checkSpend = Effect.fnUntraced(function* (record: CoordinatorThreadRecord) {
    const spend = record.spend.value;
    if (spend === null || record.group === "done") return;
    const { usd, helpersUsd, ceilingUsd } = spend;
    const doublings = Math.floor(Math.log2(usd / FIRST_SPEND_MARK_USD));
    const mark = usd < FIRST_SPEND_MARK_USD ? null : FIRST_SPEND_MARK_USD * 2 ** doublings;
    const ceiling =
      ceilingUsd === null || usd < ceilingUsd * CEILING_NEAR
        ? null
        : usd < ceilingUsd
          ? "near"
          : "over";
    const model = record.provider.value?.model ?? record.provider.value?.providerKind;
    const spent = `$${Math.round(usd)} spent, $${Math.round(helpersUsd)} of it by helpers${model === undefined ? "" : `, on ${model}`}`;
    const crossed = [
      ...(mark === null ? [] : [{ key: `${mark}`, text: `${spent}; passed $${mark}` }]),
      ...(ceiling === null
        ? []
        : [
            {
              key: `${ceiling}:${ceilingUsd}`,
              text: `${spent}; ${ceiling === "near" ? "close to" : "over"} its $${ceilingUsd} ceiling`,
            },
          ]),
    ];
    for (const { key, text } of crossed) {
      yield* fire({
        ruleId: "thread-spend",
        threadId: record.threadId,
        threadTitle: record.title,
        kind: "spend",
        text,
        source: record.spend.source,
        observedAt: record.spend.observedAt,
        onceKey: `${record.threadId}:${key}`,
      });
    }
  });

  const checkRecords = Effect.fnUntraced(function* (nowMs: number) {
    for (const record of yield* registry.records) {
      yield* checkSpend(record);
      const due = record.nextExpected.value;
      if (due !== null && Date.parse(due.dueAt) <= nowMs) {
        yield* fire({
          ruleId: "deadline-passed",
          threadId: record.threadId,
          threadTitle: record.title,
          kind: "deadline",
          text: `${due.label} was due at ${clock(due.dueAt)}`,
          source: record.nextExpected.source,
          observedAt: due.dueAt,
          onceKey: `${record.threadId}:${due.dueAt}`,
        });
      }
      if (record.hold !== null && Date.parse(record.hold.until) <= nowMs) {
        yield* fire({
          ruleId: "pause-reached-end",
          threadId: record.threadId,
          threadTitle: record.title,
          kind: "hold-ended",
          text: `its pause ended at ${clock(record.hold.until)}`,
          source: "coordinator",
          observedAt: record.hold.until,
          onceKey: `${record.threadId}:${record.hold.until}`,
        });
        yield* askAfterHold(record.threadId);
      }
    }
  });

  const guarded =
    (label: string) =>
    <E>(effect: Effect.Effect<void, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(`coordinator wake rule ${label} failed`, { cause }),
        ),
      );

  const tick = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const now = yield* nowIso;
    yield* inputs.machine.pipe(
      Effect.flatMap((machine) => checkMachine(machine, nowMs)),
      guarded("machine"),
    );
    yield* checkFailures(nowMs).pipe(guarded("dispatch failures"));
    yield* checkFlags(now).pipe(guarded("flags"));
    yield* checkModelMix(nowMs).pipe(guarded("model mix"));
    yield* checkWatches(nowMs).pipe(guarded("watches"));
    yield* checkRecords(nowMs).pipe(guarded("records"));
  });

  const follow = <A, E>(changes: Stream.Stream<A>, handle: (change: A) => Effect.Effect<void, E>) =>
    Stream.runForEach(changes, (change) => handle(change).pipe(guarded("change"))).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );

  const states = Effect.gen(function* () {
    const nowDate = yield* DateTime.nowAsDate;
    const fires = yield* store
      .listRecords({
        kind: "rule-fire",
        createdFrom: startOfLocalDay(nowDate).toISOString(),
        limit: FIRES_LISTING_LIMIT,
      })
      .pipe(Effect.mapError(storeFailed));
    const result: Array<CoordinatorRuleState> = [];
    for (const ruleId of RuleId.literals) {
      const { state, unreadableSince } = yield* readRuleState(ruleId).pipe(
        Effect.mapError(storeFailed),
      );
      result.push({
        ...state,
        ...(unreadableSince === undefined ? {} : { unreadableSince }),
        firesToday: fires
          .filter((record) => record.body.ruleId === ruleId)
          .slice(0, FIRES_TODAY_PER_RULE)
          .map(({ body }) => ({ at: body.at, threadId: body.threadId, summary: body.summary })),
      });
    }
    return result as ReadonlyArray<CoordinatorRuleState>;
  });

  const update = Effect.fnUntraced(function* (
    caller: GrantCaller,
    ruleId: RuleId,
    change: (state: RuleState) => RuleState,
  ) {
    yield* requirePerson(caller);
    yield* store
      .inTransaction(
        Effect.gen(function* () {
          const { state } = yield* readRuleState(ruleId);
          yield* putRuleState(change(state), yield* nowIso);
        }),
      )
      .pipe(Effect.mapError(storeFailed));
  });

  return WakeRules.of({
    start: Effect.fn("WakeRules.start")(function* () {
      yield* follow(registry.changes, onRegistryChange);
      yield* follow(ingest.changes, onDispatchChange);
      yield* follow(calls.changes, onCallChange);
      yield* settleAnsweredCalls.pipe(guarded("settle answered calls"));
      yield* restoreFailures.pipe(guarded("restore dispatch failures"));
      yield* tick.pipe(
        Effect.repeat(Schedule.spaced(TICK)),
        Effect.forkScoped({ startImmediately: true }),
      );
    }),
    states,
    peerReport,
    agentMessage,
    setEffect: Effect.fn("WakeRules.setEffect")((caller, ruleId, effect) =>
      update(caller, ruleId, (state) => ({ ...state, effect })),
    ),
    snooze: Effect.fn("WakeRules.snooze")((caller, ruleId, until) =>
      update(caller, ruleId, (state) => ({ ...state, snoozedUntil: until })).pipe(
        Effect.andThen(() => (ruleId === "agent-message" ? scheduler.replan : Effect.void)),
      ),
    ),
  });
});

export const layer = Layer.effect(WakeRules, make);
