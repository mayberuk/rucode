import {
  IsoDateTime,
  RunId,
  type MessageId,
  type ProjectId,
  type RuntimeRequestId,
  type EnvironmentId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  CoordinatorThreadRecord,
  type CoordinatorPullRequest,
  type CoordinatorSource,
  type CoordinatorSession,
  type CoordinatorStage,
  type CoordinatorThreadGroup,
  type DispatchRunView,
  type Fact,
  type Hold,
  type NextExpectedEvent,
  type OverseenLink,
  type OverseenReason,
  type ReportStatusParameters,
  type ReportStatusResult,
  type SourceHealth,
  type StageValue,
  type StatusNeeds,
} from "@t3tools/contracts/coordinator";
import { isJarvisThread } from "@t3tools/contracts/jarvis";
import {
  isOrchestrationV2WorkActive,
  OrchestrationV2ProviderFailureClass,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadWait,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import {
  acceptStage,
  holdsStage,
  readFact,
  stageFromDispatch,
  threadGroup,
} from "@t3tools/shared/coordinator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { evaluatePullRequestWatch, PUSH_GRACE_MS } from "../orchestration-v2/pullRequestWatch.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { withoutParentSpan } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { UsageLedgerStore } from "../usage/ledger/UsageLedgerStore.ts";
import { UsageService } from "../usage/UsageService.ts";
import { ledgerCosts } from "./usualCost.ts";
import { isPairSeatThreadId } from "../pairSeatThreadId.ts";
import { CoordinatorDirectory, type Resolution } from "./CoordinatorDirectory.ts";
import { autoLink, isLaunchedAlone } from "./autoOversee.ts";
import type { BudgetRecord } from "./budgetWatch.ts";
import * as DriverBudgets from "./DriverBudgets.ts";
import { finishedShare } from "./DispatchFeedIngest.ts";
import type { WakeInputs } from "./WakeRules.ts";
import { LaunchRecord } from "./launchRecord.ts";
import {
  CoordinatorRunThreadsSlot,
  isCoordinatorRunThread,
  runsFollowedChat,
} from "./CoordinatorRunThreads.ts";
import { ThreadRoleSlot, threadRole, type RoleThread } from "./ThreadRole.ts";
import { runDomainEventIngest, type IngestHost } from "./DomainEventIngest.ts";
import { turnPricingInput } from "./readers/SpendMeter.ts";

export type RegistryChange =
  | {
      readonly kind: "thread-run-failed";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly errorClass: OrchestrationV2ProviderFailureClass | null;
      readonly resetAt?: IsoDateTime;
    }
  | {
      readonly kind: "thread-run-continued";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly continuationRunId: RunId;
    }
  | {
      readonly kind: "thread-needs-input";
      readonly threadId: ThreadId;
      readonly requestId?: RuntimeRequestId;
      /** Set when the thread asked in its final message instead of through a request. */
      readonly asked?: { readonly runId: RunId; readonly text: string; readonly full?: string };
    }
  | { readonly kind: "coordinator-addressed"; readonly threadId: ThreadId }
  | {
      readonly kind: "thread-idle";
      readonly threadId: ThreadId;
      readonly since: IsoDateTime;
      /** The first, short look, which alerts only when nothing recorded will wake the thread. */
      readonly early?: true;
    }
  | {
      /** A wait passed its end, or `movedAgain`: its end was moved back a second time. */
      readonly kind: "wait-end";
      readonly threadId: ThreadId;
      readonly wait: OrchestrationV2ThreadWait;
      readonly movedAgain: boolean;
    }
  | { readonly kind: "person-message"; readonly threadId: ThreadId; readonly at: IsoDateTime }
  | {
      readonly kind: "status-reported";
      readonly threadId: ThreadId;
      readonly needs: StatusNeeds;
      /** What the thread wrote, whole; the stored waiting label is shortened. */
      readonly detail?: string;
    }
  | {
      readonly kind: "pull-request-checks";
      readonly threadId: ThreadId;
      readonly number: number;
      readonly repository: string;
      readonly checks: CoordinatorPullRequest["checks"];
    }
  | {
      readonly kind: "pull-request-state";
      readonly threadId: ThreadId;
      readonly number: number;
      readonly repository: string;
      readonly state: "merged" | "closed";
    }
  | {
      readonly kind: "coordinator-context";
      readonly threadId: ThreadId;
      readonly runId?: RunId;
      readonly usedTokens: number | null;
      readonly turnStartedAt: IsoDateTime | null;
      readonly promptCacheExpiresAt: string | null;
      readonly autoCompactThreshold?: number;
      readonly maxTokens?: number | null;
    }
  | {
      /**
       * Stopped is a run cut short, ended is one that completed, and fresh is one running with a
       * fresh context. Each repeats when the run is updated again.
       */
      readonly kind: "coordinator-run-stopped" | "coordinator-run-ended" | "coordinator-run-fresh";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      /** The message a fresh run behind a handover answers. */
      readonly handoverMessageId?: MessageId;
    }
  | { readonly kind: "hold-ended"; readonly threadId: ThreadId }
  | { readonly kind: "record-changed"; readonly threadId: ThreadId };

type Rotation = Pick<CoordinatorSession, "rotation" | "usedTokens" | "carriedOverItems"> & {
  readonly boundaryMessageId?: MessageId;
};

export const idleRotation: Rotation = {
  rotation: "idle",
  usedTokens: null,
  carriedOverItems: null,
};

// The MCP toolkit owns the timer and is built after the snapshot service.
export class CoordinatorRotation extends Context.Reference<{
  read: (threadId: ThreadId) => Effect.Effect<Rotation>;
}>("t3/coordinator/CoordinatorRotation", {
  defaultValue: () => ({ read: () => Effect.succeed(idleRotation) }),
}) {}

export const readRotation = (threadId: ThreadId) =>
  Effect.flatMap(CoordinatorRotation, (holder) => holder.read(threadId));

type StageRefusal = "done-needs-evidence" | "passed-needs-evidence";

type ReadParts = WakeInputs["Service"]["initiativeParts"];

export class CoordinatorRegistry extends Context.Service<
  CoordinatorRegistry,
  {
    /** Follows RuCode's domain events from the saved cursor until the scope closes. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Overseen threads, needs-you first. */
    readonly records: Effect.Effect<ReadonlyArray<CoordinatorThreadRecord>, CoordinatorError>;
    readonly budgetRecords?: (
      readParts: ReadParts,
    ) => Effect.Effect<ReadonlyArray<BudgetRecord>, CoordinatorError>;
    /** Fails `not_found` unless the thread is overseen. */
    readonly record: (
      threadId: ThreadId,
    ) => Effect.Effect<CoordinatorThreadRecord, CoordinatorError>;
    /** Re-adds a released link; only automatic triggers leave released links alone. An active link keeps its reason, except an automatic launched-by-coordinator one, which an evidence helper narrows. */
    readonly oversee: (input: {
      readonly threadId: ThreadId;
      readonly reason: OverseenReason;
      readonly createdBy: "person" | "coordinator";
    }) => Effect.Effect<OverseenLink, CoordinatorError>;
    readonly release: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
    /** Ends the watch on a chat that is about to be Chief, and records it so it can come back. */
    readonly endWatchForChief: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
    /** Ends the watch on a switched-on Chief and restores those ended for any other chat. */
    readonly syncChiefWatch: Effect.Effect<void, CoordinatorError>;
    /**
     * Ends routed oversight whose coordinator is gone (removed, or the machines unlinked), unlike a
     * person's release, so automatic oversight may route the thread again.
     */
    readonly endRemoteOversight: (
      threadId: ThreadId,
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly setCoordinatorThread: (
      threadId: ThreadId | null,
      writeSettings?: Effect.Effect<void, CoordinatorError>,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly removeCoordinator: <A>(
      writeSettings: (released: number) => Effect.Effect<A, CoordinatorError>,
    ) => Effect.Effect<A, CoordinatorError>;
    readonly coordinatorThreadId: Effect.Effect<ThreadId | null>;
    readonly coordinatorSince: Effect.Effect<IsoDateTime | null>;
    readonly reportStatus: (
      threadId: ThreadId,
      report: ReportStatusParameters,
    ) => Effect.Effect<Pick<ReportStatusResult, "stageIgnored">, CoordinatorError>;
    readonly setSpendCeiling: (
      threadId: ThreadId,
      usd: number,
    ) => Effect.Effect<void, CoordinatorError>;
    /** The coordinator's own stage; refused with `stage_owned_by_source` while another is fresh. */
    readonly setStage: (
      threadId: ThreadId,
      input: { readonly stage: CoordinatorStage; readonly step?: string },
    ) => Effect.Effect<
      { readonly stage: Fact<StageValue>; readonly claimRecorded: StageRefusal | null },
      CoordinatorError
    >;
    readonly setHold: (
      threadId: ThreadId,
      hold: Hold | null,
    ) => Effect.Effect<void, CoordinatorError>;
    /** Ends the need a chat reported, when the report of that time has been answered. */
    readonly endNeed: (
      threadId: ThreadId,
      answered: (reported: number) => boolean,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly estimate: (
      threadId: ThreadId,
      input: { readonly label: string; readonly dueAt: IsoDateTime },
    ) => Effect.Effect<{ readonly nextExpected: Fact<NextExpectedEvent> }, CoordinatorError>;
    readonly overseenThreadIds: Effect.Effect<ReadonlyArray<ThreadId>>;
    /** Whose a thread is and who follows it, as its shell carries all three. */
    readonly chatOwnership: (threadId: ThreadId) => Effect.Effect<{
      readonly overseenByThreadId: ThreadId | null;
      readonly followedByThreadId: ThreadId | null;
      readonly followedFrom: NonNullable<OrchestrationV2AppThread["followedFrom"]> | null;
    }>;
    /** Threads with an active oversight record of another environment's coordinator. */
    readonly remoteFollowedThreadIds: Effect.Effect<ReadonlyArray<ThreadId>>;
    /** Whether the coordinator follows the thread and runs it, rather than the person. */
    readonly runsChat: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Whether the person has any claim on the thread, so tidying must leave it in their list. */
    readonly keepsForPerson: (threadId: ThreadId) => Effect.Effect<boolean, CoordinatorError>;
    /** Remembers that the person talks in this thread, whatever links it later. */
    readonly markPersonChat: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
    /** Why the thread is overseen, or null when it is not. */
    readonly overseenReason: (threadId: ThreadId) => Effect.Effect<OverseenReason | null>;
    readonly hygieneFor: (
      threadId: ThreadId,
    ) => Effect.Effect<
      { readonly hold: Hold | null; readonly keepsAwake: boolean } | null,
      CoordinatorError
    >;
    readonly changes: Stream.Stream<RegistryChange>;
    /** Health of the `rucode-events` source. */
    readonly sourceHealth: Effect.Effect<SourceHealth>;
  }
>()("t3/coordinator/CoordinatorRegistry") {}

/**
 * A status-tool fact stays valid this long unless the report names its next report time. Done
 * outlasts it, and so do blocked, paused and a wait until the chat runs again.
 */
const STATUS_TOOL_BUDGET_SECONDS = 45 * 60;
/** A background task that ends just after the report starts one more short run, which changes nothing. */
const SAME_TURN_MS = 2 * 60_000;
const SPEND_BUDGET_SECONDS = 10 * 60;
/** How far a usage record's time may fall outside the turn that made it. */
const TURN_RECORD_SLACK_MS = 5_000;

/** One turn priced by its totals, and the span its ledger records fall in. */
interface TurnEstimate {
  readonly threadId: ThreadId;
  readonly since: number;
  readonly until: number;
  readonly completedAt: number | null;
  readonly usd: number;
  readonly unpriced: boolean;
}
/** A dispatch run is live for three missed heartbeats. */
const RUN_LIVENESS_HEARTBEATS = 3;
const LABEL_MAX = 120;

const record = CoordinatorThreadRecord.fields;
const factSchemas = {
  provider: record.provider.fields.value,
  helpers: record.helpers.fields.value,
  status: record.status.fields.value,
  "stage.status-tool": record.stage.fields.value,
  "stage.coordinator": record.stage.fields.value,
  waitingOn: record.waitingOn.fields.value,
  nextExpected: record.nextExpected.fields.value,
  spend: record.spend.fields.value,
  activeMinutes: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  launch: LaunchRecord,
  [DriverBudgets.factKey]: DriverBudgets.PlannedBudget,
  pullRequests: record.pullRequests.fields.value,
  stageClaim: record.stageClaim,
  hold: record.hold,
  lastHeardAt: record.lastHeardAt,
  spendCeiling: Schema.NullOr(
    Schema.Struct({
      usd: Schema.Number,
      source: Schema.Literals(["status-tool", "coordinator"]),
      since: Schema.optionalKey(IsoDateTime),
    }),
  ),
  failure: Schema.NullOr(
    Schema.Struct({
      runId: RunId,
      errorClass: Schema.NullOr(OrchestrationV2ProviderFailureClass),
      at: IsoDateTime,
    }),
  ),
} as const;
type FactKey = keyof typeof factSchemas;
type FactValue<K extends FactKey> = (typeof factSchemas)[K]["Type"];

type StoredFact = Effect.Success<
  ReturnType<CoordinatorStore.CoordinatorStore["Service"]["listFacts"]>
>[number];
type StoredRun = Effect.Success<
  ReturnType<CoordinatorStore.CoordinatorStore["Service"]["listDispatchRuns"]>
>[number];
type StoredLink = Effect.Success<
  ReturnType<CoordinatorStore.CoordinatorStore["Service"]["listLinks"]>
>[number];

interface TypedFact<A> {
  readonly value: A;
  readonly source: CoordinatorSource;
  readonly observedAt: IsoDateTime;
  readonly budgetSeconds: number | null;
}

const factDecoders: {
  readonly [K in FactKey]: (input: unknown) => Option.Option<FactValue<K>>;
} = {
  provider: Schema.decodeUnknownOption(factSchemas.provider),
  helpers: Schema.decodeUnknownOption(factSchemas.helpers),
  status: Schema.decodeUnknownOption(factSchemas.status),
  "stage.status-tool": Schema.decodeUnknownOption(factSchemas["stage.status-tool"]),
  "stage.coordinator": Schema.decodeUnknownOption(factSchemas["stage.coordinator"]),
  waitingOn: Schema.decodeUnknownOption(factSchemas.waitingOn),
  nextExpected: Schema.decodeUnknownOption(factSchemas.nextExpected),
  spend: Schema.decodeUnknownOption(factSchemas.spend),
  activeMinutes: Schema.decodeUnknownOption(factSchemas.activeMinutes),
  launch: Schema.decodeUnknownOption(factSchemas.launch),
  [DriverBudgets.factKey]: Schema.decodeUnknownOption(DriverBudgets.PlannedBudget),
  pullRequests: Schema.decodeUnknownOption(factSchemas.pullRequests),
  stageClaim: Schema.decodeUnknownOption(factSchemas.stageClaim),
  hold: Schema.decodeUnknownOption(factSchemas.hold),
  lastHeardAt: Schema.decodeUnknownOption(factSchemas.lastHeardAt),
  spendCeiling: Schema.decodeUnknownOption(factSchemas.spendCeiling),
  failure: Schema.decodeUnknownOption(factSchemas.failure),
};

const HELPER_NAMES = { claude: "a Claude helper", codex: "a Codex helper", other: "a helper" };

const decodeFact = <K extends FactKey>(key: K, row: StoredFact | undefined) => {
  if (row === undefined) return undefined;
  const decoded = factDecoders[key](row.value);
  if (Option.isNone(decoded)) return undefined;
  const fact: TypedFact<FactValue<K>> = {
    value: decoded.value,
    source: row.source,
    observedAt: row.observedAt,
    budgetSeconds: row.budgetSeconds,
  };
  return fact;
};

const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

const stageSourceOf = (stage: StageValue): CoordinatorSource =>
  stage.stageSource === "dispatch" ? "dispatch-feed" : stage.stageSource;

const sameDir = (left: string, right: string) =>
  left.replace(/\/+$/, "") === right.replace(/\/+$/, "");

function providerFamily(helper: OrchestrationV2Subagent) {
  const model = helper.executedModel ?? helper.modelSelection?.model ?? helper.model ?? "";
  const name = `${helper.driver} ${helper.providerInstanceId} ${model}`.toLowerCase();
  if (name.includes("codex") || name.includes("gpt")) return "codex" as const;
  if (name.includes("claude")) return "claude" as const;
  return null;
}

/** A watch speaks only for the head it read, so it counts only while a sync shows that head. */
function verdictWatch(link: ThreadPullRequestLink) {
  const watch = link.watch ?? link.endedWatch;
  const head = link.snapshot?.headSha;
  if (watch === undefined || watch.pushedAt !== undefined || head === undefined) return undefined;
  return watch.headSha === head ? watch : undefined;
}

export function pullRequestFact(link: ThreadPullRequestLink): CoordinatorPullRequest {
  const watch = verdictWatch(link);
  const { snapshot } = link;
  const checks: CoordinatorPullRequest["checks"] =
    watch === undefined
      ? "unknown"
      : watch.failedChecks.length > 0
        ? "failing"
        : watch.passed
          ? "passing"
          : "pending";
  return {
    number: link.number,
    title: snapshot?.title ?? `#${link.number}`,
    repository: `${link.host}/${link.repository}`,
    state: snapshot?.state ?? "open",
    mergedAt: snapshot?.mergedAt ?? null,
    linkedAt: link.linkedAt,
    checks,
    ...(snapshot?.headSha === undefined ? {} : { headSha: snapshot.headSha }),
    ...(snapshot?.isDraft ? { draft: true } : {}),
    ...(snapshot?.mergeability === "conflicting" ? { conflicting: true } : {}),
    url: link.url,
  };
}

interface StageResolution {
  /** The first fresh source, else the newest stale one, which reads unknown unless it `holdsStage`. */
  readonly stage: Fact<StageValue>;
  readonly owner: StageValue["stageSource"] | null;
  readonly stale: boolean;
  /** The stage stands although its report expired. */
  readonly outlasted: boolean;
  readonly evidence: Parameters<typeof acceptStage>[1];
}

const REPORTED_STAGE_KEYS = ["stage.status-tool", "stage.coordinator"] as const;

/** When the person last reopened the thread, by unsettling it or writing to it. */
export const reopenedAt = Effect.fnUntraced(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  thread: OrchestrationV2AppThread | null,
  facts: ReadonlyMap<string, StoredFact>,
) {
  if (thread === null) return null;
  // The shell is a costly read and this runs for every linked thread, so read it only for an open done one.
  const shell =
    thread.settledOverride !== "settled" &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    REPORTED_STAGE_KEYS.some((key) => decodeFact(key, facts.get(key))?.value?.stage === "done")
      ? yield* projections.getThreadShell(thread.id)
      : null;
  const written = shell?.latestUserAuthoredMessageAt;
  // A queued run shares its message's timestamp; agent and wake runs are requested at another time.
  const answered =
    written != null && shell?.latestRunRequestedAt?.epochMilliseconds === written.epochMilliseconds
      ? shell.latestRunStartedAt
      : null;
  const times = [thread.unsettledAt, written, answered].flatMap((at) =>
    at == null ? [] : [at.epochMilliseconds],
  );
  return times.length === 0 ? null : Math.max(...times);
});

export const isDoneBeforeReopen = (
  stage: StageValue,
  observedAt: IsoDateTime,
  reopened: number | null,
) => stage.stage === "done" && reopened !== null && Date.parse(observedAt) < reopened;

function resolveStage(
  facts: ReadonlyMap<string, StoredFact>,
  runs: ReadonlyArray<StoredRun>,
  fallbackObservedAt: IsoDateTime,
  now: Date,
  reopened: number | null,
): StageResolution {
  const candidates: Array<Fact<StageValue>> = [];
  for (const { view } of runs) {
    const stage = stageFromDispatch(view);
    if (stage === null) continue;
    candidates.push({
      value: stage,
      source: "dispatch-feed",
      observedAt: view.lastRowAt,
      budgetSeconds: view.everySeconds * RUN_LIVENESS_HEARTBEATS,
    });
    break;
  }
  for (const key of REPORTED_STAGE_KEYS) {
    const fact = decodeFact(key, facts.get(key));
    if (fact?.value == null) continue;
    if (!isDoneBeforeReopen(fact.value, fact.observedAt, reopened)) {
      candidates.push({ ...fact, value: fact.value });
    }
  }
  const fresh = candidates.find((fact) => readFact(fact, [], now).kind === "known");
  const newest = candidates.toSorted(
    (a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
  )[0];

  const pullRequests = decodeFact("pullRequests", facts.get("pullRequests"))?.value ?? [];
  // A merged or closed one may never have had a check watch, so it cannot gate readiness.
  const open = pullRequests.filter((pullRequest) => pullRequest.state === "open");
  const mergedThrough = Math.max(
    ...pullRequests.map(({ mergedAt }) => (mergedAt == null ? -Infinity : Date.parse(mergedAt))),
  );
  // A recorded part merge moves its gate run's time forward, so time alone cannot spend that pass.
  const spent = (gate: DispatchRunView) =>
    Date.parse(gate.lastRowAt) <= mergedThrough ||
    runs.some(
      ({ view }) =>
        view.outcome === "part-merged" &&
        view.part === gate.part &&
        Date.parse(view.lastRowAt) >= Date.parse(gate.lastRowAt),
    );
  // A stage the coordinator set never expires, so it would hide a later last word of the chat.
  const outranked =
    fresh !== undefined &&
    fresh.budgetSeconds === null &&
    holdsStage(newest?.value?.stage) &&
    !(newest?.value?.stageSource === "dispatch" && newest.value.stage === "done") &&
    Date.parse(newest!.observedAt) > Date.parse(fresh.observedAt);
  const current = outranked ? undefined : fresh;
  const standing: Fact<StageValue> | undefined =
    newest === undefined || holdsStage(newest.value?.stage)
      ? newest && { ...newest, budgetSeconds: null }
      : { ...newest, value: null };
  return {
    stage: current ??
      standing ?? {
        value: null,
        source: "rucode-events",
        observedAt: fallbackObservedAt,
        budgetSeconds: null,
      },
    owner: fresh?.value?.stageSource ?? null,
    stale: current === undefined && standing?.value === null,
    outlasted: current === undefined && newest !== undefined && newest.budgetSeconds !== null,
    evidence: {
      partMerged: runs.some(({ view }) => view.outcome === "part-merged"),
      gatePassed: runs.some(
        ({ view }) => view.role === "gate" && view.gate?.outcome === "passed" && !spent(view),
      ),
      pullRequestMerged: pullRequests.some((pullRequest) => pullRequest.state === "merged"),
      checksPassing:
        open.length > 0 && open.every((pullRequest) => pullRequest.checks === "passing"),
    },
  };
}

/** Whether the host shows the head green now, with no failed check, required or not. */
const headPassed = Effect.fn("CoordinatorRegistry.headPassed")(
  function* (
    pullRequests: PullRequestService["Service"],
    projectId: ProjectId,
    link: ThreadPullRequestLink,
  ) {
    const reference = {
      projectId,
      host: normalizeThreadPullRequestKey(link).host,
      repository: link.repository,
      number: link.number,
    };
    yield* pullRequests.invalidate({ reference });
    const detail = yield* pullRequests.detail({ ...reference, allowStale: false });
    if (detail.state !== "open" || detail.headSha === undefined) return false;
    const now = DateTime.formatIso(yield* DateTime.now);
    const unread = {
      startedAt: now,
      headSha: null,
      failedChecks: [],
      passed: false,
      passedChecks: [],
      conflicting: false,
      remarksThrough: now,
      remarkIds: [],
      wakes: 0,
    };
    const { next } = evaluatePullRequestWatch(unread, detail, null, Date.parse(now));
    return next.passed && next.failedChecks.length === 0;
  },
  Effect.orElseSucceed(() => false),
);

const GROUP_ORDER: ReadonlyArray<CoordinatorThreadGroup> = [
  "needs-you",
  "watching",
  "on-track",
  "paused",
  "done",
];

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const usage = yield* UsageService;
  const ledger = yield* UsageLedgerStore;
  const directory = yield* Effect.serviceOption(CoordinatorDirectory);
  const projects = yield* Effect.serviceOption(ProjectService);
  const enrichment = yield* Effect.serviceOption(ProjectEnrichmentService);
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const environment = yield* Effect.serviceOption(ServerEnvironment);
  const pullRequestService = yield* Effect.serviceOption(PullRequestService);
  const ingestContext = yield* Effect.context<
    EventSink.EventSinkV2 | ProjectionStore.ProjectionStoreV2 | CoordinatorStore.CoordinatorStore
  >();

  const storeFailed = (cause: CoordinatorStore.CoordinatorStoreError) =>
    new CoordinatorError({ reason: "store_failed", detail: truncate(cause.message, 500) });
  const unreadable = (cause: { readonly message: string }) =>
    new CoordinatorError({ reason: "source_unreadable", detail: truncate(cause.message, 500) });
  const notFound = (threadId: ThreadId) =>
    new CoordinatorError({ reason: "not_found", detail: `thread ${threadId} is not overseen` });

  const links = new Map<ThreadId, StoredLink>(
    (yield* store.listLinks().pipe(Effect.mapError(storeFailed))).map((link) => [
      link.threadId,
      link,
    ]),
  );
  let coordinatorThreadId: ThreadId | null = Option.getOrNull(
    yield* store.getSetting("coordinatorThreadId").pipe(Effect.mapError(storeFailed)),
  );
  let coordinatorSince: IsoDateTime | null = Option.getOrNull(
    yield* store.getSetting("coordinatorSince").pipe(Effect.mapError(storeFailed)),
  );
  const markedChats = new Set<ThreadId>(
    (yield* store
      .listRecords({ kind: "person-chat", status: "active", limit: -1 })
      .pipe(Effect.mapError(storeFailed))).map((row) => ThreadId.make(row.id)),
  );
  /** A re-link stamps the link anew, so what the person wrote is measured against the first one. */
  const firstLinkedAt = new Map<ThreadId, IsoDateTime>(
    (yield* store
      .listRecords({ kind: "first-link", status: "active", limit: -1 })
      .pipe(Effect.mapError(storeFailed))).map((row) => [ThreadId.make(row.id), row.createdAt]),
  );
  const linkedSince = (threadId: ThreadId) =>
    firstLinkedAt.get(threadId) ?? links.get(threadId)?.createdAt;
  /** Followed threads that are the person's; settled when the link is written, not at each read. */
  const personsChats = new Set<ThreadId>();
  /** Whether the person made, marked or wrote in the thread before `before`; null is any time. */
  const claimedByPerson = Effect.fnUntraced(function* (
    thread: RoleThread,
    before: IsoDateTime | null,
  ) {
    const seen = new Set<ThreadId>();
    let source: RoleThread | null = thread;
    // A handed-over conversation is still the person's when its earlier thread was.
    while (source !== null && !seen.has(source.id)) {
      seen.add(source.id);
      if (
        markedChats.has(source.id) ||
        source.createdBy === "user" ||
        (yield* projections
          .hasPersonMessage(source.id, before === null ? null : (linkedSince(source.id) ?? before))
          .pipe(Effect.mapError(unreadable)))
      )
        return true;
      const from: ThreadId | undefined = source.handedOffFrom?.threadId;
      source = from === undefined ? null : yield* projections.findThread(from);
    }
    return false;
  }, Effect.mapError(unreadable));
  const settleWhose = Effect.fnUntraced(function* (thread: RoleThread, linkedAt: IsoDateTime) {
    if (yield* claimedByPerson(thread, linkedAt)) personsChats.add(thread.id);
    else personsChats.delete(thread.id);
  });
  const isPersonsChat = (threadId: ThreadId) =>
    markedChats.has(threadId) || personsChats.has(threadId);
  const recordFirstLink = Effect.fnUntraced(function* (threadId: ThreadId, linkedAt: IsoDateTime) {
    if (firstLinkedAt.has(threadId)) return;
    // Read before `links` takes a new one: a link from before these records still says when.
    const first = linkedSince(threadId) ?? linkedAt;
    yield* store
      .putRecord({
        kind: "first-link",
        id: threadId,
        threadId,
        status: "active",
        createdAt: first,
        updatedAt: linkedAt,
        body: {},
      })
      .pipe(Effect.mapError(storeFailed));
    firstLinkedAt.set(threadId, first);
  });
  /** A linked environment's launch hands the thread over at its creation, before any record. */
  const settleRemoteWhose = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    recordedAt: IsoDateTime,
  ) {
    const linkedAt =
      thread.launchedFrom?.coordinates === true ? DateTime.formatIso(thread.createdAt) : recordedAt;
    yield* recordFirstLink(thread.id, linkedAt);
    yield* settleWhose(thread, linkedAt);
  });
  const activeRemoteRecords = store
    .listRecords({ kind: "remote-oversight", status: "active", limit: -1, skipUnreadable: true })
    .pipe(Effect.mapError(storeFailed));
  const launchedAlone = new Set<ThreadId>();
  for (const link of links.values()) {
    if (link.releasedAt !== null && link.reason !== "launched-by-coordinator") continue;
    const thread = yield* projections.findThread(link.threadId).pipe(Effect.mapError(unreadable));
    if (thread === null) continue;
    if (link.reason === "launched-by-coordinator" && isLaunchedAlone(thread))
      launchedAlone.add(link.threadId);
    if (link.releasedAt === null) yield* settleWhose(thread, link.createdAt);
  }
  for (const row of yield* activeRemoteRecords) {
    const threadId = ThreadId.make(row.id);
    if (links.get(threadId)?.releasedAt === null) continue;
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unreadable));
    if (thread !== null) yield* settleRemoteWhose(thread, row.createdAt);
  }
  const keepsForPerson = Effect.fn("CoordinatorRegistry.keepsForPerson")(function* (
    threadId: ThreadId,
  ) {
    if (links.get(threadId)?.releasedAt === null && links.get(threadId)?.createdBy === "person")
      return false;
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unreadable));
    return thread !== null && (yield* claimedByPerson(thread, null));
  });
  const writeLock = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<RegistryChange>();
  const health = yield* Ref.make<SourceHealth>({
    source: "rucode-events",
    state: "silent",
    lastHeardAt: null,
    budgetSeconds: 120,
    detail: "not started",
  });

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  // A database from before coordinatorSince existed has a coordinator but no stamp; "now" counts only
  // later children as agent-launched. It protects only threads that are not already linked: a link
  // written earlier is trusted before lineage is looked at.
  if (coordinatorThreadId !== null && coordinatorSince === null) {
    const now = yield* nowIso;
    yield* store.putSetting("coordinatorSince", now, now).pipe(Effect.mapError(storeFailed));
    coordinatorSince = now;
  }
  const emit = (change: RegistryChange) => PubSub.publish(changes, change).pipe(Effect.asVoid);
  const activeLink = (threadId: ThreadId) => {
    const link = links.get(threadId);
    return link !== undefined && link.releasedAt === null ? link : undefined;
  };

  const writeFact = <K extends FactKey>(
    threadId: ThreadId,
    key: K,
    value: FactValue<K>,
    source: CoordinatorSource,
    budgetSeconds: number | null,
    observedAt: IsoDateTime,
  ) => store.putFact({ threadId, factKey: key, value, source, observedAt, budgetSeconds });

  const putFact = <K extends FactKey>(
    threadId: ThreadId,
    key: K,
    value: FactValue<K>,
    source: CoordinatorSource,
    budgetSeconds: number | null,
    observedAt: IsoDateTime,
  ) =>
    writeFact(threadId, key, value, source, budgetSeconds, observedAt).pipe(
      Effect.mapError(storeFailed),
    );

  const factsOf = (threadId: ThreadId) =>
    store.getFacts(threadId).pipe(
      Effect.map((rows) => new Map(rows.map((row) => [row.factKey, row]))),
      Effect.mapError(storeFailed),
    );

  /** A raise keeps the limit's start; a ceiling set before starts were kept has none to keep. */
  const putCeiling = Effect.fnUntraced(function* (
    threadId: ThreadId,
    usd: number,
    now: IsoDateTime,
  ) {
    const held = decodeFact("spendCeiling", (yield* factsOf(threadId)).get("spendCeiling"))?.value;
    const since = held == null ? now : held.since;
    yield* putFact(
      threadId,
      "spendCeiling",
      { usd, source: "status-tool", ...(since === undefined ? {} : { since }) },
      "status-tool",
      null,
      now,
    );
  });

  const runsFor = (link: StoredLink | undefined, runs: ReadonlyArray<StoredRun>) => {
    const workdir = link?.workdir ?? null;
    return workdir === null ? [] : runs.filter(({ view }) => sameDir(view.dir, workdir));
  };

  // The shell is a costly read, so callers ask only about a chat whose last word has expired.
  const isIdleSince = (threadId: ThreadId, statedAt: IsoDateTime) =>
    Effect.map(
      projections.getThreadShell(threadId),
      (shell) =>
        shell !== null &&
        shell.activeRunId === null &&
        (shell.pendingBackgroundTasks ?? []).length === 0 &&
        (shell.latestRunStartedAt?.epochMilliseconds ?? 0) <= Date.parse(statedAt) + SAME_TURN_MS,
    );

  /** Blocked and paused outlast their report only until the chat runs again. */
  const currentStage = Effect.fnUntraced(function* (
    threadId: ThreadId,
    ...input: Parameters<typeof resolveStage>
  ) {
    const resolution = resolveStage(...input);
    const { stage, outlasted } = resolution;
    const said = stage.value?.stage;
    if (!outlasted || (said !== "paused" && said !== "blocked")) return resolution;
    if (yield* isIdleSince(threadId, stage.observedAt)) return resolution;
    return { ...resolution, stage: { ...stage, value: null }, stale: true };
  });

  const resolveFor = Effect.fnUntraced(function* (threadId: ThreadId) {
    const facts = yield* factsOf(threadId);
    const runs = yield* store.listDispatchRuns().pipe(Effect.mapError(storeFailed));
    const link = links.get(threadId);
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unreadable));
    const reopened = yield* reopenedAt(projections, thread, facts).pipe(
      Effect.mapError(unreadable),
    );
    const now = yield* DateTime.nowAsDate;
    return {
      facts,
      resolution: yield* currentStage(
        threadId,
        facts,
        runsFor(link, runs),
        link?.createdAt ?? now.toISOString(),
        now,
        reopened,
      ).pipe(Effect.mapError(unreadable)),
    };
  });

  const openStageSegments = (threadId: ThreadId, now: IsoDateTime) =>
    store
      .listStageSegments({ threadId, since: now })
      .pipe(
        Effect.map((segments) =>
          segments.filter((segment) => segment.endedAt === null && segment.kind === "stage"),
        ),
      );

  /** The stage of each thread's open board segment, in one read. */
  const openStagesByThread = () =>
    store.listOpenStageSegments().pipe(
      Effect.map((segments) => {
        const open = new Map<ThreadId, StageValue["stage"] | null>();
        for (const segment of segments) {
          if (segment.kind === "stage") {
            open.set(segment.threadId, segment.stage);
          }
        }
        return open;
      }),
      Effect.mapError(storeFailed),
    );

  /**
   * Every change of the shown stage closes the thread's open board segment and opens the next.
   * Call it under `writeLock`: the open segment is read here, so two callers cannot both see none.
   */
  const syncSegment = Effect.fnUntraced(function* (
    threadId: ThreadId,
    stage: StageValue | null,
    now: IsoDateTime,
  ) {
    const open = (yield* openStageSegments(threadId, now)).at(-1);
    if ((open?.stage ?? null) === (stage?.stage ?? null)) return;
    if (open !== undefined) {
      yield* store.closeStageSegment(open.id, now);
    }
    if (stage !== null) {
      yield* store.appendStageSegment({
        threadId,
        kind: "stage",
        stage: stage.stage,
        step: stage.step,
        source: stageSourceOf(stage),
        startedAt: now,
      });
    }
  }, Effect.mapError(storeFailed));

  const syncThreadSegment = Effect.fnUntraced(function* (threadId: ThreadId) {
    const now = yield* nowIso;
    const { resolution } = yield* resolveFor(threadId);
    yield* syncSegment(threadId, resolution.stage.value, now);
    return resolution;
  });

  const helperCounts = Effect.fnUntraced(function* (threadId: ThreadId) {
    const counts = { claude: 0, codex: 0 };
    const running: Array<string> = [];
    const { subagents } = yield* projections
      .getThreadRecords(threadId, ["subagents"], { omitSettledSubagents: true })
      .pipe(
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: () => Effect.succeed({ subagents: [] }),
        }),
        Effect.mapError(unreadable),
      );
    for (const helper of subagents) {
      if (helper.origin !== "app_owned" || !isOrchestrationV2WorkActive(helper.status)) continue;
      const family = providerFamily(helper);
      if (family !== null) counts[family] += 1;
      running.push(helper.title ?? HELPER_NAMES[family ?? "other"]);
    }
    return running.length === 0 ? counts : { ...counts, running };
  });

  const refreshHelpers = Effect.fn("CoordinatorRegistry.refreshHelpers")(function* (
    threadId: ThreadId,
  ) {
    if (activeLink(threadId) === undefined) return;
    const next = yield* helperCounts(threadId);
    const facts = yield* factsOf(threadId);
    const current = decodeFact("helpers", facts.get("helpers"))?.value;
    if (
      current?.claude === next.claude &&
      current.codex === next.codex &&
      (current.running ?? []).join("\n") === ("running" in next ? next.running : []).join("\n")
    ) {
      return;
    }
    yield* putFact(threadId, "helpers", next, "rucode-events", null, yield* nowIso);
    yield* emit({ kind: "record-changed", threadId });
  }, writeLock.withPermit);

  /** The facts a new link starts from; later events keep them current. */
  const seedLinkFacts = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const now = yield* nowIso;
    yield* putFact(
      thread.id,
      "provider",
      { providerKind: thread.providerInstanceId, model: thread.modelSelection.model },
      "rucode-events",
      null,
      now,
    );
    const helpers = yield* helperCounts(thread.id);
    yield* putFact(thread.id, "helpers", helpers, "rucode-events", null, now);
    yield* putFact(
      thread.id,
      "pullRequests",
      (thread.pullRequests ?? [])
        .filter((link) => link.source !== "stack-dismissed")
        .map(pullRequestFact),
      "rucode-events",
      null,
      now,
    );
  });

  const writeLink = Effect.fnUntraced(function* (link: OverseenLink) {
    const thread = yield* projections.findThread(link.threadId).pipe(Effect.mapError(unreadable));
    if (thread === null) return yield* notFound(link.threadId);
    const stored: StoredLink = { ...link, workdir: thread.worktreePath };
    yield* store.putLink(stored).pipe(Effect.mapError(storeFailed));
    yield* recordFirstLink(link.threadId, link.createdAt);
    yield* settleWhose(thread, link.createdAt);
    links.set(link.threadId, stored);
    if (isLaunchedAlone(thread)) launchedAlone.add(link.threadId);
    yield* seedLinkFacts(thread);
    yield* emit({ kind: "record-changed", threadId: link.threadId });
    return link;
  });

  const remoteOf = (threadId: ThreadId) =>
    store.getRecord("remote-oversight", threadId).pipe(Effect.mapError(storeFailed));
  const releaseRemote = Effect.fn("CoordinatorRegistry.releaseRemote")(function* (
    threadId: ThreadId,
  ) {
    const existing = yield* remoteOf(threadId);
    if (Option.isNone(existing) || existing.value.body.releasedAt !== null) return false;
    const now = yield* nowIso;
    yield* store
      .putRecord({
        ...existing.value,
        status: "released",
        updatedAt: now,
        body: { ...existing.value.body, releasedAt: now },
      })
      .pipe(Effect.mapError(storeFailed));
    yield* emit({ kind: "record-changed", threadId });
    return true;
  });
  /** Another environment's coordinator launch, when no record or local link says who has it. */
  const launchedOnly = Effect.fnUntraced(function* (threadId: ThreadId) {
    // A released local link says this environment decided who has the chat.
    if (links.has(threadId) || Option.isSome(yield* remoteOf(threadId))) return null;
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unreadable));
    const launched = thread?.launchedFrom;
    if (thread === null || launched?.coordinates !== true || launched.environmentId === undefined)
      return null;
    return { thread, environmentId: launched.environmentId, name: launched.title ?? "" };
  });
  /** The launch is permanent, so only a record can end the follow it gives. */
  const endLaunchFollow = Effect.fnUntraced(function* (threadId: ThreadId) {
    const launch = yield* launchedOnly(threadId);
    if (launch === null) return false;
    const now = yield* nowIso;
    yield* store
      .putRecord({
        kind: "remote-oversight",
        id: threadId,
        threadId,
        status: "released",
        createdAt: now,
        updatedAt: now,
        body: {
          environmentId: launch.environmentId,
          coordinatorName: truncate(launch.name, 200),
          matchedBy: "scope",
          createdAt: now,
          releasedAt: now,
        },
      })
      .pipe(Effect.mapError(storeFailed));
    yield* emit({ kind: "record-changed", threadId });
    return true;
  });
  /** A linked environment's coordinator following the thread, for one with no local link. */
  const followedElsewhere = Effect.fnUntraced(function* (threadId: ThreadId) {
    const follower = (environmentId: EnvironmentId, name: string, persons: boolean) => ({
      environmentId,
      name: truncate(name, 200),
      runs: !persons,
    });
    const remote = yield* remoteOf(threadId);
    if (Option.isSome(remote)) {
      const { environmentId, coordinatorName, matchedBy, releasedAt } = remote.value.body;
      if (remote.value.status !== "active" || releasedAt !== null) return null;
      // A person's own hand-over runs their chat too.
      return follower(
        environmentId,
        coordinatorName,
        matchedBy !== "person" && isPersonsChat(threadId),
      );
    }
    // Automatic oversight skips another environment's launcher, so such a launch has no record.
    const launch = yield* launchedOnly(threadId);
    if (launch === null) return null;
    return follower(
      launch.environmentId,
      launch.name,
      yield* claimedByPerson(launch.thread, DateTime.formatIso(launch.thread.createdAt)),
    );
  });

  const chiefId = Option.isNone(settings)
    ? Effect.succeed(null)
    : settings.value.getSettings.pipe(
        Effect.map((current) => current.chiefThreadId),
        Effect.mapError(unreadable),
      );
  const chiefOn = Effect.fn("CoordinatorRegistry.chiefOn")(function* (threadId: ThreadId) {
    // A newly chosen chat has no profile of its own yet, and starts switched on.
    if (Option.getOrNull(yield* store.getSetting("chiefThreadId")) !== threadId) return true;
    return Option.getOrNull(yield* store.getSetting("chiefProfile"))?.on !== false;
  }, Effect.mapError(storeFailed));
  /** The chat left out of what is watched: the switched-on Chief. */
  const onChiefId = Effect.gen(function* () {
    const selected = yield* chiefId;
    return selected !== null && (yield* chiefOn(selected)) ? selected : null;
  });
  const releaseUnlocked = Effect.fnUntraced(function* (threadId: ThreadId) {
    const link = activeLink(threadId);
    if (link === undefined)
      return (yield* releaseRemote(threadId)) || (yield* endLaunchFollow(threadId));
    const released = { ...link, releasedAt: yield* nowIso };
    yield* store.putLink(released).pipe(Effect.mapError(storeFailed));
    links.set(threadId, released);
    yield* emit({ kind: "record-changed", threadId });
    return true;
  });
  const releaseLink = (threadId: ThreadId) => writeLock.withPermit(releaseUnlocked(threadId));

  const endedWatches = store
    .getSetting("chiefEndedWatches")
    .pipe(Effect.map(Option.getOrElse(() => [])), Effect.mapError(storeFailed));
  const saveEndedWatches = (
    watches: ReadonlyArray<{ readonly threadId: ThreadId; readonly remote: boolean }>,
  ) =>
    Effect.flatMap(nowIso, (now) =>
      store.putSetting("chiefEndedWatches", watches, now).pipe(Effect.mapError(storeFailed)),
    );

  const endWatchUnlocked = Effect.fnUntraced(function* (threadId: ThreadId) {
    const local = activeLink(threadId) !== undefined;
    const routed = local ? Option.none() : yield* remoteOf(threadId);
    const remote = Option.isSome(routed) && routed.value.body.releasedAt === null;
    if (!local && !remote) return;
    // Recorded first: a record with the watch still active is harmless, the reverse loses it.
    const others = (yield* endedWatches).filter((entry) => entry.threadId !== threadId);
    yield* saveEndedWatches([...others, { threadId, remote }]);
    yield* releaseUnlocked(threadId);
  });

  const restoreWatch = Effect.fnUntraced(function* (threadId: ThreadId, remote: boolean) {
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unreadable));
    if (thread === null) return;
    if (remote) {
      const existing = yield* remoteOf(threadId);
      if (Option.isNone(existing) || existing.value.status !== "released") return;
      yield* settleRemoteWhose(thread, existing.value.createdAt);
      yield* store
        .putRecord({
          ...existing.value,
          status: "active",
          updatedAt: yield* nowIso,
          body: { ...existing.value.body, releasedAt: null },
        })
        .pipe(Effect.mapError(storeFailed));
      yield* emit({ kind: "record-changed", threadId });
      return;
    }
    const link = links.get(threadId);
    if (link === undefined || link.releasedAt === null || coordinatorThreadId === null) return;
    const { workdir: _workdir, ...previous } = link;
    yield* writeLink({ ...previous, overseerThreadId: coordinatorThreadId, releasedAt: null });
  });

  const syncChiefWatch = Effect.gen(function* () {
    if (Option.isNone(settings)) return;
    const chief = yield* onChiefId;
    if (chief !== null) yield* endWatchUnlocked(chief);
    const ended = yield* endedWatches;
    const due = ended.filter((entry) => entry.threadId !== chief);
    if (due.length === 0) return;
    for (const { threadId, remote } of due) yield* restoreWatch(threadId, remote);
    yield* saveEndedWatches(ended.filter((entry) => entry.threadId === chief));
  }).pipe(writeLock.withPermit, Effect.withSpan("CoordinatorRegistry.syncChiefWatch"));

  if (Option.isSome(settings)) {
    const selections = yield* settings.value.subscribeChanges;
    yield* syncChiefWatch;
    yield* selections.pipe(
      Stream.map((current) => current.chiefThreadId),
      Stream.changes,
      Stream.runForEach(() => syncChiefWatch.pipe(Effect.ignore({ log: true }))),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  const scope = yield* Effect.scope;
  const pendingOversight = new Set<ThreadId>();
  const autoOversee: IngestHost["autoOversee"] = Effect.fn("CoordinatorRegistry.autoOversee")(
    function* (threadId, reason) {
      if (
        Option.isNone(directory) ||
        links.has(threadId) ||
        pendingOversight.has(threadId) ||
        threadId === coordinatorThreadId
      )
        return;
      if (threadId === (yield* chiefId)) return;
      const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unreadable));
      if (thread === null) return;
      const project = Option.isSome(projects)
        ? yield* projects.value.getShell(thread.projectId).pipe(Effect.mapError(unreadable))
        : Option.none();
      let repository: string | null = null;
      if (Option.isSome(project)) {
        const identity =
          project.value.repositoryIdentity ??
          (Option.isSome(enrichment)
            ? yield* enrichment.value.readRepositoryIdentity(project.value.workspaceRoot)
            : null);
        repository = identity?.canonicalKey ?? null;
      }
      // Peer probes must not hold the lock used by a person's release or override.
      const owner = coordinatorThreadId;
      const resolution = yield* directory.value.resolveFor({
        repository,
        branch: thread.branch,
        title: thread.title,
      });
      const persist = (resolution: Resolution) =>
        writeLock.withPermit(
          Effect.gen(function* () {
            const remote = yield* remoteOf(threadId);
            if (
              owner !== coordinatorThreadId ||
              (Option.isSome(remote) && remote.value.status !== "ended")
            )
              return;
            const now = yield* nowIso;
            const link = autoLink(
              threadId,
              reason,
              {
                coordinatorThreadId,
                coordinatorSince,
                chiefThreadId: yield* chiefId,
                linkOf: (id) => links.get(id),
                launchedAlone: (id) => launchedAlone.has(id),
              },
              now,
              resolution,
            );
            if (link === null) return;
            if ("environmentId" in link) {
              yield* settleRemoteWhose(thread, now);
              yield* store
                .putRecord({
                  kind: "remote-oversight",
                  id: threadId,
                  threadId,
                  status: "active",
                  createdAt: now,
                  updatedAt: now,
                  body: link,
                })
                .pipe(Effect.mapError(storeFailed));
              yield* emit({ kind: "record-changed", threadId });
              return;
            }
            yield* writeLink(link);
          }),
        );
      if (resolution.kind !== "pending") return yield* persist(resolution);
      pendingOversight.add(threadId);
      yield* withoutParentSpan(
        resolution.ready.pipe(
          Effect.flatMap(persist),
          Effect.catchCause((cause) =>
            Effect.logWarning("routing deferred oversight failed", { threadId, cause }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              pendingOversight.delete(threadId);
            }),
          ),
        ),
      ).pipe(Effect.forkIn(scope));
    },
  );

  /** When the chat's limit began: its approved plan or launch, else its first ceiling. */
  const limitSince = (facts: ReadonlyMap<string, StoredFact>): string | undefined => {
    const planFact = facts.get(DriverBudgets.factKey);
    const plan = decodeFact(DriverBudgets.factKey, planFact)?.value;
    if (plan != null) return plan.since ?? planFact!.observedAt;
    const launch = decodeFact("launch", facts.get("launch"))?.value;
    if (launch?.budgetUsd !== undefined) return launch.recordedAt;
    return decodeFact("spendCeiling", facts.get("spendCeiling"))?.value?.since;
  };

  // Per job, the turns the ledger had not read. Lost on restart, and rebuilt before a figure is lowered.
  const turnEstimates = new Map<
    ThreadId,
    { readonly since: string | undefined; readonly turns: ReadonlyArray<TurnEstimate> }
  >();

  const priceThread = Effect.fnUntraced(function* (threadId: ThreadId, from: number) {
    const { runs, attempts, providerTurns } = yield* projections.getThreadRecords(threadId, [
      "runs",
      "attempts",
      "providerTurns",
    ]);
    const runsById = new Map(runs.map((run) => [run.id, run]));
    const runByAttempt = new Map(
      attempts.map((attempt) => [attempt.id, runsById.get(attempt.runId)]),
    );
    let usd = 0;
    let unpricedTurns = 0;
    let activeMs = 0;
    const turns: Array<TurnEstimate> = [];
    const ordered = providerTurns.toSorted(
      (a, b) => (a.startedAt?.epochMilliseconds ?? 0) - (b.startedAt?.epochMilliseconds ?? 0),
    );
    for (const [index, turn] of ordered.entries()) {
      if (from > 0 && (turn.startedAt === null || turn.startedAt.epochMilliseconds < from)) {
        continue;
      }
      if (turn.startedAt !== null && turn.completedAt !== null) {
        activeMs += Math.max(
          0,
          turn.completedAt.epochMilliseconds - turn.startedAt.epochMilliseconds,
        );
      }
      const run = turn.runAttemptId === null ? undefined : runByAttempt.get(turn.runAttemptId);
      const input = turnPricingInput(turn, run);
      if (input === null) continue;
      const priced =
        input.model === undefined
          ? undefined
          : yield* usage.priceTokens({ ...input, model: input.model });
      const unpriced = priced === undefined || priced.costSource === "unpriced";
      const turnUsd = unpriced ? 0 : priced.costUsd;
      usd += turnUsd;
      if (unpriced) unpricedTurns++;
      const completedAt = turn.completedAt?.epochMilliseconds ?? null;
      const start = turn.startedAt?.epochMilliseconds ?? completedAt;
      const end = completedAt ?? Number.MAX_SAFE_INTEGER;
      // The slack stops at the neighbouring turns, so their records are not taken for this one's.
      const after = (ordered[index - 1]?.completedAt?.epochMilliseconds ?? -Infinity) + 1;
      const before = (ordered[index + 1]?.startedAt?.epochMilliseconds ?? Infinity) - 1;
      turns.push({
        threadId,
        completedAt,
        usd: turnUsd,
        unpriced,
        since:
          start === null
            ? end
            : Math.max(from, start - TURN_RECORD_SLACK_MS, Math.min(start, after)),
        until: start === null ? 0 : Math.min(end + TURN_RECORD_SLACK_MS, Math.max(end, before)),
      });
    }
    return { usd, unpricedTurns, turns, activeMinutes: activeMs / 60_000 };
  });

  /**
   * By the usage ledger, which also sees helpers that have no turn here, plus what turns it has not
   * read say beyond what it holds of them. Empty when it cannot be read.
   */
  const ledgerSpend = Effect.fn("CoordinatorRegistry.ledgerSpend")(
    function* (threadIds: ReadonlyArray<ThreadId>, openOnly: boolean) {
      // Read before the records, so a turn counted as read has all its records in the sums.
      const lastIngestAt = yield* ledger.readThrough();
      const readThrough = lastIngestAt?.epochMilliseconds ?? -Infinity;
      const listed = yield* store.listJobs(threadIds);
      const jobs = yield* Effect.forEach(
        openOnly ? listed.filter((job) => !job.finished) : listed,
        (job) =>
          Effect.map(factsOf(ThreadId.make(job.jobThreadId)), (facts) => {
            const start = limitSince(facts);
            return { ...job, start, ...(start === undefined ? {} : { since: Date.parse(start) }) };
          }),
      );
      const estimates = jobs.map((job) => {
        const held = turnEstimates.get(ThreadId.make(job.jobThreadId));
        return held !== undefined && held.since === job.start ? held : undefined;
      });
      const windows = estimates
        .flatMap((held) => held?.turns ?? [])
        .map((turn, index) => ({ ...turn, key: String(index) }));
      // Asked before the job sums, which therefore hold at least these records.
      const inTurns = new Map(
        windows.length === 0
          ? []
          : (yield* ledger.threadCosts(windows)).map((cost) => [cost.key, cost]),
      );
      const costs = yield* ledgerCosts(jobs);
      let window = 0;
      return new Map(
        jobs.map((job, index) => {
          const jobThreadId = ThreadId.make(job.jobThreadId);
          const { usd, ownUsd, unpriced } = costs[index]!;
          let driverUsd = ownUsd;
          let helpersUsd = usd - ownUsd;
          let unreadUnpriced = 0;
          const held = estimates[index];
          const unread = (held?.turns ?? []).filter((turn) => {
            const inLedger = inTurns.get(String(window++));
            if (
              // An answer the ledger could not price would swap the estimate for nothing.
              inLedger?.unpriced === 0 &&
              turn.completedAt !== null &&
              readThrough >= turn.completedAt
            ) {
              return false;
            }
            const beyond = Math.max(0, turn.usd - (inLedger?.usd ?? 0));
            if (turn.threadId === jobThreadId) driverUsd += beyond;
            else helpersUsd += beyond;
            if (turn.unpriced && inLedger === undefined) unreadUnpriced++;
            return true;
          });
          let kept = held;
          if (held !== undefined && turnEstimates.get(jobThreadId) === held) {
            kept = { since: held.since, turns: unread };
            turnEstimates.set(jobThreadId, kept);
          }
          return [
            job.jobThreadId,
            {
              driverUsd,
              helpersUsd,
              unpriced: Math.max(unpriced, unreadUnpriced),
              since: job.start,
              estimates: kept,
            },
          ];
        }),
      );
    },
    Effect.provideService(UsageLedgerStore, ledger),
    Effect.provideService(CoordinatorStore.CoordinatorStore, store),
    Effect.provide(Path.layer),
    Effect.catchCause((cause) =>
      Effect.logWarning("Reading spend from the usage ledger failed", { cause }).pipe(
        Effect.as(new Map<string, never>()),
      ),
    ),
  );

  const recomputeSpend = Effect.fn("CoordinatorRegistry.recomputeSpend")(function* (
    threadId: ThreadId,
  ) {
    const now = yield* nowIso;
    const since = limitSince(yield* factsOf(threadId));
    const from = since === undefined ? 0 : Date.parse(since);
    const driver = yield* priceThread(threadId, from).pipe(Effect.mapError(unreadable));
    let helpersUsd = 0;
    let unpricedTurns = driver.unpricedTurns;
    const turns = [...driver.turns];
    const children = yield* projections
      .listAppOwnedChildThreadIds(threadId)
      .pipe(Effect.mapError(unreadable));
    for (const childId of children) {
      const child = yield* priceThread(childId, from).pipe(Effect.mapError(unreadable));
      helpersUsd += child.usd;
      unpricedTurns += child.unpricedTurns;
      turns.push(...child.turns);
    }
    turnEstimates.set(threadId, { since, turns });
    const read = (yield* ledgerSpend([threadId], false)).get(threadId);
    const stored = decodeFact("spend", (yield* factsOf(threadId)).get("spend"))?.value;
    yield* store
      .inTransaction(
        Effect.gen(function* () {
          let spent = { driverUsd: driver.usd, helpersUsd, unpricedTurns };
          if (read !== undefined && read.since === since) {
            spent = {
              driverUsd: read.driverUsd,
              helpersUsd: read.helpersUsd,
              unpricedTurns: read.unpriced,
            };
          } else {
            // With no ledger to say otherwise, this job's stored figure is not lowered.
            if (stored != null && stored.since === since) {
              spent = {
                driverUsd: Math.max(stored.driverUsd ?? 0, spent.driverUsd),
                helpersUsd: Math.max(stored.helpersUsd ?? 0, spent.helpersUsd),
                unpricedTurns: Math.max(stored.unpricedTurns ?? 0, spent.unpricedTurns),
              };
            }
          }
          yield* writeFact(
            threadId,
            "activeMinutes",
            driver.activeMinutes,
            "rucode-events",
            null,
            now,
          );
          yield* writeFact(
            threadId,
            "spend",
            {
              usd: spent.driverUsd + spent.helpersUsd,
              ceilingUsd: null,
              ceilingSource: null,
              ...spent,
              ...(since === undefined ? {} : { since }),
            },
            "usage-pricing",
            SPEND_BUDGET_SECONDS,
            now,
          );
        }),
      )
      .pipe(Effect.mapError(storeFailed));
  });

  /** Shell helpers spend with no turn to recompute on, so what is shown is raised on a timer too. */
  const raiseSpend = Effect.gen(function* () {
    const watched = [...links.values()].flatMap(({ threadId, releasedAt }) =>
      releasedAt === null ? [threadId] : [],
    );
    const read = yield* ledgerSpend(watched, true);
    for (const threadId of watched) {
      const cost = read.get(threadId);
      if (cost === undefined) continue;
      const { since } = cost;
      const held = decodeFact("spend", (yield* factsOf(threadId)).get("spend"))?.value;
      // Start again from the turns when a limit has begun since the sums were stored, or when the
      // ledger reads lower and which turns it has not read is unknown.
      if (
        held != null &&
        (held.since !== since ||
          (cost.estimates === undefined && cost.driverUsd + cost.helpersUsd < held.usd - 0.01))
      ) {
        yield* recomputeSpend(threadId).pipe(
          Effect.andThen(emit({ kind: "record-changed", threadId })),
          // One unreadable chat must not stop the others being raised.
          Effect.catchCause((cause) =>
            Effect.logWarning("Recomputing a job's spend failed", { threadId, cause }),
          ),
        );
        continue;
      }
      const raised = yield* store.inTransaction(
        Effect.gen(function* () {
          const facts = yield* factsOf(threadId);
          // A newer limit landed while the ledger was read; the next minute counts from it.
          if (limitSince(facts) !== since) return false;
          // A turn was priced while the ledger was read; the next minute includes it.
          if (turnEstimates.get(threadId) !== cost.estimates) return false;
          const stored = decodeFact("spend", facts.get("spend"))?.value;
          const floor = cost.estimates === undefined ? stored : undefined;
          const driverUsd = Math.max(floor?.driverUsd ?? 0, cost.driverUsd);
          const helpersUsd = Math.max(floor?.helpersUsd ?? 0, cost.helpersUsd);
          const unpricedTurns = Math.max(floor?.unpricedTurns ?? 0, cost.unpriced);
          // A whole cent, so rounding alone never wakes the clients.
          if (
            Math.abs(driverUsd - (stored?.driverUsd ?? 0)) < 0.01 &&
            Math.abs(helpersUsd - (stored?.helpersUsd ?? 0)) < 0.01 &&
            unpricedTurns === (stored?.unpricedTurns ?? 0)
          ) {
            return false;
          }
          yield* writeFact(
            threadId,
            "spend",
            {
              usd: driverUsd + helpersUsd,
              ceilingUsd: null,
              ceilingSource: null,
              driverUsd,
              helpersUsd,
              unpricedTurns,
              ...(since === undefined ? {} : { since }),
            },
            "usage-pricing",
            SPEND_BUDGET_SECONDS,
            yield* nowIso,
          );
          return true;
        }),
      );
      if (raised) yield* emit({ kind: "record-changed", threadId });
    }
  });

  /**
   * Checks evidence for a ready-to-merge claim, read from the host for every open pull request
   * no active watch shows green. Null when there is nothing to read, leaving the stored facts.
   */
  const liveChecksPassing = Effect.fnUntraced(function* (
    threadId: ThreadId,
    stage: CoordinatorStage | undefined,
  ) {
    if (stage !== "ready-to-merge" || Option.isNone(pullRequestService)) return null;
    const service = pullRequestService.value;
    const { resolution } = yield* resolveFor(threadId);
    if (resolution.evidence.gatePassed || resolution.owner === "dispatch") return null;
    const thread = yield* projections.getThreadRecords(threadId, []).pipe(
      Effect.map((records) => records.thread),
      Effect.orElseSucceed(() => null),
    );
    const open = (thread?.pullRequests ?? []).filter(
      (link) => link.source !== "stack-dismissed" && (link.snapshot?.state ?? "open") === "open",
    );
    if (thread === null || open.length === 0) return null;
    const now = (yield* DateTime.now).epochMilliseconds;
    // A host read just after a push can still show the commit before it.
    const justPushed = open.some(
      (link) => link.pushedAt !== undefined && now - Date.parse(link.pushedAt) < PUSH_GRACE_MS,
    );
    if (justPushed) return false;
    return yield* Effect.forEach(
      open,
      (link) =>
        link.watch !== undefined && pullRequestFact(link).checks === "passing"
          ? Effect.succeed(true)
          : headPassed(service, thread.projectId, link),
      { concurrency: 4 },
    ).pipe(
      Effect.map((passed) => passed.every(Boolean)),
      // One limit for all reads, so many pull requests cannot stretch the report's call.
      Effect.timeout("20 seconds"),
      Effect.orElseSucceed(() => false),
    );
  });

  const withLive = (evidence: StageResolution["evidence"], live: boolean | null) =>
    live === null ? evidence : { ...evidence, checksPassing: live };

  const storePullRequests = Effect.fn("CoordinatorRegistry.storePullRequests")(function* (
    threadId: ThreadId,
    update: (
      previous: ReadonlyArray<CoordinatorPullRequest>,
    ) => ReadonlyArray<CoordinatorPullRequest>,
    observedAt: IsoDateTime,
  ) {
    const facts = yield* factsOf(threadId);
    const previous = decodeFact("pullRequests", facts.get("pullRequests"))?.value ?? [];
    const next = update(previous);
    yield* putFact(threadId, "pullRequests", next, "rucode-events", null, observedAt);
    for (const { number, repository, state } of next) {
      if (state !== "merged" && state !== "closed") continue;
      if (
        previous.some(
          (pr) => pr.repository === repository && pr.number === number && pr.state === state,
        )
      )
        continue;
      yield* emit({ kind: "pull-request-state", threadId, number, repository, state });
    }
    yield* emit({ kind: "record-changed", threadId });
  });

  const runThreads = yield* CoordinatorRunThreadsSlot;
  const previousRunThreads = runThreads.current;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      runThreads.current = (thread) =>
        isCoordinatorRunThread(
          thread,
          coordinatorThreadId,
          links.get(thread.id),
          isPersonsChat(thread.id),
        );
    }),
    () =>
      Effect.sync(() => {
        runThreads.current = previousRunThreads;
      }),
  );

  const personByThread = new Map<ThreadId, boolean>();
  const readStartedByPerson = Effect.fn("CoordinatorRegistry.readStartedByPerson")(function* (
    thread: RoleThread,
  ) {
    const seen = new Set<ThreadId>();
    let source = thread;
    let startedByPerson: boolean;
    while (true) {
      if (isJarvisThread(source)) {
        startedByPerson = true;
        break;
      }
      const cached = personByThread.get(source.id);
      if (cached !== undefined) {
        startedByPerson = cached;
        break;
      }
      seen.add(source.id);
      const from = source.handedOffFrom;
      if (from !== undefined) {
        if (Option.isNone(environment)) return null;
        if (from.environmentId === (yield* environment.value.getEnvironmentId)) {
          if (seen.has(from.threadId)) return null;
          const previous = yield* projections.findThread(from.threadId);
          if (previous === null) return null;
          source = previous;
          continue;
        }
      }
      // Imported history describes the message role, but the first run records who started it here.
      const { runs } = yield* projections.getThreadRecords(source.id, ["runs"]);
      let first = runs[0];
      for (const run of runs) {
        if (first === undefined || run.ordinal < first.ordinal) first = run;
      }
      if (first === undefined) return null;
      const messages = yield* projections.getMessagesById(source.id, [first.userMessageId]);
      const opening = messages.get(first.userMessageId);
      if (opening === undefined) return null;
      startedByPerson =
        opening.createdBy === "user" &&
        opening.senderThreadId === undefined &&
        opening.linkedSender === undefined;
      break;
    }
    for (const id of seen) personByThread.set(id, startedByPerson);
    return startedByPerson;
  });

  const resolveThreadRole = Effect.fn("CoordinatorRegistry.resolveThreadRole")(
    function* (thread: RoleThread) {
      const facts = {
        chiefThreadId: yield* chiefId,
        coordinatorThreadId,
        startedByPerson: false,
      };
      const role = threadRole(thread, facts);
      if (role !== "agent-chat") return role;
      const startedByPerson = yield* readStartedByPerson(thread);
      return startedByPerson === null ? null : threadRole(thread, { ...facts, startedByPerson });
    },
    Effect.orElseSucceed(() => null),
  );

  const roles = yield* ThreadRoleSlot;
  const previousRole = roles.current;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      roles.current = resolveThreadRole;
    }),
    () =>
      Effect.sync(() => {
        roles.current = previousRole;
      }),
  );

  const host: IngestHost = {
    coordinatorThreadId: () => coordinatorThreadId,
    coordinatorSince: () => coordinatorSince,
    linkOf: (threadId) => links.get(threadId),
    launchedAlone: (threadId) => launchedAlone.has(threadId),
    isOverseen: (threadId) => activeLink(threadId) !== undefined,
    autoOversee,
    emit,
    setProvider: (threadId, thread) =>
      Effect.flatMap(nowIso, (now) =>
        putFact(
          threadId,
          "provider",
          { providerKind: thread.providerInstanceId, model: thread.modelSelection.model },
          "rucode-events",
          null,
          now,
        ),
      ),
    // A launch is linked before it has made its worktree.
    recordLaunchedWorkdir: Effect.fn("CoordinatorRegistry.recordLaunchedWorkdir")(function* (
      threadId,
      workdir,
    ) {
      const link = activeLink(threadId);
      if (link === undefined || link.workdir !== null || !launchedAlone.has(threadId)) return;
      const stored: StoredLink = { ...link, workdir };
      yield* store.putLink(stored).pipe(Effect.mapError(storeFailed));
      links.set(threadId, stored);
      yield* emit({ kind: "record-changed", threadId });
    }, writeLock.withPermit),
    refreshHelpers,
    setPullRequest: Effect.fn("CoordinatorRegistry.setPullRequest")(function* (threadId, link) {
      const entry = pullRequestFact(link);
      yield* storePullRequests(
        threadId,
        (previous) => {
          const others = previous.filter(
            (pr) => pr.number !== entry.number || pr.repository !== entry.repository,
          );
          return link.source === "stack-dismissed" ? others : [...others, entry];
        },
        yield* nowIso,
      );
      return entry;
    }),
    replacePullRequests: Effect.fn("CoordinatorRegistry.replacePullRequests")(
      function* (threadId, links, observedAt) {
        yield* storePullRequests(
          threadId,
          () => links.filter((link) => link.source !== "stack-dismissed").map(pullRequestFact),
          observedAt,
        );
      },
    ),
    setWaitingOnPerson: Effect.fn("CoordinatorRegistry.setWaitingOnPerson")(
      function* (threadId, since) {
        yield* putFact(
          threadId,
          "waitingOn",
          { kind: "person", label: "question", since },
          "rucode-events",
          null,
          yield* nowIso,
        );
        yield* emit({ kind: "record-changed", threadId });
      },
    ),
    clearWaitingOnPerson: Effect.fn("CoordinatorRegistry.clearWaitingOnPerson")(
      function* (threadId) {
        const facts = yield* factsOf(threadId);
        const current = decodeFact("waitingOn", facts.get("waitingOn"));
        if (current?.value?.kind !== "person" || current.source !== "rucode-events") return;
        yield* putFact(threadId, "waitingOn", null, "rucode-events", null, yield* nowIso);
        yield* emit({ kind: "record-changed", threadId });
      },
    ),
    recordFailure: Effect.fn("CoordinatorRegistry.recordFailure")(function* (threadId, failure) {
      const now = yield* nowIso;
      // One transaction, so a failed waitingOn write cannot leave the failure half recorded.
      yield* store
        .inTransaction(
          Effect.gen(function* () {
            yield* writeFact(
              threadId,
              "failure",
              { ...failure, at: now },
              "rucode-events",
              null,
              now,
            );
            if (failure.errorClass === "usage_limit") {
              yield* writeFact(
                threadId,
                "waitingOn",
                {
                  kind: "usage-limit",
                  label: "usage limit",
                  since: now,
                  ...(failure.resetAt === undefined ? {} : { resetAt: failure.resetAt }),
                },
                "rucode-events",
                null,
                now,
              );
            }
          }),
        )
        .pipe(Effect.mapError(storeFailed));
      yield* emit({ kind: "record-changed", threadId });
    }),
    clearFailure: Effect.fn("CoordinatorRegistry.clearFailure")(function* (threadId) {
      const facts = yield* factsOf(threadId);
      const failed = decodeFact("failure", facts.get("failure"))?.value != null;
      const limited =
        decodeFact("waitingOn", facts.get("waitingOn"))?.value?.kind === "usage-limit";
      if (!failed && !limited) return;
      const now = yield* nowIso;
      if (failed) yield* putFact(threadId, "failure", null, "rucode-events", null, now);
      if (limited) yield* putFact(threadId, "waitingOn", null, "rucode-events", null, now);
      yield* emit({ kind: "record-changed", threadId });
    }),
    setLastHeard: (threadId, at) =>
      Effect.flatMap(nowIso, (now) =>
        putFact(threadId, "lastHeardAt", at, "rucode-events", null, now),
      ),
    recomputeSpend,
    setHealth: (next) => Ref.set(health, next),
  };

  const buildRecord = Effect.fnUntraced(function* (input: {
    readonly link: StoredLink;
    readonly thread: OrchestrationV2AppThread;
    readonly facts: ReadonlyMap<string, StoredFact>;
    readonly runs: ReadonlyArray<StoredRun>;
    readonly allRuns: ReadonlyArray<StoredRun>;
    readonly readParts: ReadParts | undefined;
    readonly sources: ReadonlyArray<SourceHealth>;
    readonly now: Date;
  }) {
    const { link, thread, facts, runs, sources, now } = input;
    const fresh = <A>(fact: Fact<A>): Fact<A> =>
      readFact(fact, sources, now).kind === "known" ? fact : { ...fact, value: null };
    const factOf = <K extends FactKey>(
      key: K,
      fallbackSource: CoordinatorSource,
    ): Fact<NonNullable<FactValue<K>>> => {
      const stored = decodeFact(key, facts.get(key));
      return stored === undefined || stored.value == null
        ? {
            value: null,
            source: stored?.source ?? fallbackSource,
            observedAt: stored?.observedAt ?? link.createdAt,
            budgetSeconds: stored?.budgetSeconds ?? null,
          }
        : { ...stored, value: stored.value };
    };

    const reopened = yield* reopenedAt(projections, thread, facts);
    const { stage, stale } = yield* currentStage(
      thread.id,
      facts,
      runs,
      link.createdAt,
      now,
      reopened,
    );
    const latestRun = runs[0];
    const runFact: Fact<NonNullable<CoordinatorThreadRecord["run"]["value"]>> =
      latestRun === undefined
        ? { value: null, source: "dispatch-feed", observedAt: link.createdAt, budgetSeconds: null }
        : {
            value: latestRun.view,
            source: "dispatch-feed",
            observedAt: latestRun.view.lastRowAt,
            budgetSeconds: latestRun.view.everySeconds * RUN_LIVENESS_HEARTBEATS,
          };
    const progress: CoordinatorThreadRecord["progress"] =
      latestRun === undefined
        ? { value: [], source: "dispatch-feed", observedAt: link.createdAt, budgetSeconds: null }
        : {
            ...runFact,
            value: [
              {
                kind: "phases",
                done: latestRun.view.phases.passed,
                total: latestRun.view.phases.total,
              },
            ],
          };

    const stored = factOf("spend", "usage-pricing");
    const since = limitSince(facts);
    // Sums stored before this job's limit began say nothing about it until they are read again.
    const lastJobs =
      stored.value !== null &&
      since !== undefined &&
      stored.value.since !== since &&
      Date.parse(stored.observedAt) < Date.parse(since);
    const spendFact =
      stored.value === null || !lastJobs
        ? stored
        : {
            ...stored,
            value: { ...stored.value, usd: 0, driverUsd: 0, helpersUsd: 0, since },
          };
    // A ceiling reported before this job began was the last job's.
    const reported = decodeFact("spendCeiling", facts.get("spendCeiling"));
    const ceiling =
      reported === undefined ||
      (since !== undefined && Date.parse(reported.observedAt) < Date.parse(since))
        ? null
        : reported.value;
    const spend =
      spendFact.value === null || ceiling === null
        ? spendFact
        : {
            ...spendFact,
            value: { ...spendFact.value, ceilingUsd: ceiling.usd, ceilingSource: ceiling.source },
          };

    const plan = decodeFact(DriverBudgets.factKey, facts.get(DriverBudgets.factKey))?.value;
    const launch = decodeFact("launch", facts.get("launch"))?.value;
    let budget: CoordinatorThreadRecord["budget"];
    let partsKnown = false;
    if (plan !== undefined || launch !== undefined || spend.value !== null) {
      const initiative =
        launch?.initiativeId ??
        input.allRuns.find(({ view }) => view.threadId === thread.id)?.view.initiative ??
        latestRun?.view.initiative;
      const parts = input.allRuns.flatMap(({ view }) => {
        if (initiative != null) return view.initiative === initiative ? [view] : [];
        const own =
          view.threadId === thread.id || (link.workdir !== null && sameDir(view.dir, link.workdir));
        return own && view.initiative === null ? [view] : [];
      });
      const planned =
        initiative != null && input.readParts
          ? yield* input.readParts(initiative, link.workdir === null ? [] : [link.workdir])
          : null;
      partsKnown = parts.length > 0 || (planned?.ids.length ?? 0) > 0;
      let activeMinutes = lastJobs
        ? 0
        : (decodeFact("activeMinutes", facts.get("activeMinutes"))?.value ?? 0);
      if (plan?.highMinutes != null) {
        const { providerTurns } = yield* projections.getThreadRecords(
          thread.id,
          ["providerTurns"],
          { runningProviderTurnsOnly: true },
        );
        for (const { startedAt } of providerTurns) {
          if (
            startedAt !== null &&
            (since === undefined || startedAt.epochMilliseconds >= Date.parse(since))
          )
            activeMinutes += Math.max(0, now.getTime() - startedAt.epochMilliseconds) / 60_000;
        }
      }
      budget = {
        highMinutes: plan?.highMinutes ?? null,
        // A ceiling reported during the job replaces the limit it was planned with.
        highUsd: plan?.highUsd == null ? null : (ceiling?.usd ?? plan.highUsd),
        activeMinutes,
        spentUsd: spend.value?.usd ?? 0,
        finishedShare: finishedShare(parts, planned?.ids),
        ...(plan?.finishBy == null ? {} : { finishBy: plan.finishBy }),
      };
    }
    const statedWait = factOf("waitingOn", "rucode-events");
    const freshWait =
      statedWait.value === null ? { ...statedWait, budgetSeconds: null } : fresh(statedWait);
    const waitingOn =
      freshWait.value === null &&
      statedWait.value !== null &&
      (yield* isIdleSince(thread.id, statedWait.observedAt))
        ? fresh({ ...statedWait, budgetSeconds: null })
        : freshWait;
    const status = fresh(factOf("status", "status-tool"));
    const nextExpected = factOf("nextExpected", "coordinator");
    const run = fresh(runFact);
    const hold = decodeFact("hold", facts.get("hold"))?.value ?? null;
    const stageClaim = decodeFact("stageClaim", facts.get("stageClaim"))?.value ?? null;
    const failure = decodeFact("failure", facts.get("failure"))?.value ?? null;
    const holdActive = hold !== null && Date.parse(hold.until) > now.getTime();
    const health: CoordinatorThreadRecord["health"] =
      stage.value?.stage === "done"
        ? "done"
        : holdActive
          ? "paused"
          : failure !== null
            ? "failed"
            : stale || (runFact.value !== null && run.value === null)
              ? "stale"
              : waitingOn.value?.kind === "person" ||
                  (status.value !== null && status.value.needs !== "nothing") ||
                  stageClaim !== null
                ? "attention"
                : "ok";

    const closedAt =
      thread.archivedAt ??
      (thread.settledOverride === "settled" ? (thread.settledAt ?? thread.updatedAt) : null);
    const { parentThreadId, relationshipToParent } = thread.lineage;
    const helper =
      relationshipToParent === "subagent" && parentThreadId !== null
        ? {
            parentThreadId,
            running:
              closedAt === null &&
              (yield* projections.getThreadShell(thread.id))?.activeRunId != null,
          }
        : null;
    const built: CoordinatorThreadRecord = {
      threadId: link.threadId,
      projectId: thread.projectId,
      title: thread.title,
      link: {
        threadId: link.threadId,
        overseerThreadId: link.overseerThreadId,
        reason: link.reason,
        createdAt: link.createdAt,
        createdBy: link.createdBy,
        releasedAt: link.releasedAt,
      },
      settledAt: closedAt === null ? null : DateTime.formatIso(closedAt),
      helper,
      provider: fresh(factOf("provider", "rucode-events")),
      helpers: fresh(factOf("helpers", "rucode-events")),
      status,
      stage,
      health,
      group: "on-track",
      waitingOn,
      nextExpected: fresh(nextExpected),
      spend: fresh(spend),
      ...(budget === undefined ? {} : { budget }),
      run,
      progress: fresh(progress),
      pullRequests: fresh(factOf("pullRequests", "rucode-events")),
      stageClaim,
      hold,
      lastHeardAt: decodeFact("lastHeardAt", facts.get("lastHeardAt"))?.value ?? null,
    };
    return {
      ...built,
      group: threadGroup(built, now),
      ...(input.readParts && {
        partsKnown,
        // A reported check-in can fall after the status tool's freshness deadline.
        ...(nextExpected.value?.basis === "reported" && { reportedNextExpected: nextExpected }),
      }),
    };
  }, Effect.mapError(unreadable));

  const buildRecords = Effect.fnUntraced(function* (only?: ThreadId, readParts?: ReadParts) {
    const nowDate = yield* DateTime.nowAsDate;
    const sources = [yield* Ref.get(health)];
    const allFacts = yield* store.listFacts().pipe(Effect.mapError(storeFailed));
    const runs = yield* store.listDispatchRuns().pipe(Effect.mapError(storeFailed));
    const open = yield* openStagesByThread();
    const records: Array<BudgetRecord> = [];
    const hidden = yield* onChiefId;
    for (const link of links.values()) {
      if (
        link.releasedAt !== null ||
        link.threadId === hidden ||
        (only !== undefined && link.threadId !== only)
      )
        continue;
      const thread = yield* projections.findThread(link.threadId).pipe(Effect.mapError(unreadable));
      if (thread === null || thread.deletedAt !== null) continue;
      const facts = new Map(
        allFacts.filter((row) => row.threadId === link.threadId).map((row) => [row.factKey, row]),
      );
      const built = yield* buildRecord({
        link,
        thread,
        facts,
        runs: runsFor(link, runs),
        allRuns: runs,
        readParts,
        sources,
        now: nowDate,
      });
      // A build's stage can be stale by the time it holds the lock, so a mismatch is re-resolved from current facts.
      if ((open.get(link.threadId) ?? null) !== (built.stage.value?.stage ?? null)) {
        yield* writeLock.withPermit(syncThreadSegment(link.threadId));
      }
      records.push(built);
    }
    return records.toSorted(
      (a, b) =>
        GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) ||
        Date.parse(a.link.createdAt) - Date.parse(b.link.createdAt),
    );
  });

  const claimFor = (reason: StageRefusal, by: "status-tool" | "coordinator", at: IsoDateTime) => ({
    stage: reason === "done-needs-evidence" ? ("done" as const) : ("ready-to-merge" as const),
    by,
    at,
    missing: reason,
  });

  const clearClaimBy = Effect.fnUntraced(function* (
    threadId: ThreadId,
    facts: ReadonlyMap<string, StoredFact>,
    by: "status-tool" | "coordinator",
    now: IsoDateTime,
  ) {
    const claim = decodeFact("stageClaim", facts.get("stageClaim"))?.value ?? null;
    if (claim?.by === by) yield* putFact(threadId, "stageClaim", null, by, null, now);
  });

  const updateCoordinator = Effect.fn("CoordinatorRegistry.updateCoordinator")(
    function* <A>(
      threadId: ThreadId | null,
      writeSettings: (released: number) => Effect.Effect<A, CoordinatorError>,
      releaseLinks: boolean,
    ) {
      const now = yield* nowIso;
      const since =
        threadId === null ? null : threadId === coordinatorThreadId ? coordinatorSince : now;
      const active = [...links.values()].filter((link) => link.releasedAt === null);
      const released = releaseLinks ? active.map((link) => ({ ...link, releasedAt: now })) : [];
      const value = yield* store
        .inTransaction(
          Effect.gen(function* () {
            for (const link of released) yield* store.putLink(link);
            // Removing a coordinator releases its threads, those paused for Chief included.
            if (releaseLinks) yield* store.putSetting("chiefEndedWatches", [], now);
            const value = yield* writeSettings(released.length);
            yield* store.putSetting("coordinatorSince", since, now);
            yield* store.putSetting("coordinatorThreadId", threadId, now);
            return value;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "CoordinatorError" ? error : storeFailed(error),
          ),
        );
      const previous = coordinatorThreadId;
      coordinatorThreadId = threadId;
      coordinatorSince = since;
      for (const link of released) links.set(link.threadId, link);
      const handedOver = previous === threadId ? [] : [previous, threadId];
      const changed = handedOver.length === 0 ? released : active;
      for (const id of [...handedOver, ...changed.map((link) => link.threadId)])
        if (id !== null) yield* emit({ kind: "record-changed", threadId: id });
      return value;
    },
    Effect.uninterruptible,
    writeLock.withPermit,
  );

  return CoordinatorRegistry.of({
    start: Effect.fn("CoordinatorRegistry.start")(function* () {
      for (const { threadId, releasedAt } of links.values()) {
        if (releasedAt !== null) continue;
        yield* refreshHelpers(threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Refreshing coordinator helper counts failed", { threadId, error }),
          ),
        );
      }
      yield* raiseSpend.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Raising coordinator spend failed", { cause }),
        ),
        Effect.repeat(Schedule.spaced("1 minute")),
        Effect.forkScoped,
      );
      yield* runDomainEventIngest(host).pipe(Effect.provide(ingestContext));
    }),
    records: buildRecords(),
    budgetRecords: Effect.fn("CoordinatorRegistry.budgetRecords")((readParts) =>
      buildRecords(undefined, readParts),
    ),
    record: Effect.fn("CoordinatorRegistry.record")(function* (threadId) {
      if (activeLink(threadId) === undefined) return yield* notFound(threadId);
      const [found] = yield* buildRecords(threadId);
      if (found === undefined) return yield* notFound(threadId);
      return found;
    }),
    oversee: Effect.fn("CoordinatorRegistry.oversee")(function* ({ threadId, reason, createdBy }) {
      return yield* writeLock.withPermit(
        Effect.gen(function* () {
          if (coordinatorThreadId === null) {
            return yield* new CoordinatorError({
              reason: "not_configured",
              detail: "no coordinator thread is set",
            });
          }
          if (threadId === (yield* chiefId)) {
            return yield* new CoordinatorError({
              reason: "grant_refused",
              detail: "Chief cannot be overseen.",
            });
          }
          const existing = activeLink(threadId);
          if (existing !== undefined) {
            // The person's hand-over takes a chat that is only followed, keeping why it was.
            if (createdBy === "person") {
              const { workdir: _workdir, ...link } = existing;
              return yield* writeLink({
                ...link,
                overseerThreadId: coordinatorThreadId,
                createdBy,
              });
            }
            if (existing.reason === reason && existing.overseerThreadId === coordinatorThreadId) {
              const { workdir: _workdir, ...link } = existing;
              return link;
            }
            // The ingest may link a new helper as launched-by-coordinator before its launcher says what it is.
            if (
              existing.reason === "launched-by-coordinator" &&
              existing.createdBy === "auto" &&
              reason === "evidence-helper" &&
              existing.overseerThreadId === coordinatorThreadId
            ) {
              return yield* writeLink({
                threadId,
                overseerThreadId: coordinatorThreadId,
                reason,
                createdAt: existing.createdAt,
                createdBy,
                releasedAt: null,
              });
            }
            return yield* new CoordinatorError({
              reason: "grant_refused",
              detail: `thread ${threadId} is already overseen (${existing.reason}); release it first`,
            });
          }
          const link = yield* writeLink({
            threadId,
            overseerThreadId: coordinatorThreadId,
            reason,
            createdAt: yield* nowIso,
            createdBy,
            releasedAt: null,
          });
          yield* releaseRemote(threadId);
          return link;
        }),
      );
    }),
    endRemoteOversight: Effect.fn("CoordinatorRegistry.endRemoteOversight")(
      function* (threadId, environmentId) {
        const ended = yield* writeLock.withPermit(
          Effect.gen(function* () {
            const existing = yield* remoteOf(threadId);
            if (
              Option.isNone(existing) ||
              existing.value.status !== "active" ||
              existing.value.body.environmentId !== environmentId
            )
              return null;
            const now = yield* nowIso;
            yield* store
              .putRecord({
                ...existing.value,
                status: "ended",
                updatedAt: now,
                body: { ...existing.value.body, releasedAt: now },
              })
              .pipe(Effect.mapError(storeFailed));
            yield* emit({ kind: "record-changed", threadId });
            return existing.value.body.matchedBy;
          }),
        );
        if (ended === "scope") yield* autoOversee(threadId, "launched-by-coordinator");
        if (ended === "dispatch" && !isPairSeatThreadId(threadId))
          yield* autoOversee(threadId, "dispatch-driver");
      },
    ),
    release: Effect.fn("CoordinatorRegistry.release")(function* (threadId) {
      if (!(yield* releaseLink(threadId))) return yield* notFound(threadId);
    }),
    endWatchForChief: Effect.fn("CoordinatorRegistry.endWatchForChief")(
      (threadId: ThreadId) => endWatchUnlocked(threadId),
      writeLock.withPermit,
    ),
    syncChiefWatch,
    setCoordinatorThread: Effect.fn("CoordinatorRegistry.setCoordinatorThread")(
      (threadId, writeSettings = Effect.void) =>
        updateCoordinator(threadId, () => writeSettings, false),
    ),
    removeCoordinator: Effect.fn("CoordinatorRegistry.removeCoordinator")(
      <A>(writeSettings: (released: number) => Effect.Effect<A, CoordinatorError>) =>
        updateCoordinator(null, writeSettings, true),
    ),
    coordinatorThreadId: Effect.sync(() => coordinatorThreadId),
    coordinatorSince: Effect.sync(() => coordinatorSince),
    setSpendCeiling: Effect.fn("CoordinatorRegistry.setSpendCeiling")(function* (threadId, usd) {
      const now = yield* DateTime.now;
      yield* putCeiling(threadId, usd, IsoDateTime.make(DateTime.formatIso(now)));
    }, writeLock.withPermit),
    reportStatus: Effect.fn("CoordinatorRegistry.reportStatus")(function* (threadId, report) {
      const live = yield* liveChecksPassing(threadId, report.stage);
      return yield* writeLock.withPermit(
        Effect.gen(function* () {
          const nowDate = yield* DateTime.nowAsDate;
          const now = nowDate.toISOString();
          const budget =
            report.nextReportBy === undefined
              ? STATUS_TOOL_BUDGET_SECONDS
              : Math.max(0, (Date.parse(report.nextReportBy) - nowDate.getTime()) / 1000);
          const shell = yield* projections
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          yield* putFact(
            threadId,
            "status",
            {
              threadStatus: shell?.status ?? "unknown",
              update: report.update,
              needs: report.needs,
            },
            "status-tool",
            budget,
            now,
          );
          yield* putFact(
            threadId,
            "waitingOn",
            report.needs === "nothing"
              ? null
              : {
                  kind: "coordinator",
                  label: truncate(report.needsDetail ?? report.needs, LABEL_MAX),
                  since: now,
                },
            "status-tool",
            budget,
            now,
          );
          if (report.nextExpected !== undefined) {
            yield* putFact(
              threadId,
              "nextExpected",
              { ...report.nextExpected, basis: "reported" },
              "status-tool",
              budget,
              now,
            );
          }
          if (report.spendCeilingUsd !== undefined) {
            yield* putCeiling(threadId, report.spendCeilingUsd, now);
          }

          let stageIgnored: ReportStatusResult["stageIgnored"] = null;
          if (report.stage !== undefined) {
            const { facts, resolution } = yield* resolveFor(threadId);
            // Dispatch's "done" is one merged part, so the chat may already tell of the next.
            if (resolution.owner === "dispatch" && resolution.stage.value?.stage !== "done") {
              stageIgnored = "dispatch-owns-stage";
            } else {
              const proposed: StageValue = {
                stage: report.stage,
                step: report.step ?? null,
                stageSource: "status-tool",
              };
              const verdict = acceptStage(proposed, withLive(resolution.evidence, live));
              if (verdict.accepted) {
                yield* putFact(threadId, "stage.status-tool", proposed, "status-tool", budget, now);
                yield* clearClaimBy(threadId, facts, "status-tool", now);
              } else {
                stageIgnored = verdict.reason;
                yield* putFact(
                  threadId,
                  "stageClaim",
                  claimFor(verdict.reason, "status-tool", now),
                  "status-tool",
                  null,
                  now,
                );
              }
            }
          }
          yield* syncThreadSegment(threadId);
          yield* emit({
            kind: "status-reported",
            threadId,
            needs: report.needs,
            ...(report.needs === "nothing" ? {} : { detail: report.needsDetail ?? report.update }),
          });
          yield* emit({ kind: "record-changed", threadId });
          return { stageIgnored };
        }),
      );
    }),
    setStage: Effect.fn("CoordinatorRegistry.setStage")(function* (threadId, input) {
      const live = yield* liveChecksPassing(threadId, input.stage);
      return yield* writeLock.withPermit(
        Effect.gen(function* () {
          const now = yield* nowIso;
          const { facts, resolution } = yield* resolveFor(threadId);
          if (resolution.owner === "dispatch" || resolution.owner === "status-tool") {
            return yield* new CoordinatorError({
              reason: "stage_owned_by_source",
              detail: `the ${resolution.owner} stage is fresh`,
            });
          }
          const proposed: StageValue = {
            stage: input.stage,
            step: input.step ?? null,
            stageSource: "coordinator",
          };
          const verdict = acceptStage(proposed, withLive(resolution.evidence, live));
          if (!verdict.accepted) {
            yield* putFact(
              threadId,
              "stageClaim",
              claimFor(verdict.reason, "coordinator", now),
              "coordinator",
              null,
              now,
            );
            yield* emit({ kind: "record-changed", threadId });
            return { stage: resolution.stage, claimRecorded: verdict.reason };
          }
          yield* putFact(threadId, "stage.coordinator", proposed, "coordinator", null, now);
          yield* clearClaimBy(threadId, facts, "coordinator", now);
          const after = yield* syncThreadSegment(threadId);
          yield* emit({ kind: "record-changed", threadId });
          return { stage: after.stage, claimRecorded: null };
        }),
      );
    }),
    endNeed: Effect.fn("CoordinatorRegistry.endNeed")(function* (threadId, answered) {
      yield* writeLock.withPermit(
        Effect.gen(function* () {
          const facts = yield* factsOf(threadId);
          const status = decodeFact("status", facts.get("status"));
          if (status?.value == null || status.value.needs === "nothing") return;
          if (!answered(Date.parse(status.observedAt))) return;
          const { observedAt, budgetSeconds, source, value } = status;
          yield* putFact(
            threadId,
            "status",
            { ...value, needs: "nothing" },
            source,
            budgetSeconds,
            observedAt,
          );
          if (decodeFact("waitingOn", facts.get("waitingOn"))?.value?.kind === "coordinator") {
            yield* putFact(threadId, "waitingOn", null, source, budgetSeconds, observedAt);
          }
          yield* emit({ kind: "record-changed", threadId });
        }),
      );
    }),
    setHold: Effect.fn("CoordinatorRegistry.setHold")(function* (threadId, hold) {
      yield* writeLock.withPermit(
        Effect.gen(function* () {
          const now = yield* nowIso;
          const facts = yield* factsOf(threadId);
          const previous = decodeFact("hold", facts.get("hold"))?.value ?? null;
          yield* putFact(threadId, "hold", hold, hold?.setBy ?? "person", null, now);
          if (hold === null && previous !== null) yield* emit({ kind: "hold-ended", threadId });
          yield* emit({ kind: "record-changed", threadId });
        }),
      );
    }),
    estimate: Effect.fn("CoordinatorRegistry.estimate")(function* (threadId, input) {
      const now = yield* nowIso;
      const nextExpected: Fact<NextExpectedEvent> = {
        value: {
          label: truncate(input.label, LABEL_MAX),
          dueAt: input.dueAt,
          basis: "coordinator",
        },
        source: "coordinator",
        observedAt: now,
        budgetSeconds: null,
      };
      yield* putFact(threadId, "nextExpected", nextExpected.value, "coordinator", null, now);
      yield* emit({ kind: "record-changed", threadId });
      return { nextExpected };
    }),
    overseenThreadIds: onChiefId.pipe(
      Effect.map((hidden) =>
        Array.from(links.keys()).filter((id) => id !== hidden && activeLink(id) !== undefined),
      ),
      Effect.orElseSucceed(() => []),
    ),
    overseenReason: Effect.fn("CoordinatorRegistry.overseenReason")((threadId) =>
      Effect.gen(function* () {
        if (threadId === (yield* chiefId) && (yield* chiefOn(threadId))) return null;
        return activeLink(threadId)?.reason ?? null;
      }).pipe(Effect.orElseSucceed(() => null)),
    ),
    chatOwnership: Effect.fn("CoordinatorRegistry.chatOwnership")(
      function* (threadId) {
        const nobody = { overseenByThreadId: null, followedByThreadId: null, followedFrom: null };
        if (threadId === coordinatorThreadId) return nobody;
        if (threadId === (yield* chiefId) && (yield* chiefOn(threadId))) return nobody;
        const link = activeLink(threadId);
        if (link === undefined)
          return { ...nobody, followedFrom: yield* followedElsewhere(threadId) };
        return {
          overseenByThreadId: runsFollowedChat(link, isPersonsChat(threadId))
            ? coordinatorThreadId
            : null,
          followedByThreadId: coordinatorThreadId,
          followedFrom: null,
        };
      },
      Effect.orElseSucceed(() => ({
        overseenByThreadId: null,
        followedByThreadId: null,
        followedFrom: null,
      })),
    ),
    remoteFollowedThreadIds: activeRemoteRecords.pipe(
      Effect.map((rows) => rows.map((row) => ThreadId.make(row.id))),
      Effect.orElseSucceed(() => []),
    ),
    runsChat: Effect.fn("CoordinatorRegistry.runsChat")((threadId) =>
      Effect.sync(() => {
        const link = activeLink(threadId);
        return link !== undefined && runsFollowedChat(link, isPersonsChat(threadId));
      }),
    ),
    keepsForPerson,
    markPersonChat: Effect.fn("CoordinatorRegistry.markPersonChat")(function* (threadId) {
      if (markedChats.has(threadId)) return;
      const now = yield* nowIso;
      yield* store
        .putRecord({
          kind: "person-chat",
          id: threadId,
          threadId,
          status: "active",
          createdAt: now,
          updatedAt: now,
          body: {},
        })
        .pipe(Effect.mapError(storeFailed));
      markedChats.add(threadId);
      yield* emit({ kind: "record-changed", threadId });
    }, writeLock.withPermit),
    hygieneFor: Effect.fn("CoordinatorRegistry.hygieneFor")(function* (threadId) {
      if (activeLink(threadId) === undefined) return null;
      const facts = yield* factsOf(threadId);
      const hold = decodeFact("hold", facts.get("hold"))?.value ?? null;
      return {
        hold,
        keepsAwake: hold !== null && hold.setBy !== "person" && (yield* keepsForPerson(threadId)),
      };
    }),
    changes: Stream.fromPubSub(changes),
    sourceHealth: Ref.get(health),
  });
});

export const layer = Layer.effect(CoordinatorRegistry, make);
