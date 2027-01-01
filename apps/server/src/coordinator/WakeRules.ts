// oxlint-disable effecttsgo/node-builtin-import -- Ids are minted with node:crypto's synchronous randomUUID.
import * as NodeCrypto from "node:crypto";

import {
  type IsoDateTime,
  type MessageId,
  type RunId,
  type RuntimeRequestId,
  ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  RuleId,
  type CoordinatorPullRequest,
  type CoordinatorRuleState,
  type CoordinatorSource,
  type CoordinatorThreadRecord,
  type CoordinatorSnapshot,
  type CoordinatorWatchCondition,
  type DispatchRunView,
  type Fact,
  type FrictionFlag,
  type HostView,
  type ModelMix,
  type RuleEffect,
  type RemoteThread,
  type PeerReportResult,
  type UnstartedPart,
  type WakeItem,
  type WakeQuestion,
  type WakeQuestionFacts,
} from "@t3tools/contracts/coordinator";
import { isRunFinished, readFact } from "@t3tools/shared/coordinator";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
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
import {
  budgetChanges,
  idleCheckDueAt,
  NOBODY_MS,
  repeatedChecks,
  type BudgetRecord,
  stillRunning,
} from "./budgetWatch.ts";
import { waitEndKey } from "./DomainEventIngest.ts";
import { listLaunches } from "./launchRecord.ts";
import { lookAtMerge, onPaperAsMergeable } from "./mergePaper.ts";
import { StandingOrders } from "./StandingOrders.ts";
import type { InitiativeParts } from "./unstartedParts.ts";
import { PERSON_DECISION, WAIT_END_FACT } from "./wakeDigest.ts";
import { IDLE_FACTS, STOPPED_FACT, WakeScheduler } from "./WakeScheduler.ts";

interface WakeThread {
  readonly title: string;
  readonly parentThreadId: ThreadId | null;
  readonly worktreePath: string | null;
}

interface ThreadState {
  readonly turnRunning: boolean;
  /** Its own background tasks still run, so it is due another turn. */
  readonly backgroundTasks: boolean;
  /** Any background command still runs, also one the thread does not wait for. */
  readonly commandRunning: boolean;
  readonly lastRunEndedAt: IsoDateTime | null;
  readonly settled: boolean;
  readonly snoozedUntil: IsoDateTime | null;
}

export interface StopFacts {
  /** A delegated helper whose result its launcher already has. */
  readonly resultDelivered: boolean;
  /** An open question, reminder, watched pull request or helper will move it on. */
  readonly willBeWoken: boolean;
  /** The end of its last message. */
  readonly lastWords: string | null;
}

export interface OpenThreadQuestion {
  readonly runId: RunId;
  readonly text: string;
  readonly full?: string;
}

const snoozed = (state: ThreadState | null, nowMs: number) =>
  state?.snoozedUntil != null && Date.parse(state.snoozedUntil) > nowMs;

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
    /** What a stopped thread's own records say it waits for; null while unreadable. */
    readonly stopFacts: (threadId: ThreadId) => Effect.Effect<StopFacts | null>;
    /** The newest request for input the thread's run still waits on. */
    readonly pendingInputRequest: (threadId: ThreadId) => Effect.Effect<RuntimeRequestId | null>;
    /** Every question on a pending question card with its options, null while unreadable. */
    readonly requestQuestion: (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<string | null>;
    /** What RuCode adds under a question; a chat on a linked server names its environment. */
    readonly questionFacts: (
      coordinatorThreadId: ThreadId,
      asker: { readonly threadId: ThreadId; readonly environmentId?: EnvironmentId },
    ) => Effect.Effect<WakeQuestionFacts>;
    /** Null while the thread cannot be read. */
    readonly threadState: (threadId: ThreadId) => Effect.Effect<ThreadState | null>;
    readonly machine: Effect.Effect<Fact<HostView>>;
    /** Null while the flags file is unreadable. */
    readonly flags: Effect.Effect<ReadonlyArray<FrictionFlag> | null>;
    readonly modelMix: Effect.Effect<Fact<ModelMix>>;
    /** Null while the initiative cannot be read, or has been quiet for a day. */
    readonly initiativeParts: (
      slug: string,
      driverDirs: ReadonlyArray<string>,
    ) => Effect.Effect<InitiativeParts | null>;
  }
>()("t3/coordinator/WakeRules/WakeInputs") {}

export class WakeRules extends Context.Service<
  WakeRules,
  {
    /** Follows every change source and checks the clock-driven rules every 30 s. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly states: Effect.Effect<ReadonlyArray<CoordinatorRuleState>, CoordinatorError>;
    readonly budgetWatch: Effect.Effect<NonNullable<CoordinatorSnapshot["budgetWatch"]>>;
    /** Since when each chat stood still at the last check, null for one at work. One it could not read is absent. */
    readonly idleSince: Effect.Effect<ReadonlyMap<ThreadId, string | null>>;
    /** Approved parts with no thread, as the last clock check found them. */
    readonly unstartedParts: Effect.Effect<ReadonlyArray<UnstartedPart>>;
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
  "watch-due": "now",
  "friction-flag-opened": "batch",
  "pause-reached-end": "panel",
};

const TICK = "30 seconds";
const FAILURE_RESTORE_WINDOW_MS = 24 * 60 * 60 * 1000;
const SUMMARY_MAX = 160;
const WAIT_NAME_MAX = 60;
/** A decision's folder keeps at least this much of its end, whatever else its line names. */
const FOLDER_MIN = 40;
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
/** Test runs swing around the core count, so load alone wakes again only this far above the last alarm. */
const LOAD_CLEARLY_HIGHER = 1.25;
/** The model mix covers 24 hours, so a correction shows in full only after that long. */
const DRIFT_REPEAT_MS = 24 * HOUR_MS;
/** Of 74 threads recorded by 2026-12-22, 48 cost under $30 and 24 passed this. */
const FIRST_SPEND_MARK_USD = 50;
const CEILING_NEAR = 0.8;
/** Older decisions, standstills and failures are history, such as those met after an upgrade. */
const PACE_WINDOW_MS = 24 * HOUR_MS;
/** Drivers answer 80% of the decisions they may settle themselves within 9.6 minutes. */
const DECISION_WAIT_MS = 10 * 60_000;
/** At 45 minutes 7 of 47 idle hours a week would go unseen; 20 minutes finds only 2 more. */
const STANDSTILL_MARKS_MS = [30 * 60_000, 2 * HOUR_MS];

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const clock = (iso: string) =>
  Option.match(DateTime.make(iso), {
    onNone: () => iso,
    onSome: (time) => `${DateTime.formatIso(time).slice(11, 16)}Z`,
  });
/** A linked server sends each pull request's verdict but not the names of its failed checks. */
function peerFailingCheck(pullRequests: RemoteThread["pullRequests"]) {
  const open = pullRequests.filter((pullRequest) => pullRequest.state === "open");
  if (open.length === 0) return undefined;
  const failing = open.filter((pullRequest) => pullRequest.checks === "failing");
  if (failing.length > 0) {
    return `on ${failing.map((pullRequest) => `#${pullRequest.number}`).join(", ")} (names unknown here)`;
  }
  return open.every((pullRequest) => pullRequest.checks === "passing") ? "none" : "unknown";
}
const hashOf = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
const sameDir = (left: string, right: string) =>
  left.replace(/\/+$/, "") === right.replace(/\/+$/, "");
const folderName = (dir: string) => dir.replace(/\/+$/, "").split("/").at(-1) ?? "";
const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;
const duration = (ms: number) => {
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes} min`;
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
};

/** A run outside any initiative is one with the other runs of its folder. */
const workOf = (run: DispatchRunView) => run.initiative ?? run.dir;
const gatesByPart = (runs: ReadonlyArray<DispatchRunView>) =>
  Map.groupBy(runs, (run) => JSON.stringify([workOf(run), run.part]));
const checkSubject = (part: string, check: string) => JSON.stringify([part, check]);

interface OpenDecision {
  readonly id: string;
  readonly dir: string;
  readonly kind: string;
  readonly forPerson: boolean;
  readonly raisedAt: IsoDateTime;
  /** The newest run that carries it. */
  readonly run: DispatchRunView;
}

/** Later runs copy the open decisions of earlier ones, so each counts once. Takes newest first. */
const openDecisionsOf = (runs: ReadonlyArray<DispatchRunView>, nowMs: number) => {
  const found = new Map<string, OpenDecision>();
  for (const run of runs) {
    for (const {
      id,
      kind,
      needsPerson,
      personOnly,
      raisedAt,
      dir = run.dir,
    } of run.openDecisions) {
      const key = JSON.stringify([dir, id]);
      if (raisedAt === undefined || found.has(key)) continue;
      if (nowMs - Date.parse(raisedAt) > PACE_WINDOW_MS) continue;
      const forPerson = needsPerson || personOnly !== null;
      found.set(key, { id, dir, kind, forPerson, raisedAt, run });
    }
  }
  return [...found.values()];
};

const lastStep = (run: DispatchRunView) => {
  if (run.outcome === "part-merged") return `${run.part} merged`;
  const step = run.role === "gate" ? "gate" : `wave ${run.wave}`;
  if (run.state === "silent") return `${step} went silent`;
  const failed = run.gate?.failed ?? [];
  return `${step} ${run.outcome ?? "ended"}${failed.length === 0 ? "" : ` (${failed.join(", ")})`}`;
};

/** A part's newest run carries its merge, so an initiative is over once that holds for every part. */
const allPartsMerged = (runs: ReadonlyArray<DispatchRunView>) => {
  const newest = new Map<string, DispatchRunView>();
  for (const run of runs) if (!newest.has(run.part)) newest.set(run.part, run);
  return [...newest.values()].every((run) => run.outcome === "part-merged");
};

/**
 * The checks one part's gates keep failing, grouped by the gate that made each streak long enough.
 * A cancelled, blocked or reused failing gate says nothing new about a check. Takes newest first.
 */
const failingStreaks = (runs: ReadonlyArray<DispatchRunView>) => {
  if (runs[0]?.outcome === "part-merged") return [];
  const gates = runs.filter(
    ({ gate }) => gate?.outcome === "passed" || (gate?.outcome === "failed" && !gate.reused),
  );
  const streaks = new Map<DispatchRunView, { readonly checks: Array<string>; length: number }>();
  const [latest, previous] = gates;
  if (!latest || !previous) return [];
  for (const check of repeatedChecks(previous, latest)) {
    const end = gates.findIndex(
      ({ gate, outcome }) => outcome === "part-merged" || gate?.failed.includes(check) !== true,
    );
    const length = end === -1 ? gates.length : end;
    const reachedBy = gates[length - 2];
    if (reachedBy === undefined) continue;
    const streak = streaks.get(reachedBy);
    if (streak === undefined) streaks.set(reachedBy, { checks: [check], length });
    else streak.checks.push(check);
  }
  return [...streaks].map(([reachedBy, streak]) => ({ ...streak, reachedBy, newest: gates[0]! }));
};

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
  readonly question?: WakeQuestion;
  readonly quote?: string;
  /** Wakes at once, whatever the rule's usual effect. */
  readonly urgent?: boolean;
}

const onceRecordId = (ruleId: RuleId, onceKey: string) => `fire_once:${ruleId}:${onceKey}`;
/** Both idle checks save under this, so a chat is called idle once until another of its runs ends. */
const idleOnceKey = (threadId: ThreadId, runEndedAt: string) => `${threadId}:idle:${runEndedAt}`;

const keepEnd = (text: string, max: number) =>
  text.length <= max ? text : `…${text.slice(text.length - max + 1)}`;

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
  const driverConditions = yield* Ref.make<ReadonlyArray<CoordinatorWatchCondition> | null>(null);
  const idle = yield* Ref.make<ReadonlyMap<ThreadId, string | null>>(new Map());
  const checkConditions = yield* Ref.make<ReadonlyArray<CoordinatorWatchCondition> | null>(null);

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
    const state = Option.getOrElse(stored.pipe(Option.map(({ body }) => body)), () =>
      defaultRuleState(ruleId),
    );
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

  const ruleSnoozed = ({ snoozedUntil }: RuleState, nowMs: number) =>
    snoozedUntil !== null && Date.parse(snoozedUntil) > nowMs;

  const recordFire = Effect.fn("WakeRules.recordFire")(function* (
    input: Pick<Fire, "ruleId" | "threadId" | "threadTitle" | "source" | "panelOnly" | "urgent">,
    recordId: string,
    text: string,
    nowMs: number,
    held = false,
  ) {
    const now = yield* nowIso;
    const { state, unreadableSince } = yield* readRuleState(input.ruleId);
    const outcome = held
      ? "held"
      : ruleSnoozed(state, nowMs)
        ? "snoozed"
        : input.panelOnly
          ? "panel"
          : input.urgent
            ? "now"
            : DEFAULT_EFFECTS[input.ruleId];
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

  const firedOnce = (ruleId: RuleId, onceKey: string) =>
    store.getRecord("rule-fire", onceRecordId(ruleId, onceKey)).pipe(Effect.mapError(storeFailed));

  /** A record marked snoozed told nobody, so its alert may be said again. */
  const toldOnce = (ruleId: RuleId, onceKey: string) =>
    firedOnce(ruleId, onceKey).pipe(
      Effect.map(Option.filter(({ status }) => status !== "snoozed")),
    );

  // A snoozed fire stands until the snooze ends so each round does not write it again.
  const onceLookup = (kind: Fire["kind"], state: RuleState, nowMs: number) =>
    (IDLE_FACTS.has(kind) || kind === "pull-request") && !ruleSnoozed(state, nowMs)
      ? toldOnce
      : firedOnce;

  const fire = Effect.fn("WakeRules.fire")(function* (input: Fire) {
    const nowMs = yield* Clock.currentTimeMillis;
    // Before the fire is recorded, so the alert can still come once the snooze ends.
    if (IDLE_FACTS.has(input.kind) && input.threadId !== null) {
      if (snoozed(yield* inputs.threadState(input.threadId), nowMs)) return;
    }
    const recordId =
      input.onceKey === undefined
        ? `fire_${NodeCrypto.randomUUID()}`
        : onceRecordId(input.ruleId, input.onceKey);
    const { state } = yield* readRuleState(input.ruleId).pipe(Effect.mapError(storeFailed));
    const told = onceLookup(input.kind, state, nowMs);
    if (input.onceKey !== undefined) {
      if (Option.isSome(yield* told(input.ruleId, input.onceKey))) return;
    }
    if (input.ruleId !== "pause-reached-end") {
      for (const threadId of input.heldBy ?? (input.threadId === null ? [] : [input.threadId])) {
        if (holdActive(yield* recordOf(threadId), nowMs)) return;
      }
    }
    const text = truncate(oneLine(input.text), SUMMARY_MAX);
    yield* scheduler.enqueueByRule(
      {
        ruleId: input.ruleId,
        threadId: input.threadId,
        threadTitle: input.threadTitle,
        fact: { kind: input.kind, text },
        ...(input.quote === undefined ? {} : { quote: input.quote }),
        ...(input.question === undefined ? {} : { question: input.question }),
        source: input.source,
        observedAt: input.observedAt,
        count: 1,
        ...(input.onceKey !== undefined && IDLE_FACTS.has(input.kind)
          ? { fireIds: [recordId] }
          : {}),
      },
      Effect.gen(function* () {
        // Another check can have saved this key since the look above.
        if (input.onceKey !== undefined) {
          const seen = yield* told(input.ruleId, input.onceKey);
          if (Option.isSome(seen)) return "queued" as const;
        }
        const outcome = yield* recordFire(input, recordId, text, nowMs).pipe(
          Effect.mapError(storeFailed),
        );
        return outcome === "now" || outcome === "batch" ? outcome : ("queued" as const);
      }),
    );
  });

  /** The question with what RuCode can add to it. */
  const asked = Effect.fnUntraced(function* (
    question: WakeQuestion,
    asker: { readonly threadId: ThreadId; readonly environmentId?: EnvironmentId },
  ) {
    const coordinator = yield* registry.coordinatorThreadId;
    if (coordinator === null) return question;
    const added = yield* inputs.questionFacts(coordinator, asker);
    return Object.keys(added).length === 0 ? question : { ...question, added };
  });

  const peerReport = Effect.fn("WakeRules.peerReport")(function* (report: RemoteThread) {
    const id = `${report.environmentId}:${report.threadId}`;
    const question =
      report.question === null
        ? undefined
        : yield* asked(
            { text: report.question },
            { threadId: report.threadId, environmentId: report.environmentId },
          );
    const failingCheck = peerFailingCheck(report.pullRequests);
    const item: WakeItem = {
      ruleId: "thread-asks-question",
      threadId: ThreadId.make(id),
      threadTitle: `${report.environmentLabel} · ${report.title}`,
      fact: { kind: "question", text: truncate(oneLine(report.question ?? ""), SUMMARY_MAX) },
      ...(question === undefined
        ? {}
        : {
            question:
              failingCheck === undefined
                ? question
                : { ...question, added: { ...question.added, failingCheck } },
          }),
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
    const onceId =
      change.asked === undefined
        ? change.requestId
        : `${change.asked.runId}:${hashOf(change.asked.text)}`;
    const text =
      change.asked?.text ??
      (change.requestId === undefined
        ? null
        : yield* inputs.requestQuestion(change.threadId, change.requestId));
    const coordinator = yield* registry.coordinatorThreadId;
    yield* fire({
      ruleId: "thread-asks-question",
      threadId: change.threadId,
      threadTitle: yield* titleOf(change.threadId),
      kind: "question",
      text: text === null ? "is waiting for an answer to its question" : `asks: ${text}`,
      ...(text === null
        ? {}
        : {
            question: yield* asked(
              { text: change.asked?.full ?? text },
              { threadId: change.threadId },
            ),
          }),
      source: "rucode-events",
      observedAt: yield* nowIso,
      ...(onceId === undefined ? {} : { onceKey: `${coordinator}:${change.threadId}:${onceId}` }),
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
    for (const asked of open) {
      yield* onThreadAsks({ kind: "thread-needs-input", threadId, asked });
    }
  });

  const hasWatch = (threadId: ThreadId) =>
    store.listRecords({ kind: "watch", status: "active", skipUnreadable: true, limit: -1 }).pipe(
      Effect.map((watches) =>
        watches.some(({ body }) => body.threadId === threadId && body.removedAt === null),
      ),
      Effect.mapError(storeFailed),
    );

  const mergeAllowed = ({ repository, number }: CoordinatorPullRequest) =>
    grant
      .check({ kind: "person" }, { action: "merge", repository, pullRequest: number }, false)
      .pipe(Effect.map(({ allowed }) => allowed));

  const greenKey = ({ repository, number }: CoordinatorPullRequest, headSha: string) =>
    `${repository.toLowerCase()}#${number}:${headSha}`;

  const tellGreen = Effect.fn("WakeRules.tellGreen")(function* (
    record: CoordinatorThreadRecord,
    pullRequest: CoordinatorPullRequest,
    allowed: Effect.Effect<boolean, CoordinatorError>,
  ) {
    const { state, checks, headSha, repository, number } = pullRequest;
    if (state !== "open" || checks !== "passing" || headSha === undefined) return;
    const ruleId = "pull-request-green-in-grant";
    const kind = "pull-request";
    const onceKey = greenKey(pullRequest, headSha);
    const nowMs = yield* Clock.currentTimeMillis;
    const rule = yield* readRuleState(ruleId).pipe(Effect.mapError(storeFailed));
    if (Option.isSome(yield* onceLookup(kind, rule.state, nowMs)(ruleId, onceKey))) return;
    if (!(yield* allowed)) return;
    const prefix = `pull request #${number} in `;
    const suffix = ` passes its checks at ${headSha.slice(0, 12)} and the grant allows merging it`;
    const repositoryLabel = truncate(repository, SUMMARY_MAX - prefix.length - suffix.length);
    yield* fire({
      ruleId,
      threadId: record.threadId,
      threadTitle: record.title,
      kind,
      text: `${prefix}${repositoryLabel}${suffix}`,
      source: "rucode-events",
      observedAt: yield* nowIso,
      onceKey,
    });
  });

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
        const detail = change.detail ?? record?.waitingOn.value?.label;
        const stated = detail === undefined || detail === change.needs ? null : detail;
        const text =
          stated === null
            ? `reported it needs ${change.needs}`
            : `reported it needs ${change.needs}: ${stated}`;
        return yield* fire({
          ruleId: "thread-asks-question",
          threadId: change.threadId,
          threadTitle: record?.title ?? (yield* titleOf(change.threadId)),
          kind: "status-needs",
          text,
          question: yield* asked(
            { needs: change.needs, text: stated ?? text },
            { threadId: change.threadId },
          ),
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
        const record = yield* recordOf(change.threadId);
        if (record === null) return;
        const pullRequest = record.pullRequests.value?.find(
          (candidate) =>
            candidate.number === change.number && candidate.repository === change.repository,
        );
        if (pullRequest !== undefined) {
          yield* tellGreen(record, pullRequest, mergeAllowed(pullRequest));
        }
        return;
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
      case "wait-end": {
        const record = yield* recordOf(change.threadId);
        if (record === null || !(yield* listensTo(record))) return;
        const { wait, movedAgain } = change;
        const what = `"${truncate(oneLine(wait.name ?? wait.taskId), WAIT_NAME_MAX)}"`;
        const since = `waiting since ${wait.since.slice(0, 10)} ${clock(wait.since)}`;
        const moves = wait.moved ?? 0;
        return yield* fire({
          ruleId: "deadline-passed",
          threadId: change.threadId,
          threadTitle: record.title,
          kind: movedAgain ? "wait-moved" : WAIT_END_FACT,
          text: movedAgain
            ? `moved the end of its wait for ${what} a second time, ${since}`
            : `its wait for ${what} passed its end, ${since}, end moved ${moves} ${moves === 1 ? "time" : "times"}`,
          source: "rucode-events",
          observedAt: yield* nowIso,
          onceKey: `wait-end:${change.threadId}:${waitEndKey(wait, movedAgain)}`,
          ...(movedAgain ? { urgent: true } : {}),
        });
      }
      case "thread-idle": {
        const record = yield* recordOf(change.threadId);
        if (record === null || !(yield* listensTo(record))) return;
        // A driver's dispatch work can run on between its turns, and then speaks for the driver.
        const nowMs = yield* Clock.currentTimeMillis;
        const latest = yield* latestWork(yield* dispatchRuns, yield* findDriver, nowMs);
        const work = latest.get(change.threadId);
        const merged = work !== undefined && allPartsMerged(work.runs);
        if (work?.open) return;
        if (work !== undefined && !merged) {
          if (yield* standstillCovers(record, work.runs[0]!, change.since)) return;
        }
        const state = yield* inputs.threadState(change.threadId);
        const running = state?.commandRunning === true;
        const facts = yield* inputs.stopFacts(change.threadId);
        if (facts?.resultDelivered || record.waitingOn.value?.kind === "person") return;
        const alert = {
          ruleId: "idle-nothing-to-wait-on",
          threadId: change.threadId,
          threadTitle: record.title,
          source: "rucode-events",
          observedAt: yield* nowIso,
          onceKey: idleOnceKey(change.threadId, state?.lastRunEndedAt ?? change.since),
        } as const;
        if (change.early) {
          const expected = record.nextExpected.value?.dueAt;
          // Anything recorded that will move it on leaves it to the slower look.
          if (
            state === null ||
            facts === null ||
            facts.willBeWoken ||
            running ||
            state.backgroundTasks ||
            record.waitingOn.value != null ||
            holdActive(record, nowMs) ||
            (expected !== undefined && Date.parse(expected) > nowMs) ||
            (yield* inputs.pendingInputRequest(change.threadId)) !== null ||
            (yield* hasWatch(change.threadId))
          ) {
            return;
          }
          return yield* fire({
            ...alert,
            kind: STOPPED_FACT,
            text: `stopped at ${clock(change.since)} and nothing recorded will wake it`,
            urgent: true,
            ...(facts.lastWords === null ? {} : { quote: facts.lastWords }),
          });
        }
        const command = "a background command still running";
        const quiet = merged
          ? `${running ? command : "nothing running"} and every part started so far merged`
          : record.stage.value?.stage === "done"
            ? `${running ? command : "no background work"} and no pause`
            : `${running ? command : "no background work"}, no pause and its stage not done`;
        return yield* fire({
          ...alert,
          kind: "idle",
          text: `idle since ${clock(change.since)} with ${quiet}`,
        });
      }
      case "thread-run-continued":
      case "record-changed":
        return;
    }
  });

  /** Newest first. Unlike `ingest.runs`, which keeps one run per folder, this has every run. */
  const dispatchRuns = store.listDispatchRuns().pipe(
    Effect.map((runs) => runs.map(({ view }) => view)),
    Effect.mapError(storeFailed),
  );

  /** Reads the overseen threads once and answers for any number of runs. */
  const findDriver = Effect.gen(function* () {
    const records = yield* registry.records;
    const worktrees = yield* Effect.cached(
      Effect.forEach(records, ({ threadId }) =>
        Effect.map(inputs.thread(threadId), (thread) => thread?.worktreePath ?? null),
      ),
    );
    const released = yield* Effect.cached(
      store.listLinks().pipe(
        Effect.map((links) => links.filter(({ releasedAt }) => releasedAt !== null)),
        Effect.map((links) => new Set(links.map(({ threadId }) => threadId))),
        Effect.mapError(storeFailed),
      ),
    );
    /** The thread itself, or the driver that started it through helpers. A released one has none. */
    const overseenStarter = Effect.fnUntraced(function* (threadId: ThreadId) {
      const seen = new Set<ThreadId>();
      let current: ThreadId | null = threadId;
      while (current !== null && !seen.has(current)) {
        const id: ThreadId = current;
        const record = records.find((candidate) => candidate.threadId === id);
        if (record !== undefined) return record;
        if ((yield* released).has(id)) return null;
        seen.add(id);
        current = (yield* inputs.thread(id))?.parentThreadId ?? null;
      }
      return null;
    });
    return Effect.fnUntraced(function* (run: DispatchRunView) {
      if (run.threadId !== undefined) return yield* overseenStarter(run.threadId);
      const dirs = yield* worktrees;
      const inFolder = records.find((record, index) =>
        [record.run.value?.dir, dirs[index]].some((dir) => dir != null && sameDir(dir, run.dir)),
      );
      return inFolder ?? null;
    });
  });
  type FindDriver = Effect.Success<typeof findDriver>;

  const threadForRun = (run: DispatchRunView) =>
    Effect.flatMap(findDriver, (driverOf) => driverOf(run));

  /** What each driver last worked on; one driver moves from one piece of work to the next. */
  const latestWork = Effect.fnUntraced(function* (
    runs: ReadonlyArray<DispatchRunView>,
    driverOf: FindDriver,
    nowMs: number,
  ) {
    const latest = new Map<
      ThreadId,
      {
        readonly driver: CoordinatorThreadRecord;
        readonly runs: ReadonlyArray<DispatchRunView>;
        readonly open: boolean;
      }
    >();
    const isHistory = (at: IsoDateTime) => nowMs - Date.parse(at) > PACE_WINDOW_MS;
    const checkedOld = new Set<string>();
    for (const [newest, ...older] of Map.groupBy(runs, workOf).values()) {
      if (newest === undefined) continue;
      const group = [newest, ...older];
      const running = group.filter((run) => run.state === "open");
      const open = running.length > 0;
      if (isHistory(newest.lastRowAt)) {
        // Work is newest first, so one lookup answers for everything older from the same place.
        const place = newest.threadId ?? newest.dir;
        if (open || checkedOld.has(place)) continue;
        checkedOld.add(place);
        const driver = yield* driverOf(newest);
        if (driver === null || latest.has(driver.threadId)) continue;
        const endedAt = (yield* inputs.threadState(driver.threadId))?.lastRunEndedAt;
        if (endedAt == null || isHistory(endedAt)) continue;
        latest.set(driver.threadId, { driver, runs: group, open });
        continue;
      }
      for (const run of open ? running : [newest]) {
        const driver = yield* driverOf(run);
        if (driver !== null && (open || !latest.has(driver.threadId))) {
          latest.set(driver.threadId, { driver, runs: group, open });
        }
      }
    }
    return latest;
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
        run,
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
  });

  // The link's overseer is in every key below: a new coordinator never saw what its predecessor was
  // told, and takes a driver over with a new link.
  const paceKey = (driver: CoordinatorThreadRecord, ...parts: ReadonlyArray<string | number>) =>
    JSON.stringify([driver.link.overseerThreadId, ...parts]);

  const standstillKey = (driver: CoordinatorThreadRecord, newest: DispatchRunView, mark: number) =>
    paceKey(driver, workOf(newest), newest.lastRowAt, mark);

  /** Whether the last standstill line is still due, or went out after the driver stopped. */
  const standstillCovers = Effect.fnUntraced(function* (
    driver: CoordinatorThreadRecord,
    newest: DispatchRunView,
    stoppedAt: IsoDateTime,
  ) {
    const last = standstillKey(driver, newest, STANDSTILL_MARKS_MS.at(-1)!);
    const told = yield* toldOnce("idle-nothing-to-wait-on", last);
    return Option.isNone(told) || told.value.createdAt >= stoppedAt;
  });

  const checkDecisions = Effect.fnUntraced(function* (
    runs: ReadonlyArray<DispatchRunView>,
    driverOf: FindDriver,
    nowMs: number,
  ) {
    const due = new Map<CoordinatorThreadRecord, Array<OpenDecision>>();
    for (const decision of openDecisionsOf(runs, nowMs)) {
      const waited = nowMs - Date.parse(decision.raisedAt);
      if (!decision.forPerson && waited < DECISION_WAIT_MS) continue;
      const driver = yield* driverOf(decision.run);
      if (driver !== null) due.set(driver, [...(due.get(driver) ?? []), decision]);
    }
    for (const [driver, decisions] of due) {
      const fresh: Array<OpenDecision & { readonly onceKey: string }> = [];
      const reported: Array<string> = [];
      for (const decision of decisions) {
        const { id, dir, raisedAt } = decision;
        const onceKey = paceKey(driver, dir, id, raisedAt);
        const told = yield* firedOnce("decision-opened", onceKey);
        if (Option.isSome(told)) reported.push(id);
        else fresh.push({ ...decision, onceKey });
      }
      for (const [index, { id, dir, kind, forPerson, raisedAt, onceKey }] of fresh.entries()) {
        const state = forPerson
          ? "needs a person"
          : `open ${duration(nowMs - Date.parse(raisedAt))}`;
        const lead = `${id}: ${kind} decision ${state}, in `;
        const rest =
          index < fresh.length - 1 || reported.length === 0
            ? ""
            : `; ${reported.length} more still open: ${reported.join(", ")}`;
        const room = SUMMARY_MAX - lead.length;
        const folder = keepEnd(dir, Math.min(room, Math.max(FOLDER_MIN, room - rest.length)));
        yield* fire({
          ruleId: "decision-opened",
          threadId: driver.threadId,
          threadTitle: driver.title,
          kind: forPerson ? PERSON_DECISION : "dispatch-decision",
          text: `${lead}${folder}${rest}`,
          source: "dispatch-feed",
          observedAt: raisedAt,
          onceKey,
        });
      }
    }
  });

  const checkGates = Effect.fnUntraced(function* (
    runs: ReadonlyArray<DispatchRunView>,
    driverOf: FindDriver,
    nowMs: number,
  ) {
    const conditions: CoordinatorWatchCondition[] = [];
    const fires: Fire[] = [];
    for (const [part, partRuns] of gatesByPart(runs)) {
      for (const { checks, length, reachedBy, newest } of failingStreaks(partRuns)) {
        const driver = yield* driverOf(newest);
        if (driver === null) continue;
        for (const check of checks) {
          conditions.push({
            kind: "check-twice",
            subjectId: checkSubject(part, check),
            projectId: driver.projectId,
            title: driver.title,
            detail: `${check} failed twice in a row in ${newest.part}`,
          });
        }
        if (nowMs - Date.parse(newest.lastRowAt) > PACE_WINDOW_MS) continue;
        fires.push({
          ruleId: "thread-failed",
          threadId: driver.threadId,
          threadTitle: driver.title,
          kind: "gate-failing",
          text: `gate failed ${length} times in a row on ${checks.join(", ")} in ${newest.part}`,
          source: "dispatch-feed",
          observedAt: newest.lastRowAt,
          onceKey: paceKey(
            driver,
            driver.threadId,
            part,
            reachedBy.run,
            reachedBy.wave,
            reachedBy.lastRowAt,
          ),
        });
      }
    }
    yield* Ref.set(checkConditions, conditions);
    yield* Effect.forEach(fires, fire, { discard: true });
  });

  const checkStandstills = Effect.fnUntraced(function* (
    runs: ReadonlyArray<DispatchRunView>,
    driverOf: FindDriver,
    nowMs: number,
  ) {
    for (const { driver, runs: work, open } of (yield* latestWork(
      runs,
      driverOf,
      nowMs,
    )).values()) {
      const newest = work[0]!;
      const sinceRow = nowMs - Date.parse(newest.lastRowAt);
      if (open || sinceRow < STANDSTILL_MARKS_MS[0]! || allPartsMerged(work)) continue;
      const state = yield* inputs.threadState(driver.threadId);
      if (state?.turnRunning !== false) continue;
      const still =
        state.lastRunEndedAt === null
          ? sinceRow
          : Math.min(sinceRow, nowMs - Date.parse(state.lastRunEndedAt));
      const mark = STANDSTILL_MARKS_MS.findLast((ms) => still >= ms);
      if (mark === undefined) continue;
      // A finished task starts the driver's next turn; one that outlasts the next mark may be stuck.
      if (state.backgroundTasks && mark === STANDSTILL_MARKS_MS[0]) continue;
      const waiting = openDecisionsOf(work, nowMs).toSorted((left, right) =>
        left.raisedAt < right.raisedAt ? -1 : 1,
      );
      const oldest = waiting[0];
      const decisions =
        oldest === undefined
          ? ""
          : `; ${waiting.length} decision${waiting.length === 1 ? "" : "s"} open ${duration(nowMs - Date.parse(oldest.raisedAt))}: ${waiting.map(({ id }) => id).join(", ")}`;
      yield* fire({
        ruleId: "idle-nothing-to-wait-on",
        threadId: driver.threadId,
        threadTitle: driver.title,
        kind: "standstill",
        text: `no run or gate for ${duration(still)}; last: ${lastStep(newest)}${decisions}`,
        source: "dispatch-feed",
        observedAt: yield* nowIso,
        onceKey: standstillKey(driver, newest, mark),
      });
    }
  });

  let unstarted: ReadonlyArray<UnstartedPart> = [];

  /**
   * A part that never ran has no run and no thread to stand still, so no rule above sees it. Takes
   * the driver however settled or finished it is: its remaining parts still wait.
   */
  const checkUnstartedParts = Effect.fnUntraced(function* (
    runs: ReadonlyArray<DispatchRunView>,
    driverOf: FindDriver,
    nowMs: number,
  ) {
    const records = yield* registry.records;
    const launches = yield* listLaunches(store).pipe(Effect.mapError(storeFailed));
    const drivers = new Map<string, CoordinatorThreadRecord>();
    for (const run of runs) {
      if (run.initiative === null || drivers.has(run.initiative)) continue;
      // Each lookup scans the overseen threads, and most stored runs are old.
      if (nowMs - Date.parse(run.lastRowAt) > PACE_WINDOW_MS) continue;
      const driver = yield* driverOf(run);
      if (driver !== null) drivers.set(run.initiative, driver);
    }
    for (const { threadId, record } of launches) {
      const driver = records.find((candidate) => candidate.threadId === threadId);
      if (record.initiativeId === null || driver === undefined) continue;
      if (!drivers.has(record.initiativeId)) drivers.set(record.initiativeId, driver);
    }
    const listed: Array<UnstartedPart> = [];
    if (drivers.size === 0) {
      unstarted = listed;
      return;
    }
    const checkouts = yield* Effect.forEach(records, ({ threadId, run }) =>
      Effect.map(inputs.thread(threadId), (thread) =>
        [thread?.worktreePath, run.value?.dir].filter((dir) => dir != null),
      ),
    );
    const occupied = new Set(checkouts.flat().map(folderName));
    for (const [slug, driver] of drivers) {
      const driverDirs = checkouts[records.indexOf(driver)] ?? [];
      const found = yield* inputs.initiativeParts(slug, driverDirs);
      if (found === null || found.ready.length === 0) continue;
      const own = runs.filter((run) => run.initiative === slug);
      // A live run under a name no part has could be any of them.
      if (own.some((run) => run.state !== "settled" && !found.ids.includes(run.part))) continue;
      // A thread launched for the initiative that works and has run nothing yet may be on any part.
      let unplaced = false;
      for (const { threadId, record } of launches) {
        if (record.initiativeId !== slug || own.some((run) => run.threadId === threadId)) continue;
        const state = yield* inputs.threadState(threadId);
        unplaced ||= state?.turnRunning === true || state?.backgroundTasks === true;
      }
      if (unplaced) continue;
      for (const { part, since, stamp } of found.ready) {
        const waited = nowMs - Date.parse(since);
        if (occupied.has(part) || own.some((run) => run.part === part)) continue;
        listed.push({ initiative: slug, part, since, driverThreadId: driver.threadId });
        if (waited < NOBODY_MS) continue;
        yield* fire({
          ruleId: "idle-nothing-to-wait-on",
          threadId: driver.threadId,
          threadTitle: driver.title,
          kind: "part-not-started",
          text: `${slug}: part ${part} could start ${duration(waited)} ago and has not; start it or note on the part why it waits`,
          source: "dispatch-feed",
          observedAt: since,
          onceKey: paceKey(driver, "part", slug, part, stamp),
        });
      }
    }
    unstarted = listed;
  });

  /** Nobody waits on a settled or finished driver, whatever its runs still show. */
  const listensTo = Effect.fnUntraced(function* (driver: CoordinatorThreadRecord) {
    if (isRunFinished({ stage: driver.stage })) return false;
    return (yield* inputs.threadState(driver.threadId))?.settled !== true;
  });

  const checkPace = Effect.fn("WakeRules.checkPace")(function* () {
    // After a restart the stored runs are as old as the shutdown until the feed is read again.
    yield* ingest.refresh;
    if ((yield* ingest.health).state !== "live") return;
    const nowMs = yield* Clock.currentTimeMillis;
    const runs = yield* dispatchRuns;
    const anyDriver = yield* findDriver;
    const driverOf: FindDriver = Effect.fnUntraced(function* (run) {
      const driver = yield* anyDriver(run);
      return driver !== null && (yield* listensTo(driver)) ? driver : null;
    });
    yield* checkDecisions(runs, driverOf, nowMs);
    yield* checkGates(runs, driverOf, nowMs);
    yield* checkStandstills(runs, driverOf, nowMs);
    yield* checkUnstartedParts(runs, anyDriver, nowMs);
  });

  // The feed starts before the rules follow it, so an answer it read first is only in its runs.
  const settleAnsweredCalls = Effect.gen(function* () {
    const linked = (yield* calls.open).flatMap(({ status, dispatchDecision, createdAt }) =>
      status === "waits-for-you" && dispatchDecision !== null
        ? [{ ...dispatchDecision, createdAt }]
        : [],
    );
    if (linked.length === 0) return;
    const runs = yield* dispatchRuns;
    for (const { dir, id, createdAt } of linked) {
      const settled = runs.some((run) =>
        run.resolvedDecisions.some(
          (decision) =>
            (decision.dir ?? run.dir) === dir && decision.id === id && decision.at >= createdAt,
        ),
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
  let loadAlarm: { readonly at: number; readonly load1: number } | null = null;
  /** This overload has not woken anyone yet, because it looked like the last load alarm. */
  let overloadHeld = false;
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
    const sustainedLoad =
      loadHighSince !== null && sampledAt - loadHighSince >= LOAD_SUSTAINED_MS ? host.load1 : null;
    const reasons = [
      ...(sustainedLoad !== null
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
    const seen =
      loadAlarm !== null &&
      sampledAt - loadAlarm.at < HOUR_MS &&
      sustainedLoad !== null &&
      sustainedLoad < loadAlarm.load1 * LOAD_CLEARLY_HIGHER &&
      reasons.length === 1;
    const unannounced = reasons.length > 0 && (started || overloadHeld);
    overloadHeld = unannounced && seen && pattern === null;
    if ((unannounced && !seen) || pattern !== null) {
      if (sustainedLoad !== null) loadAlarm = { at: sampledAt, load1: sustainedLoad };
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
    const { usd, helpersUsd, ceilingUsd, since } = spend;
    const doublings = Math.floor(Math.log2(usd / FIRST_SPEND_MARK_USD));
    const mark = usd < FIRST_SPEND_MARK_USD ? null : FIRST_SPEND_MARK_USD * 2 ** doublings;
    const ceiling =
      ceilingUsd === null || usd < ceilingUsd * CEILING_NEAR
        ? null
        : usd < ceilingUsd
          ? "near"
          : "over";
    const model = record.provider.value?.model ?? record.provider.value?.providerKind;
    const counted =
      since !== undefined ? " on this job" : ceilingUsd === null ? "" : " since the chat began";
    const spent = `$${Math.round(usd)} spent${counted}, $${Math.round(helpersUsd)} of it by helpers${model === undefined ? "" : `, on ${model}`}`;
    const running = stillRunning(record);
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
        text: `${text}${running}`,
        source: record.spend.source,
        observedAt: record.spend.observedAt,
        onceKey: `${record.threadId}:${since === undefined ? "" : `${since}:`}${key}`,
      });
    }
  });

  const activeBudgets = Effect.fn("WakeRules.activeBudgets")(function* (
    record: BudgetRecord,
    nowMs: number,
    watchDueAt: number | undefined,
  ) {
    const state = yield* inputs.threadState(record.threadId);
    const idleSince =
      state &&
      !state.turnRunning &&
      !state.backgroundTasks &&
      !state.commandRunning &&
      !state.settled
        ? state.lastRunEndedAt
        : null;
    return {
      known: state !== null,
      idleSince,
      changes: budgetChanges([], [{ ...record, idleSince, watchDueAt }], nowMs).filter(
        ({ what }) => !(what === "nobody" && snoozed(state, nowMs)),
      ),
    };
  });

  const budgetWatch = Effect.gen(function* () {
    const readable = (yield* registry.sourceHealth).state === "live";
    return {
      drivers: readable ? yield* Ref.get(driverConditions) : null,
      checks:
        readable && (yield* ingest.health).state === "live"
          ? yield* Ref.get(checkConditions)
          : null,
    };
  });

  const checkBudgets = Effect.fn("WakeRules.checkBudgets")(function* (
    records: ReadonlyArray<BudgetRecord>,
    nowMs: number,
  ) {
    const facts = yield* store.listFacts().pipe(Effect.mapError(storeFailed));
    const said = new Map(
      facts.filter((row) => row.factKey === "budgetSaid").map((row) => [row.threadId, row.value]),
    );
    const options = { kind: "watch", skipUnreadable: true, limit: -1 } as const;
    const watchReadFailed = (error: CoordinatorStore.CoordinatorStoreError) =>
      Effect.logWarning("Coordinator could not read watches for idle alerts", {
        reason: error._tag,
      }).pipe(Effect.as([]));
    const openWatches = yield* store
      .listRecords({ ...options, status: "active" })
      .pipe(Effect.catch(watchReadFailed));
    // A watch leaves the open list when it fires, but its due time still starts the idle grace period.
    const firedWatches = yield* store
      .listRecords({
        ...options,
        status: "fired",
        updatedFrom: DateTime.formatIso(DateTime.makeUnsafe(nowMs - NOBODY_MS)),
      })
      .pipe(Effect.catch(watchReadFailed));
    const watchDueByThread = new Map<ThreadId, number>();
    for (const { body: watch } of [...openWatches, ...firedWatches]) {
      if (watch.threadId === null || watch.removedAt !== null) continue;
      const dueAt = idleCheckDueAt(watch.dueAt, watch.createdAt);
      if (dueAt !== undefined) {
        watchDueByThread.set(
          watch.threadId,
          Math.max(dueAt, watchDueByThread.get(watch.threadId) ?? -Infinity),
        );
      }
    }
    const active = yield* Effect.forEach(
      records.filter((record) => !holdActive(record, nowMs)),
      (record) =>
        activeBudgets(record, nowMs, watchDueByThread.get(record.threadId)).pipe(
          Effect.map((budget) => ({ record, ...budget })),
        ),
    );
    yield* Ref.set(
      idle,
      new Map(
        active.flatMap(({ known, record, idleSince }) =>
          known ? [[record.threadId, idleSince]] : [],
        ),
      ),
    );
    yield* Ref.set(
      driverConditions,
      active.flatMap(({ record, changes }) =>
        changes.flatMap(({ what, detail }) =>
          what === "nobody" || what === "unmerged"
            ? [
                {
                  kind: what,
                  subjectId: record.threadId,
                  projectId: record.projectId,
                  title: record.title,
                  detail,
                },
              ]
            : [],
        ),
      ),
    );
    for (const { record, changes, idleSince } of active) {
      const { threadId, link } = record;
      const previous = said.get(threadId);
      if (!previous && changes.length === 0) continue;
      const keys = Array.isArray(previous)
        ? previous.filter((key): key is string => typeof key === "string")
        : [];
      // Going over on money is news even after the alert for going over on time.
      const overMoney =
        record.budget?.highUsd != null && record.budget.spentUsd > record.budget.highUsd;
      const keyOf = (what: string) =>
        paceKey(
          record,
          threadId,
          link.createdAt,
          what,
          ...(what === "past-plan" && overMoney ? ["money"] : []),
        );
      const kept = keys.filter((key) => changes.some(({ what }) => keyOf(what) === key));
      const now = yield* nowIso;
      const save = () =>
        store.putFact({
          threadId,
          factKey: "budgetSaid",
          value: kept,
          source: "coordinator",
          observedAt: now,
          budgetSeconds: null,
        });
      if (kept.length !== keys.length) yield* save().pipe(Effect.mapError(storeFailed));
      for (const { what, detail } of changes) {
        const key = keyOf(what);
        const idleKey =
          what === "nobody" && idleSince !== null ? idleOnceKey(threadId, idleSince) : undefined;
        const idleTold =
          idleKey === undefined
            ? Effect.succeed(false)
            : toldOnce("idle-nothing-to-wait-on", idleKey).pipe(Effect.map(Option.isSome));
        // `kept` also holds the idle alerts told before they were saved under this key.
        if (kept.includes(key) || (yield* idleTold)) continue;
        const money = what === "past-plan" || what === "spending-faster";
        const ruleId = money ? "thread-spend" : "idle-nothing-to-wait-on";
        const item: WakeItem = {
          ruleId,
          threadId,
          threadTitle: record.title,
          fact: {
            kind: what === "nobody" ? "nobody" : "driver-plan",
            text: truncate(detail, SUMMARY_MAX),
          },
          source: money ? "usage-pricing" : "rucode-events",
          observedAt: now,
          count: 1,
          ...(what === "nobody" && idleKey !== undefined
            ? { fireIds: [onceRecordId(ruleId, idleKey)] }
            : {}),
        };
        yield* scheduler.enqueueByRule(
          item,
          Effect.gen(function* () {
            if (yield* idleTold) return "queued" as const;
            const outcome = yield* recordFire(
              item,
              idleKey === undefined
                ? `fire_${NodeCrypto.randomUUID()}`
                : onceRecordId(ruleId, idleKey),
              item.fact.text,
              nowMs,
            ).pipe(Effect.mapError(storeFailed));
            if (outcome !== "now" && outcome !== "batch") return "queued" as const;
            if (idleKey === undefined) {
              kept.push(key);
              yield* save().pipe(Effect.mapError(storeFailed));
            }
            return outcome;
          }),
        );
      }
    }
  });

  /** Looks at what is recorded, so a restart or a later permission loses no green pull request. */
  const checkPullRequests = Effect.fnUntraced(function* (
    records: ReadonlyArray<CoordinatorThreadRecord>,
    nowMs: number,
  ) {
    const open = records.flatMap((record) =>
      (record.pullRequests.value ?? []).flatMap((pullRequest) => {
        const { state, headSha } = pullRequest;
        return state === "open" && headSha !== undefined
          ? [{ record, pullRequest, commit: headSha }]
          : [];
      }),
    );
    // A merge permission looks at the repository only, so one answer serves all its pull requests.
    // A failed ask is not kept: the repository's next pull request asks again.
    const answers = new Map<string, boolean>();
    for (const [key, holders] of Map.groupBy(open, ({ pullRequest, commit }) =>
      greenKey(pullRequest, commit),
    )) {
      // A chat that does not watch the checks still holds the pull request.
      const green = holders.find(({ pullRequest }) => pullRequest.checks === "passing");
      if (green === undefined) continue;
      yield* Effect.gen(function* () {
        const { pullRequest, commit } = green;
        const { number } = pullRequest;
        const repository = pullRequest.repository.toLowerCase();
        const told = Option.isSome(yield* toldOnce("pull-request-green-in-grant", key));
        if (told && (yield* onPaperAsMergeable(store, { repository, number, commit }))) return;
        let allowed = answers.get(repository);
        if (allowed === undefined) {
          allowed = yield* mergeAllowed(pullRequest);
          answers.set(repository, allowed);
        }
        if (!allowed) return;
        if (!told) {
          for (const holder of holders) {
            yield* tellGreen(holder.record, holder.pullRequest, Effect.succeed(true)).pipe(
              guarded("pull request checks"),
            );
          }
        }
        const passing = holders.filter((holder) => holder.pullRequest.checks === "passing");
        yield* lookAtMerge(store, {
          pullRequest: {
            repository,
            number,
            commit,
            draft: passing.some((holder) => holder.pullRequest.draft === true),
            conflicting: passing.some((holder) => holder.pullRequest.conflicting === true),
          },
          chats: holders.map(({ record }) => ({
            threadId: record.threadId,
            paused: holdActive(record, nowMs),
          })),
        }).pipe(guarded("merge paper"));
      }).pipe(guarded("pull request checks"));
    }
  });

  const checkRecords = Effect.fnUntraced(function* (nowMs: number) {
    const records = yield* registry.budgetRecords?.(inputs.initiativeParts) ?? registry.records;
    yield* checkBudgets(records, nowMs).pipe(guarded("budgets"));
    yield* checkPullRequests(records, nowMs).pipe(guarded("pull request checks"));
    for (const record of records) {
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
    yield* checkPace().pipe(guarded("pace"));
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
        effect: DEFAULT_EFFECTS[ruleId],
        defaultEffect: DEFAULT_EFFECTS[ruleId],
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
    budgetWatch,
    idleSince: Ref.get(idle),
    unstartedParts: Effect.sync(() => unstarted),
    peerReport,
    agentMessage,
    setEffect: Effect.fn("WakeRules.setEffect")(function* (caller) {
      yield* requirePerson(caller);
    }),
    snooze: Effect.fn("WakeRules.snooze")((caller, ruleId, until) =>
      update(caller, ruleId, (state) => ({ ...state, snoozedUntil: until })).pipe(
        Effect.andThen(() => (ruleId === "agent-message" ? scheduler.replan : Effect.void)),
      ),
    ),
  });
});

export const layer = Layer.effect(WakeRules, make);
