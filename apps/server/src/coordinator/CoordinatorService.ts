import {
  CommandId,
  MessageId,
  type IsoDateTime,
  ThreadId,
  type EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  type CoordinatorCreateInput,
  type CoordinatorUpdateInput,
  type CoordinatorDirectoryResult,
  type CoordinatorProfile,
  type CoordinatorSession,
  type BoardRow,
  type BoardSegment,
  type CallDecision,
  type CallDraft,
  type CallStatus,
  type CoordinatorCall,
  type CoordinatorCallId,
  type CoordinatorSnapshot,
  type CoordinatorSpend,
  type CoordinatorThreadRecord,
  type DelegateRegistration,
  type Fact,
  type FrictionFlag,
  type GrantEntry,
  type GrantEntryId,
  type HostView,
  type ModelMix,
  type OverseenLink,
  type OverseenReason,
  type ReportStatusParameters,
  type ReportStatusResult,
  type RoutingTarget,
  type RuleEffect,
  type RuleId,
  type SetHoldParameters,
  type SourceHealth,
  type StandingOrder,
  type StandingOrderId,
  type StandingOrderResult,
  type TurnContext,
  type WakeDigest,
  type WatchId,
  type CoordinatorWatch,
  type Creation,
  type CoordinatorStage,
  StageValue,
  type RemoteThread,
  type RemoteOversight,
  type PeerReportResult,
  REMOTE_THREAD_PULL_REQUESTS_MAX,
} from "@t3tools/contracts/coordinator";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_RUNTIME_MODE } from "@t3tools/contracts/providerPolicy";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import {
  COORDINATOR_ROLE_INSTRUCTIONS,
  coordinatorContextText,
} from "@t3tools/provider-core/server/runtimeInstructions";
import {
  isRemoteReportStale,
  holdsStage,
  isRunFinished,
  readFact,
  threadGroup,
} from "@t3tools/shared/coordinator";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  backgroundWorkHoldsCompletion,
  pullRequestWatchTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";

import { questionKeyOfRequest } from "../orchestration-v2/needsYouQuestions.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { UsageService } from "../usage/UsageService.ts";
import type { Answered } from "./answeredQuestions.ts";
import { CoordinatorCalls, superseded } from "./CoordinatorCalls.ts";
import { renderLog, UNREADABLE_LOG } from "./coordinatorLog.ts";
import * as CoordinatorRecords from "./coordinatorRecords.ts";
import * as mergePaper from "./mergePaper.ts";
import { CoordinatorGrant, nowIso, storeFailed } from "./CoordinatorGrant.ts";
import { StopSwitch } from "../chief/services.ts";
import { StopControl } from "./StopSwitch.ts";
import { RUN_BY_COORDINATOR } from "./CoordinatorRunThreads.ts";
import { CoordinatorDirectory } from "./CoordinatorDirectory.ts";
import { CoordinatorRegistry, readRotation } from "./CoordinatorRegistry.ts";
import { DispatchFeedIngest } from "./DispatchFeedIngest.ts";
import { ownQuestions, withWholeText } from "./DomainEventIngest.ts";
import { EvidenceHelper } from "./EvidenceHelper.ts";
import { dayTime, writtenForm } from "./questionBlock.ts";
import { readDelegateRegistration } from "./readers/DelegateRegistration.ts";
import { UsageLedgerStore } from "../usage/ledger/UsageLedgerStore.ts";
import { turnPricingInput } from "./readers/SpendMeter.ts";
import { dispatchSpend } from "./usualCost.ts";
import {
  findFlagsFile,
  flagOverlayKey,
  readFlags,
  type FlagOverlay,
} from "./readers/FlagsReader.ts";
import { sampleAccountUsage, withSampledAccounts } from "./readers/AccountGroups.ts";
import { sampleMachine, type Measured } from "./readers/MachineView.ts";
import {
  StandingOrders,
  coordinatorMandate,
  coordinatorTurnContext,
  standingOrdersFit,
} from "./StandingOrders.ts";
import { makeInitiativeParts } from "./unstartedParts.ts";
import { WakeInputs, WakeRules } from "./WakeRules.ts";
import { PeerStatusForward } from "./PeerStatusForward.ts";
import { renderWaiting } from "./wakeDigest.ts";
import { WakeScheduler } from "./WakeScheduler.ts";

export type CoordinatorCaller =
  | { readonly kind: "person" }
  | { readonly kind: "thread"; readonly threadId: ThreadId };

type GrantApi = CoordinatorGrant["Service"];
type OrdersApi = StandingOrders["Service"];
type EvidenceApi = EvidenceHelper["Service"];

type CompleteCallInput = Parameters<CoordinatorCalls["Service"]["complete"]>[1];
type GrantEntryInput = Parameters<GrantApi["upsert"]>[1];
type GrantCheckInput = {
  readonly request: Parameters<GrantApi["check"]>[1];
  readonly record: boolean;
};
type CreationInput = Parameters<GrantApi["recordCreation"]>[1];
type DeletionTarget = Parameters<GrantApi["completeDeletion"]>[1];
type StandingOrderInput = Parameters<OrdersApi["upsert"]>[1];
type WatchInput = Parameters<OrdersApi["watch"]>[0];
type GatherInput = Parameters<EvidenceApi["gather"]>[1];
type AttachInput = Parameters<EvidenceApi["attach"]>[1];

interface CoordinatorSettingsInput {
  readonly dailyBudgetUsd?: number;
  readonly routingTarget?: RoutingTarget;
  readonly flagsFilePath?: string | null;
}

interface CoordinatorThreadInfo {
  readonly title: string;
  readonly parentThreadId: ThreadId | null;
  readonly worktreePath: string | null;
}

/** The raw readings of the outside world; the service caches them and applies every freshness budget. */
export class CoordinatorInputs extends Context.Service<
  CoordinatorInputs,
  {
    readonly thread: (threadId: ThreadId) => Effect.Effect<CoordinatorThreadInfo | null>;
    readonly openQuestions: WakeInputs["Service"]["openQuestions"];
    readonly pendingInputRequest: WakeInputs["Service"]["pendingInputRequest"];
    readonly threadState: WakeInputs["Service"]["threadState"];
    readonly stopFacts: WakeInputs["Service"]["stopFacts"];
    readonly machine: Effect.Effect<Measured<HostView>>;
    /** `path` is the file tried, null when none was found; `flags` is null when it is unreadable. */
    readonly flags: (input: {
      readonly explicitPath: string | null;
      readonly roots: ReadonlyArray<string>;
      readonly overlay: FlagOverlay;
    }) => Effect.Effect<{
      readonly path: string | null;
      readonly flags: ReadonlyArray<FrictionFlag> | null;
    }>;
    readonly modelMix: (target: RoutingTarget | null) => Effect.Effect<Fact<ModelMix>>;
    readonly spend: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly dailyBudgetUsd: number;
    }) => Effect.Effect<Fact<CoordinatorSpend>>;
    readonly delegate: (threadId: ThreadId | null) => Effect.Effect<Measured<DelegateRegistration>>;
    readonly records: CoordinatorRecords.CoordinatorRecords;
  }
>()("t3/coordinator/CoordinatorService/CoordinatorInputs") {}

class CoordinatorReads extends Context.Service<
  CoordinatorReads,
  {
    /** Starts the sampling loops under the caller's scope. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Open snapshot streams; the machine is sampled only while this is above zero or a run is open. */
    readonly subscribers: Ref.Ref<number>;
    readonly machine: Effect.Effect<Fact<HostView>>;
    readonly sampleMachineNow: Effect.Effect<Fact<HostView>>;
    readonly modelMix: Effect.Effect<Fact<ModelMix>>;
    readonly spend: Effect.Effect<Fact<CoordinatorSpend>>;
    readonly flags: Effect.Effect<ReadonlyArray<FrictionFlag> | null>;
    /** The path the last flags read tried, or why there was none. */
    readonly flagsTried: Effect.Effect<string>;
    readonly delegate: Effect.Effect<Fact<DelegateRegistration>>;
    readonly refreshDelegate: Effect.Effect<void>;
    readonly refreshSlow: Effect.Effect<void>;
    /** Health of the sources the cached readings came from. */
    readonly sources: Effect.Effect<ReadonlyArray<SourceHealth>>;
    readonly thread: (threadId: ThreadId) => Effect.Effect<CoordinatorThreadInfo | null>;
    readonly openQuestions: WakeInputs["Service"]["openQuestions"];
    readonly pendingInputRequest: WakeInputs["Service"]["pendingInputRequest"];
    readonly threadState: WakeInputs["Service"]["threadState"];
    readonly stopFacts: WakeInputs["Service"]["stopFacts"];
    readonly records: CoordinatorRecords.CoordinatorRecords;
  }
>()("t3/coordinator/CoordinatorService/CoordinatorReads") {}

export class CoordinatorService extends Context.Service<
  CoordinatorService,
  {
    readonly snapshot: (
      caller: CoordinatorCaller,
    ) => Effect.Effect<CoordinatorSnapshot, CoordinatorError>;
    readonly subscribe: (
      caller: CoordinatorCaller,
    ) => Stream.Stream<CoordinatorSnapshot, CoordinatorError>;
    /** Follows the cached snapshots without activating host sampling. */
    readonly snapshotChanges: Stream.Stream<CoordinatorSnapshot>;
    readonly board: (
      caller: CoordinatorCaller,
      input: { readonly since: IsoDateTime },
    ) => Effect.Effect<
      { readonly rows: ReadonlyArray<BoardRow>; readonly now: IsoDateTime },
      CoordinatorError
    >;
    readonly listCalls: (
      caller: CoordinatorCaller,
      input: {
        readonly status?: CallStatus;
        readonly before?: IsoDateTime;
        readonly limit?: number;
      },
    ) => Effect.Effect<ReadonlyArray<CoordinatorCall>, CoordinatorError>;
    readonly listWakes: (
      caller: CoordinatorCaller,
      input: { readonly limit?: number },
    ) => Effect.Effect<ReadonlyArray<WakeDigest>, CoordinatorError>;
    readonly directory: (options?: {
      readonly includeSnapshot: boolean;
    }) => Effect.Effect<CoordinatorDirectoryResult, CoordinatorError>;
    readonly profile: Effect.Effect<CoordinatorProfile | null, CoordinatorError>;
    readonly create: (
      caller: CoordinatorCaller,
      input: CoordinatorCreateInput,
    ) => Effect.Effect<
      { readonly profile: CoordinatorProfile; readonly threadId: ThreadId },
      CoordinatorError
    >;
    readonly update: (
      caller: CoordinatorCaller,
      input: CoordinatorUpdateInput,
    ) => Effect.Effect<CoordinatorProfile, CoordinatorError>;
    readonly startFresh: (
      caller: CoordinatorCaller,
    ) => Effect.Effect<{ readonly threadId: ThreadId }, CoordinatorError>;
    readonly remove: (
      caller: CoordinatorCaller,
    ) => Effect.Effect<
      { readonly released: number; readonly supersededCalls: number },
      CoordinatorError
    >;
    readonly setCoordinatorThread: (
      caller: CoordinatorCaller,
      threadId: ThreadId | null,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly oversee: (
      caller: CoordinatorCaller,
      input: { readonly threadId: ThreadId; readonly reason?: OverseenReason },
    ) => Effect.Effect<OverseenLink, CoordinatorError>;
    readonly remoteOversightOf: (
      threadId: ThreadId,
    ) => Effect.Effect<RemoteOversight | null, CoordinatorError>;
    readonly peerReport: (
      report: RemoteThread,
    ) => Effect.Effect<PeerReportResult, CoordinatorError>;
    readonly release: (
      caller: CoordinatorCaller,
      threadId: ThreadId,
      environmentId?: EnvironmentId,
    ) => Effect.Effect<void, CoordinatorError>;
    /** Records that the person talks in this thread, so no coordinator link takes it from them. */
    readonly markPersonChat: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
    readonly endWatchForChief: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
    readonly syncChiefWatch: Effect.Effect<void, CoordinatorError>;
    readonly reportStatus: (
      caller: CoordinatorCaller,
      threadId: ThreadId,
      report: ReportStatusParameters,
    ) => Effect.Effect<ReportStatusResult, CoordinatorError>;
    readonly setStage: (
      caller: CoordinatorCaller,
      threadId: ThreadId,
      input: { readonly stage: CoordinatorStage; readonly step?: string },
    ) => Effect.Effect<
      {
        readonly stage: Fact<StageValue>;
        readonly claimRecorded: "done-needs-evidence" | "passed-needs-evidence" | null;
      },
      CoordinatorError
    >;
    readonly setHold: (
      caller: CoordinatorCaller,
      input: SetHoldParameters,
    ) => Effect.Effect<void, CoordinatorError>;
    /** Stops an answered question from waking the coordinator again, and ends the need it reported. */
    readonly closeQuestions: (
      caller: CoordinatorCaller,
      answered: Answered,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly estimate: (
      caller: CoordinatorCaller,
      threadId: ThreadId,
      input: { readonly label: string; readonly dueAt: IsoDateTime },
    ) => ReturnType<CoordinatorRegistry["Service"]["estimate"]>;
    readonly raiseCall: (
      caller: CoordinatorCaller,
      draft: CallDraft,
    ) => ReturnType<CoordinatorCalls["Service"]["raise"]>;
    readonly decideCall: (
      caller: CoordinatorCaller,
      callId: CoordinatorCallId,
      decision: CallDecision,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>;
    readonly askWhy: (
      caller: CoordinatorCaller,
      callId: CoordinatorCallId,
      question: string,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>;
    readonly completeCall: (
      caller: CoordinatorCaller,
      callId: CoordinatorCallId,
      input: CompleteCallInput,
    ) => Effect.Effect<CoordinatorCall, CoordinatorError>;
    readonly checkGrant: (
      caller: CoordinatorCaller,
      input: GrantCheckInput,
    ) => ReturnType<GrantApi["check"]>;
    readonly upsertGrantEntry: (
      caller: CoordinatorCaller,
      input: GrantEntryInput,
    ) => Effect.Effect<GrantEntry, CoordinatorError>;
    readonly retireGrantEntry: (
      caller: CoordinatorCaller,
      id: GrantEntryId,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly upsertStandingOrder: (
      caller: CoordinatorCaller,
      input: StandingOrderInput,
    ) => Effect.Effect<StandingOrder, CoordinatorError>;
    /** Adds an order, with a warning naming any order it leaves out of some thread's turn context. */
    readonly addStandingOrder: (
      caller: CoordinatorCaller,
      input: StandingOrderInput,
    ) => Effect.Effect<typeof StandingOrderResult.Type, CoordinatorError>;
    /** Looks past the snapshot's listing limit. Null when no active order has the id. */
    readonly activeStandingOrder: (
      id: StandingOrderId,
    ) => Effect.Effect<StandingOrder | null, CoordinatorError>;
    readonly retireStandingOrder: (
      caller: CoordinatorCaller,
      id: StandingOrderId,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly recordCreation: (
      caller: CoordinatorCaller,
      input: CreationInput,
    ) => Effect.Effect<Creation, CoordinatorError>;
    readonly completeDeletion: (
      caller: CoordinatorCaller,
      target: DeletionTarget,
    ) => Effect.Effect<void, CoordinatorError>;
    /** Any chat, because reviewers are helpers and not the coordinator. */
    readonly markReviewed: (
      caller: CoordinatorCaller,
      input: {
        /** `host/owner/name`. */
        readonly repository: string;
        readonly number: number;
        readonly commit: string;
        readonly reviewedBy: string;
      },
    ) => Effect.Effect<void, CoordinatorError>;
    readonly withdrawMark: (
      caller: CoordinatorCaller,
      input: { readonly repository: string; readonly number: number },
    ) => Effect.Effect<void, CoordinatorError>;
    /** Person only. Clears the failed `dead-letters` source entry once no unread letter is left. */
    readonly markDeadLetterRead: (
      caller: CoordinatorCaller,
      id: string,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly watch: (
      caller: CoordinatorCaller,
      input: WatchInput,
    ) => Effect.Effect<CoordinatorWatch, CoordinatorError>;
    readonly removeWatch: (
      caller: CoordinatorCaller,
      id: WatchId,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly setRuleEffect: (
      caller: CoordinatorCaller,
      ruleId: RuleId,
      effect: RuleEffect,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly snoozeRule: (
      caller: CoordinatorCaller,
      ruleId: RuleId,
      until: IsoDateTime | null,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly setSettings: (
      caller: CoordinatorCaller,
      input: CoordinatorSettingsInput,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly setFlagStatus: (
      caller: CoordinatorCaller,
      input: {
        readonly at: string;
        readonly summary: string;
        readonly status: FrictionFlag["status"];
      },
    ) => Effect.Effect<void, CoordinatorError>;
    readonly flags: (
      caller: CoordinatorCaller,
      input: { readonly status?: FrictionFlag["status"] },
    ) => Effect.Effect<ReadonlyArray<FrictionFlag>, CoordinatorError>;
    readonly machine: (
      caller: CoordinatorCaller,
    ) => Effect.Effect<{ readonly host: Fact<HostView> }, CoordinatorError>;
    readonly gatherEvidence: (
      caller: CoordinatorCaller,
      input: GatherInput,
    ) => Effect.Effect<{ readonly helperThreadId: ThreadId }, CoordinatorError>;
    readonly attachEvidence: (
      caller: CoordinatorCaller,
      input: AttachInput,
    ) => Effect.Effect<{ readonly attached: number }, CoordinatorError>;
    readonly handoverContext: (
      caller: CoordinatorCaller,
    ) => Effect.Effect<{ readonly text: string }, CoordinatorError>;
    /** RuCode's record for a coordinator that has lost its context. Readable at any time. */
    readonly coordinatorLog: (
      caller: CoordinatorCaller,
    ) => Effect.Effect<{ readonly text: string }, CoordinatorError>;
    readonly turnContextFor: (
      threadId: ThreadId,
      options?: { readonly hasChief: boolean },
    ) => Effect.Effect<TurnContext | null, CoordinatorError>;
    readonly isCoordinatorThread: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly overseerOf: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly threadId: ThreadId; readonly title: string } | null>;
    /** The local link alone; `overseerOf` builds the thread's whole record. */
    readonly isOverseen: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("t3/coordinator/CoordinatorService") {}

const notConfigured = () =>
  new CoordinatorError({
    reason: "not_configured",
    detail: "The coordinator is not running here.",
  });

const refuseUnconfigured = () => Effect.fail(notConfigured());

export const unavailable: CoordinatorService["Service"] = {
  snapshot: refuseUnconfigured,
  subscribe: () => Stream.fail(notConfigured()),
  snapshotChanges: Stream.empty,
  board: refuseUnconfigured,
  listCalls: refuseUnconfigured,
  listWakes: refuseUnconfigured,
  directory: refuseUnconfigured,
  profile: Effect.succeed(null),
  create: refuseUnconfigured,
  update: refuseUnconfigured,
  startFresh: refuseUnconfigured,
  remove: refuseUnconfigured,
  setCoordinatorThread: refuseUnconfigured,
  oversee: refuseUnconfigured,
  release: refuseUnconfigured,
  // Without a coordinator nothing takes a chat, so a launch for the person must not fail.
  markPersonChat: () => Effect.void,
  // Without a coordinator nothing is watched, so choosing Chief must not fail.
  endWatchForChief: () => Effect.void,
  syncChiefWatch: Effect.void,
  peerReport: refuseUnconfigured,
  remoteOversightOf: () => Effect.succeed(null),
  reportStatus: refuseUnconfigured,
  setStage: refuseUnconfigured,
  setHold: refuseUnconfigured,
  closeQuestions: refuseUnconfigured,
  estimate: refuseUnconfigured,
  raiseCall: refuseUnconfigured,
  decideCall: refuseUnconfigured,
  askWhy: refuseUnconfigured,
  completeCall: refuseUnconfigured,
  checkGrant: refuseUnconfigured,
  upsertGrantEntry: refuseUnconfigured,
  retireGrantEntry: refuseUnconfigured,
  upsertStandingOrder: refuseUnconfigured,
  addStandingOrder: refuseUnconfigured,
  activeStandingOrder: refuseUnconfigured,
  retireStandingOrder: refuseUnconfigured,
  recordCreation: refuseUnconfigured,
  completeDeletion: refuseUnconfigured,
  markReviewed: refuseUnconfigured,
  withdrawMark: refuseUnconfigured,
  markDeadLetterRead: refuseUnconfigured,
  watch: refuseUnconfigured,
  removeWatch: refuseUnconfigured,
  setRuleEffect: refuseUnconfigured,
  snoozeRule: refuseUnconfigured,
  setSettings: refuseUnconfigured,
  setFlagStatus: refuseUnconfigured,
  flags: refuseUnconfigured,
  machine: refuseUnconfigured,
  gatherEvidence: refuseUnconfigured,
  attachEvidence: refuseUnconfigured,
  handoverContext: refuseUnconfigured,
  coordinatorLog: refuseUnconfigured,
  turnContextFor: refuseUnconfigured,
  isCoordinatorThread: () => Effect.succeed(false),
  overseerOf: () => Effect.succeed(null),
  isOverseen: () => Effect.succeed(false),
};

/** False and null when the service is not provided, so turn-start code needs no guard of its own. */
export const isCoordinatorThread = (threadId: ThreadId) =>
  Effect.serviceOption(CoordinatorService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (service) => service.isCoordinatorThread(threadId),
      }),
    ),
  );

export const markPersonChat = (threadId: ThreadId) =>
  Effect.serviceOption(CoordinatorService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (service) => service.markPersonChat(threadId),
      }),
    ),
  );

export const overseerOf = (threadId: ThreadId) =>
  Effect.serviceOption(CoordinatorService).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(null),
        onSome: (service) => service.overseerOf(threadId),
      }),
    ),
  );

/** A browser gets at most one snapshot a second; changes inside the window share one. */
const EMIT_WINDOW = "1 second";
const SWEEP_EVERY = "15 seconds";
const MACHINE_EVERY = "15 seconds";
const SLOW_READS_EVERY = "60 seconds";
/** One large Claude run can move a day's share by several points without the routing being wrong. */
const ORDER_CODEX_TOLERANCE = 0.1;
const DELEGATE_EVERY = "10 minutes";
const THREAD_CAP = 100;
/**
 * A linked server reports each delegated helper as its own thread, so fold a calm one into the
 * reported thread above it, with its pull requests and spend. One needing attention keeps its row.
 */
const foldRemoteHelpers = (threads: ReadonlyArray<RemoteThread>): ReadonlyArray<RemoteThread> => {
  const keyOf = (environmentId: string, threadId: string) => `${environmentId}:${threadId}`;
  const reported = new Map(
    threads.map((thread) => [keyOf(thread.environmentId, thread.threadId), thread]),
  );
  const kept = new Map(reported);
  for (const helper of threads) {
    const needsAttention =
      helper.waitingOn !== null ||
      helper.question !== null ||
      helper.stage === "blocked" ||
      helper.stage === "paused";
    if (needsAttention) continue;
    const seen = new Set([helper.threadId]);
    let target: string | null = null;
    let parentId = helper.parentThreadId;
    while (parentId !== undefined && !seen.has(parentId)) {
      seen.add(parentId);
      const parentKey = keyOf(helper.environmentId, parentId);
      const parent = reported.get(parentKey);
      if (parent === undefined) break;
      // A finished thread takes no live helper, as with local runs.
      if (parent.stage !== "done" || helper.stage === "done") target = parentKey;
      parentId = parent.parentThreadId;
    }
    // A cycle leaves no thread above it, so each keeps its own row.
    const into = parentId === helper.threadId || target === null ? undefined : kept.get(target);
    if (target === null || into === undefined) continue;
    kept.delete(keyOf(helper.environmentId, helper.threadId));
    kept.set(target, {
      ...into,
      spendUsd:
        into.spendUsd === null && helper.spendUsd === null
          ? null
          : (into.spendUsd ?? 0) + (helper.spendUsd ?? 0),
      pullRequests: [
        ...into.pullRequests,
        ...helper.pullRequests.filter(
          (added) => !into.pullRequests.some((held) => held.url === added.url),
        ),
      ].slice(0, REMOTE_THREAD_PULL_REQUESTS_MAX),
    });
  }
  return [...kept.values()];
};
/** Lowest first, so a cut takes finished threads before open ones. */
const remoteRank = ({ stage, waitingOn, question }: RemoteThread) =>
  waitingOn !== null || question !== null ? 0 : stage !== "done" ? 1 : 2;
const closedAtMs = (record: CoordinatorThreadRecord) =>
  Date.parse(record.settledAt ?? record.stage.observedAt);

/** Enough of a chat's last message to show a question it only asked in text. */
const LAST_WORDS_MAX = 400;
const DEAD_LETTER_COUNT_LIMIT = 100;
/** SourceHealth.detail is at most 200 characters. */
const DETAIL_MAX = 200;
const fitDetail = (text: string) =>
  text.length <= DETAIL_MAX ? text : `${text.slice(0, DETAIL_MAX - 1)}…`;
const OPEN_CALL_CAP = 50;
const LATEST_FLAGS = 5;
const DEFAULT_DAILY_BUDGET_USD = 50;
const STOP_TIMEOUT_MS = 30_000;
const FLAGS_BUDGET_SECONDS = 600;
const SPEND_BUDGET_SECONDS = 600;
const MIX_BUDGET_SECONDS = 600;
const DEFAULT_CALL_LIMIT = 50;
const DEFAULT_WAKE_LIMIT = 20;
const HANDOVER_MAX_BYTES = 8000;
const GROUP_ORDER = ["needs-you", "watching", "on-track", "paused", "done"] as const;

const person: CoordinatorCaller = { kind: "person" };

const refuse = (detail: string) =>
  Effect.fail(new CoordinatorError({ reason: "grant_refused", detail }));

const sourceFailure =
  (detail: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.tapError((error) => Effect.logWarning(detail, { error })),
      Effect.mapError(() => new CoordinatorError({ reason: "source_unreadable", detail })),
    );

const personOnly = (caller: CoordinatorCaller, what: string) =>
  caller.kind === "person" ? Effect.void : refuse(`${what} is the person's to change.`);

const asGrantCaller = (caller: CoordinatorCaller) =>
  caller.kind === "person" ? person : ({ kind: "thread", threadId: caller.threadId } as const);

const nullFact = <A>(source: Fact<A>["source"], observedAt: string): Fact<A> => ({
  value: null,
  source,
  observedAt: observedAt as Fact<A>["observedAt"],
  budgetSeconds: null,
});

/** The value only while its own budget and its source's health both hold. */
const fresh = <A>(fact: Fact<A>, sources: ReadonlyArray<SourceHealth>, now: Date): Fact<A> =>
  readFact(fact, sources, now).kind === "known" ? fact : { ...fact, value: null };

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis)) as IsoDateTime;

const comparable = (snapshot: CoordinatorSnapshot) =>
  JSON.stringify({
    ...snapshot,
    generatedAt: null,
    peers: snapshot.peers?.map((peer) => ({ ...peer, observedAt: null })),
  });
const sameSnapshot = (left: CoordinatorSnapshot, right: CoordinatorSnapshot) =>
  comparable(left) === comparable(right);

/** The desk shows only that a wake happened; the full digest and its messages stay server-side. */
const wakeSummary = (wake: WakeDigest | null): WakeDigest | null =>
  wake === null
    ? null
    : {
        ...wake,
        text: wake.text.split("\n", 1)[0] ?? "",
        items: wake.items.map(({ message: _message, ...item }) => item),
      };

const emptySnapshot = (observedAt: IsoDateTime): CoordinatorSnapshot => ({
  generatedAt: observedAt,
  coordinatorThreadId: null,
  profile: null,
  peers: [],
  session: null,
  sources: [],
  threads: [],
  calls: {
    open: [],
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: 0, toReview: 0 },
  },
  rules: [],
  cacheWindow: nullFact("session-file", observedAt),
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: [],
  standingOrders: [],
  host: nullFact("referee", observedAt),
  spend: nullFact("usage-pricing", observedAt),
  modelMix: nullFact("usage-pricing", observedAt),
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: nullFact("dispatch-cli", observedAt),
});

const sourceHealth = (
  source: SourceHealth["source"],
  budgetSeconds: number,
  heardAt: IsoDateTime | null,
  detail?: string,
): SourceHealth => ({
  source,
  state: heardAt === null ? "failed" : "live",
  lastHeardAt: heardAt,
  budgetSeconds,
  ...(detail === undefined ? {} : { detail }),
});

const unreadableFlagsDetail = (tried: string) => {
  const prefix = "flags file not readable: ";
  // `SourceHealth.detail` holds 200 characters; a longer path keeps its end, which names the file.
  const room = 200 - prefix.length;
  return prefix + (tried.length > room ? `…${tried.slice(1 - room)}` : tried);
};

const makeReads = Effect.gen(function* () {
  const inputs = yield* CoordinatorInputs;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const registry = yield* CoordinatorRegistry;
  const ingest = yield* DispatchFeedIngest;

  const startedAt = isoOf(yield* DateTime.nowAsDate.pipe(Effect.map((date) => date.getTime())));
  const subscribers = yield* Ref.make(0);
  const machine = yield* Ref.make<Measured<HostView>>({
    ...nullFact<HostView>("referee", startedAt),
    sources: [],
  });
  const modelMix = yield* Ref.make(nullFact<ModelMix>("usage-pricing", startedAt));
  const spend = yield* Ref.make(nullFact<CoordinatorSpend>("usage-pricing", startedAt));
  const flags = yield* Ref.make<{
    readonly flags: ReadonlyArray<FrictionFlag> | null;
    readonly health: SourceHealth;
    readonly tried: string;
  }>({
    flags: null,
    tried: "not read yet",
    health: sourceHealth("flags-file", FLAGS_BUDGET_SECONDS, null, "not read yet"),
  });
  const delegate = yield* Ref.make<Measured<DelegateRegistration>>({
    ...nullFact<DelegateRegistration>("dispatch-cli", startedAt),
    sources: [],
  });

  const setting = <Key extends "coordinatorProfile" | "routingTarget" | "flagsFilePath">(
    key: Key,
  ) =>
    store.getSetting(key).pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );

  const requestedByCoordinator = Effect.gen(function* () {
    const records = yield* registry.records;
    return new Set(
      records
        .filter(
          (record) =>
            record.link.createdBy === "coordinator" ||
            record.link.reason === "launched-by-coordinator",
        )
        .map((record) => record.threadId),
    );
  }).pipe(Effect.orElseSucceed(() => new Set<ThreadId>()));

  const sampleMachineNow = Effect.gen(function* () {
    const sample = yield* inputs.machine;
    const requested = yield* requestedByCoordinator;
    const marked: Measured<HostView> =
      sample.value === null
        ? sample
        : {
            ...sample,
            value: {
              ...sample.value,
              jobs: sample.value.jobs.map((job) => ({
                ...job,
                requestedByCoordinator: job.threadId !== null && requested.has(job.threadId),
              })),
            },
          };
    yield* Ref.set(machine, marked);
    return marked;
  });

  const anyRunOpen = ingest.runs.pipe(
    Effect.map((runs) => runs.some((run) => run.state === "open")),
    Effect.orElseSucceed(() => false),
  );

  const sampleIfWatched = Effect.gen(function* () {
    if ((yield* Ref.get(subscribers)) > 0 || (yield* anyRunOpen)) yield* sampleMachineNow;
  });

  const overlay = Effect.gen(function* () {
    const rows = yield* store.listRecords({ kind: "flag-overlay", limit: 1000 });
    return new Map(
      rows.map((row) => [flagOverlayKey(row.body.at, row.body.summary), row.body.status]),
    );
  }).pipe(Effect.orElseSucceed((): FlagOverlay => new Map()));

  const refreshFlags = Effect.gen(function* () {
    const records = yield* registry.records.pipe(Effect.orElseSucceed(() => []));
    const coordinatorId = yield* registry.coordinatorThreadId;
    const ids = coordinatorId === null ? [] : [coordinatorId];
    const roots: Array<string> = [];
    for (const id of [...ids, ...records.map((record) => record.threadId)]) {
      const info = yield* inputs.thread(id);
      if (info?.worktreePath) roots.push(info.worktreePath);
    }
    const { path: flagsPath, flags: read } = yield* inputs.flags({
      explicitPath: yield* setting("flagsFilePath"),
      roots,
      overlay: yield* overlay,
    });
    const now = isoOf(yield* DateTime.nowAsDate.pipe(Effect.map((date) => date.getTime())));
    const tried = flagsPath ?? "no flags file was found under the project roots";
    yield* Ref.set(flags, {
      flags: read,
      tried,
      health:
        read === null
          ? sourceHealth("flags-file", FLAGS_BUDGET_SECONDS, null, unreadableFlagsDetail(tried))
          : sourceHealth("flags-file", FLAGS_BUDGET_SECONDS, now),
    });
  });

  const routingTarget = Effect.gen(function* () {
    const chosen = yield* setting("routingTarget");
    if (chosen !== null) return chosen;
    const orders = yield* store
      .listRecords({ kind: "standing-order", status: "active", limit: 500 })
      .pipe(Effect.orElseSucceed(() => []));
    // The share set last counts: a replacement takes over an older order's date.
    const codexShare = orders
      .filter(({ body }) => body.codexShare !== undefined)
      .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]?.body.codexShare;
    return codexShare === undefined ? null : { codexShare, tolerance: ORDER_CODEX_TOLERANCE };
  });

  const control = yield* Effect.serviceOption(StopControl);
  const dailyThreads = Effect.fn("CoordinatorReads.dailyThreads")(function* (id: ThreadId | null) {
    if (id === null) return [];
    const ids = new Set([id]);
    for (const link of yield* store.listLinks()) {
      if (
        link.overseerThreadId === id &&
        link.releasedAt === null &&
        RUN_BY_COORDINATOR.has(link.reason) &&
        (yield* registry.runsChat(link.threadId))
      )
        ids.add(link.threadId);
    }
    return [...ids];
  });

  const spendLock = yield* Semaphore.make(1);
  const refreshSpend = spendLock.withPermit(
    Effect.gen(function* () {
      const id = yield* registry.coordinatorThreadId;
      const dailyBudgetUsd =
        (yield* setting("coordinatorProfile"))?.dailyBudgetUsd ?? DEFAULT_DAILY_BUDGET_USD;
      const threadIds = yield* dailyThreads(id);
      const reading = yield* inputs.spend({ threadIds, dailyBudgetUsd });
      if (id !== (yield* registry.coordinatorThreadId)) return;
      yield* Ref.set(spend, reading);
      if (Option.isSome(control)) yield* control.value.observe(id, reading.value);
    }).pipe(Effect.ignore({ log: true })),
  );

  const refreshFlagsAndMix = Effect.gen(function* () {
    yield* refreshFlags;
    yield* Ref.set(modelMix, yield* inputs.modelMix(yield* routingTarget));
  });

  const refreshSlow = Effect.andThen(refreshSpend, refreshFlagsAndMix);

  const refreshDelegate = Effect.gen(function* () {
    yield* Ref.set(delegate, yield* inputs.delegate(yield* registry.coordinatorThreadId));
  });

  const start = Effect.fn("CoordinatorReads.start")(function* () {
    yield* refreshSpend;
    yield* sampleIfWatched.pipe(
      Effect.ignoreCause({ log: true, message: "The coordinator machine sampling loop failed." }),
      Effect.repeat(Schedule.spaced(MACHINE_EVERY)),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* refreshFlagsAndMix.pipe(
      Effect.ignoreCause({ log: true, message: "The coordinator slow reads loop failed." }),
      Effect.andThen(Effect.sleep(SLOW_READS_EVERY)),
      Effect.andThen(refreshSpend),
      Effect.forever,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* refreshDelegate.pipe(
      Effect.ignoreCause({
        log: true,
        message: "The coordinator delegate registration loop failed.",
      }),
      Effect.repeat(Schedule.spaced(DELEGATE_EVERY)),
      Effect.forkScoped({ startImmediately: true }),
    );
  });

  const sources = Effect.gen(function* () {
    const measured = yield* Ref.get(machine);
    const delegated = yield* Ref.get(delegate);
    return [
      ...measured.sources,
      ...delegated.sources,
      (yield* Ref.get(flags)).health,
    ] as ReadonlyArray<SourceHealth>;
  });

  return CoordinatorReads.of({
    start,
    subscribers,
    machine: Ref.get(machine),
    sampleMachineNow,
    modelMix: Ref.get(modelMix),
    spend: Ref.get(spend),
    flags: Ref.get(flags).pipe(Effect.map((read) => read.flags)),
    flagsTried: Ref.get(flags).pipe(Effect.map((read) => read.tried)),
    delegate: Ref.get(delegate),
    refreshDelegate,
    refreshSlow,
    sources,
    thread: inputs.thread,
    openQuestions: inputs.openQuestions,
    pendingInputRequest: inputs.pendingInputRequest,
    threadState: inputs.threadState,
    stopFacts: inputs.stopFacts,
    records: inputs.records,
  });
});

export const readsLayer = Layer.effect(CoordinatorReads, makeReads);

/** The wake rules read the same cached facts the snapshot shows, so the machine is sampled once. */
export const wakeInputsLayer = Layer.effect(
  WakeInputs,
  Effect.gen(function* () {
    const reads = yield* CoordinatorReads;
    const initiativeParts = yield* makeInitiativeParts;
    const sourcesNow = reads.sources;
    const nowDate = DateTime.nowAsDate;
    const known = <A>(fact: Effect.Effect<Fact<A>>) =>
      Effect.all([fact, sourcesNow, nowDate]).pipe(
        Effect.map(([value, sources, now]) => fresh(value, sources, now)),
      );
    return WakeInputs.of({
      thread: reads.thread,
      openQuestions: reads.openQuestions,
      pendingInputRequest: reads.pendingInputRequest,
      threadState: reads.threadState,
      stopFacts: reads.stopFacts,
      machine: known(reads.machine),
      flags: reads.flags,
      modelMix: known(reads.modelMix),
      initiativeParts,
      requestQuestion: reads.records.cardQuestion,
      questionFacts: Effect.fn("CoordinatorInputs.questionFacts")(function* (
        coordinatorThreadId,
        { threadId, environmentId },
      ) {
        const now = yield* DateTime.now;
        const since = DateTime.formatIso(DateTime.subtract(now, { hours: 48 }));
        const sent = yield* reads.records.sent(coordinatorThreadId, since);
        const lastMessage = sent?.find((message) => message.threadId === threadId);
        // A linked server's chat has its commits and checks over there.
        const local = environmentId === undefined;
        const latestCommit = local ? yield* reads.records.latestCommit(threadId) : null;
        const failingCheck = local ? yield* reads.records.failingCheck(threadId) : undefined;
        return {
          ...(lastMessage === undefined
            ? {}
            : {
                lastMessage: {
                  kind: lastMessage.kind,
                  at: lastMessage.at,
                  text: lastMessage.text,
                },
              }),
          ...(latestCommit === null ? {} : { latestCommit }),
          ...(failingCheck === undefined ? {} : { failingCheck }),
        };
      }),
    });
  }),
);

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const registry = yield* CoordinatorRegistry;
  const grant = yield* CoordinatorGrant;
  const calls = yield* CoordinatorCalls;
  const orders = yield* StandingOrders;
  const rules = yield* WakeRules;
  const scheduler = yield* WakeScheduler;
  const evidence = yield* EvidenceHelper;
  const ingest = yield* DispatchFeedIngest;
  const reads = yield* CoordinatorReads;
  const stopSwitch = yield* Effect.serviceOption(StopSwitch);
  const wakeInputs = yield* Effect.serviceOption(WakeInputs);

  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const control = yield* Effect.serviceOption(StopControl);
  const lifecycle = Option.isSome(control) ? control.value.lifecycle : yield* Semaphore.make(1);
  const profile = store
    .getSetting("coordinatorProfile")
    .pipe(Effect.map(Option.getOrNull), Effect.mapError(storeFailed));

  const environment = yield* Effect.serviceOption(ServerEnvironment);
  const forwarding = yield* PeerStatusForward;
  const linked = yield* Effect.serviceOption(CoordinatorDirectory);
  const peers = Option.isSome(linked) ? linked.value.peers : Effect.succeed([]);
  // Ordinary directory reads must stay shallow because a snapshot also reads peer directories.
  const directory = Effect.fn("CoordinatorService.directory")(function* (options?: {
    readonly includeSnapshot: boolean;
  }) {
    if (Option.isNone(environment)) return yield* notConfigured();
    const { environmentId, label } = yield* environment.value.getDescriptor;
    const threadId = yield* registry.coordinatorThreadId;
    return {
      environmentId,
      environmentLabel: label,
      profile: yield* profile,
      threadId,
      ...(options?.includeSnapshot && threadId !== null ? { snapshot: yield* view() } : {}),
    };
  });

  const legacyProfile = Effect.fn("CoordinatorService.legacyProfile")(function* (
    threadId: ThreadId,
    dailyBudgetUsd = DEFAULT_DAILY_BUDGET_USD,
  ) {
    const thread = yield* threads
      .getThreadShell(threadId)
      .pipe(sourceFailure("Cannot read the coordinator thread."));
    if (thread === null) return null;
    return {
      name: "Coordinator",
      scope: { patterns: [], unmatched: true },
      providerInstanceId: thread.providerInstanceId,
      model: thread.modelSelection.model,
      dailyBudgetUsd,
      createdAt: yield* nowIso,
    } satisfies CoordinatorProfile;
  });

  yield* Effect.gen(function* () {
    const existingId = yield* registry.coordinatorThreadId;
    if (existingId === null || (yield* profile) !== null) return;
    const budget = Option.getOrNull(
      yield* store.getSetting("dailyBudgetUsd").pipe(Effect.mapError(storeFailed)),
    );
    const upgraded = yield* legacyProfile(
      existingId,
      budget !== null && budget > 0 ? budget : DEFAULT_DAILY_BUDGET_USD,
    );
    if (upgraded !== null) {
      yield* store
        .putSetting("coordinatorProfile", upgraded, upgraded.createdAt)
        .pipe(Effect.mapError(storeFailed));
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not upgrade the coordinator profile", { error }),
    ),
  );
  yield* reads.start();

  const sessionFor = Effect.fn("CoordinatorService.sessionFor")(
    function* (threadId: ThreadId) {
      const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
      const boundary = runs.reduce<(typeof runs)[number] | undefined>(
        (latest, run) =>
          run.freshContext && (latest === undefined || run.ordinal > latest.ordinal) ? run : latest,
        undefined,
      );
      const message =
        boundary === undefined
          ? undefined
          : (yield* threads.getMessagesById(threadId, [boundary.userMessageId])).get(
              boundary.userMessageId,
            );
      const rotation = yield* readRotation(threadId);
      const turn =
        rotation.usedTokens !== null || thread.activeProviderThreadId === null
          ? undefined
          : (yield* threads.getThreadRecords(threadId, ["providerTurns"], {
              providerTurnThreadIds: [thread.activeProviderThreadId],
              latestProviderTurnOnly: true,
            })).providerTurns[0];
      return {
        threadId,
        sessionStartedAt: message === undefined ? null : DateTime.formatIso(message.createdAt),
        usedTokens: rotation.usedTokens ?? turn?.tokenUsage?.usedTokens ?? null,
        rotation: rotation.rotation,
        carriedOverItems:
          message !== undefined && rotation.boundaryMessageId === boundary?.userMessageId
            ? rotation.carriedOverItems
            : null,
      } satisfies CoordinatorSession;
    },
    Effect.orElseSucceed(() => null),
  );

  const startedAt = isoOf((yield* DateTime.nowAsDate).getTime());
  const dirty = yield* Queue.sliding<void>(1);
  const touch = Queue.offer(dirty, undefined).pipe(Effect.asVoid);
  const mutating = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.tap(() => touch));

  /** The person or the coordinator thread; any other thread is refused. */
  const personOrCoordinator = (caller: CoordinatorCaller, what: string) =>
    caller.kind === "person"
      ? Effect.void
      : Effect.flatMap(isCoordinatorThread(caller.threadId), (is) =>
          is ? Effect.void : refuse(`${what} is the coordinator's to do.`),
        );

  const selfOrCoordinator = (caller: CoordinatorCaller, threadId: ThreadId, what: string) =>
    caller.kind === "thread" && caller.threadId === threadId
      ? Effect.void
      : personOrCoordinator(caller, what);

  /** No fact names this source, so a failure here reaches the panel and blinds nothing; its budget is unused. */
  const deadLetterHealth = store
    .listRecords({ kind: "dead-letter", status: "unread", limit: DEAD_LETTER_COUNT_LIMIT })
    .pipe(
      Effect.map(([letter, ...rest]): SourceHealth => {
        if (letter === undefined) {
          return { source: "dead-letters", state: "live", lastHeardAt: null, budgetSeconds: 0 };
        }
        const unread = rest.length + 1;
        const count = unread === DEAD_LETTER_COUNT_LIMIT ? `${unread}+` : `${unread}`;
        return {
          source: "dead-letters",
          state: "failed",
          lastHeardAt: letter.body.at,
          budgetSeconds: 0,
          detail: fitDetail(`${count} unread, latest ${letter.id}: ${letter.body.summary}`),
        };
      }),
      Effect.tapError((error) =>
        Effect.logWarning("coordinator dead letters unreadable", { error }),
      ),
      Effect.orElseSucceed((): SourceHealth => ({
        source: "dead-letters",
        state: "failed",
        lastHeardAt: null,
        budgetSeconds: 0,
        detail: "The dead letters cannot be read.",
      })),
    );

  const build = Effect.fn("CoordinatorService.build")(function* () {
    const now = yield* DateTime.nowAsDate;
    const generatedAt = isoOf(now.getTime());
    const [registrySource, feedSource, readSources, deadLetterSource] = yield* Effect.all([
      registry.sourceHealth,
      ingest.health,
      reads.sources,
      deadLetterHealth,
    ]);
    const sources = [registrySource, feedSource, ...readSources, deadLetterSource];

    const open = yield* calls.open;
    const waitingByThread = new Map<ThreadId, number>();
    for (const call of open) {
      if (call.status === "waits-for-you" && call.threadId !== null) {
        waitingByThread.set(call.threadId, (waitingByThread.get(call.threadId) ?? 0) + 1);
      }
    }

    const remote = yield* store
      .listRecords({ kind: "remote-thread", status: "active", limit: -1 })
      .pipe(Effect.mapError(storeFailed));
    const remoteThreads = foldRemoteHelpers(
      remote.map(({ body }) =>
        isRemoteReportStale(body.reportedAt, now)
          ? {
              ...body,
              stage: holdsStage(body.stage) ? body.stage : null,
              waitingOn: null,
              question: null,
              pullRequests: body.pullRequests.filter((pr) => pr.state === "merged"),
              spendUsd: null,
            }
          : body,
      ),
    ).toSorted((a, b) => remoteRank(a) - remoteRank(b));
    const records = yield* registry.budgetRecords && Option.isSome(wakeInputs)
      ? registry
          .budgetRecords(wakeInputs.value.initiativeParts)
          .pipe(Effect.map((rows) => rows.map(({ partsKnown: _, ...row }) => row)))
      : registry.records;
    const idle = yield* rules.idleSince;
    const threads = records
      .map((record): CoordinatorThreadRecord => {
        const idleSince = idle.get(record.threadId);
        const stage = fresh(record.stage, sources, now);
        const run = fresh(record.run, sources, now);
        const lostFact =
          (record.stage.value !== null && stage.value === null) ||
          (record.run.value !== null && run.value === null);
        const next: CoordinatorThreadRecord = {
          ...record,
          ...(idleSince === undefined ? {} : { idleSince }),
          provider: fresh(record.provider, sources, now),
          helpers: fresh(record.helpers, sources, now),
          status: fresh(record.status, sources, now),
          stage,
          waitingOn: fresh(record.waitingOn, sources, now),
          nextExpected: fresh(record.nextExpected, sources, now),
          spend: fresh(record.spend, sources, now),
          run,
          progress: fresh(record.progress, sources, now),
          pullRequests: fresh(record.pullRequests, sources, now),
          health:
            lostFact && (record.health === "ok" || record.health === "attention")
              ? "stale"
              : record.health,
        };
        return {
          ...next,
          group: threadGroup(next, now, waitingByThread.get(record.threadId) ?? 0),
        };
      })
      .toSorted(
        (a, b) =>
          Number(isRunFinished(a)) - Number(isRunFinished(b)) ||
          (isRunFinished(a)
            ? closedAtMs(b) - closedAtMs(a)
            : GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group)),
      );
    const firstFinished = threads.findIndex(isRunFinished);
    const openThreadCount = firstFinished < 0 ? threads.length : firstFinished;
    const closedThreadCount = records.length - openThreadCount;
    const finished = threads.slice(openThreadCount);
    const needsLook = ({ health }: CoordinatorThreadRecord) =>
      health === "failed" || health === "attention";
    const listed = new Set(
      [
        ...threads.slice(0, openThreadCount),
        ...finished.filter(needsLook),
        ...finished.filter((thread) => !needsLook(thread)),
      ].slice(0, THREAD_CAP),
    );

    const flagList = yield* reads.flags;
    const openFlags = (flagList ?? []).filter((flag) => flag.status === "open");

    const coordinatorThreadId = yield* registry.coordinatorThreadId;
    const spend = fresh(yield* reads.spend, sources, now);
    const budgetWatch =
      coordinatorThreadId === null ? { drivers: [], checks: [] } : yield* rules.budgetWatch;
    const projectIds = [
      ...new Set([
        ...(budgetWatch.drivers ?? []).map(({ projectId }) => projectId),
        ...(budgetWatch.checks ?? []).map(({ projectId }) => projectId),
        ...threads
          .filter(({ threadId }) => waitingByThread.has(threadId))
          .map(({ projectId }) => projectId),
      ]),
    ];
    const workspaces =
      projectIds.length > 0 && Option.isSome(projects)
        ? yield* projects.value.list({ projectIds }).pipe(Effect.orElseSucceed(() => []))
        : [];
    const snapshot: CoordinatorSnapshot = {
      generatedAt,
      ...(Option.isSome(stopSwitch)
        ? {
            runState: yield* stopSwitch.value.state.pipe(
              sourceFailure("Could not read the coordinator switch."),
            ),
          }
        : {}),
      ...(spend.value === null ? {} : { spentTodayUsd: spend.value.usd }),
      coordinatorThreadId,
      profile: yield* profile,
      peers: yield* peers,
      remoteThreads: remoteThreads.slice(0, THREAD_CAP),
      ...(remoteThreads.length > THREAD_CAP ? { remoteThreadTotal: remoteThreads.length } : {}),
      session: coordinatorThreadId === null ? null : yield* sessionFor(coordinatorThreadId),
      sources,
      threads: threads.filter((thread) => listed.has(thread)),
      threadTotal: threads.length,
      budgetWatch,
      ...(workspaces.length > 0
        ? {
            workspaceNames: Object.fromEntries(
              workspaces.map(({ projectId, title }) => [projectId, title]),
            ),
          }
        : {}),
      calls: {
        open: open.slice(0, OPEN_CALL_CAP),
        reviewedToday: yield* calls.reviewedToday,
        implementationToday: yield* calls.implementationToday,
        counts: {
          waitsForYou: open.filter((call) => call.status === "waits-for-you").length,
          toReview: open.filter((call) => call.status === "to-review").length,
        },
      },
      rules: yield* rules.states,
      cacheWindow: fresh(
        (yield* scheduler.cacheWindow) ?? nullFact("session-file", startedAt),
        sources,
        now,
      ),
      nextBatchAt: yield* scheduler.nextBatchAt,
      pendingBatch: (yield* scheduler.pending).length,
      watches: yield* orders.watches,
      grant: yield* grant.entries,
      standingOrders: yield* orders.list,
      host: fresh(yield* reads.machine, sources, now),
      spend,
      modelMix: fresh(yield* reads.modelMix, sources, now),
      flags: { open: openFlags.length, latest: openFlags.slice(-LATEST_FLAGS) },
      lastWake: wakeSummary(yield* scheduler.lastWake),
      delegate: fresh(yield* reads.delegate, sources, now),
    };
    return { snapshot, openThreadCount, closedThreadCount };
  });

  const current = yield* SubscriptionRef.make(emptySnapshot(startedAt));

  // Only the first call below and the debounce loop publish, one after the other, so an older
  // build can never overwrite a newer one and subscribers see at most one snapshot per window.
  const publish = Effect.fn("CoordinatorService.publish")(
    function* () {
      const { snapshot: next } = yield* build();
      const previous = yield* SubscriptionRef.get(current);
      if (!sameSnapshot(previous, next)) yield* SubscriptionRef.set(current, next);
    },
    Effect.ignoreCause({ log: true, message: "The coordinator snapshot publish failed." }),
  );

  yield* publish();
  yield* Stream.runForEach(
    Stream.merge(Stream.merge(registry.changes, calls.changes), ingest.changes),
    () => touch,
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* Queue.take(dirty).pipe(
    Effect.andThen(Effect.sleep(EMIT_WINDOW)),
    Effect.andThen(Queue.clear(dirty)),
    Effect.andThen(publish()),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* touch.pipe(
    Effect.delay(SWEEP_EVERY),
    Effect.forever,
    Effect.forkScoped({ startImmediately: true }),
  );

  const view = Effect.fn("CoordinatorService.view")(function* () {
    const { snapshot } = yield* build();
    const now = yield* DateTime.nowAsDate;
    return { ...snapshot, generatedAt: isoOf(now.getTime()) };
  });

  const snapshotFor = (caller: CoordinatorCaller) =>
    personOrCoordinator(caller, "The overview").pipe(Effect.andThen(view()));

  const snapshotChanges = SubscriptionRef.changes(current);
  const subscribe = (_caller: CoordinatorCaller) =>
    Stream.unwrap(
      Ref.update(reads.subscribers, (count) => count + 1).pipe(
        Effect.andThen(touch),
        Effect.as(
          snapshotChanges.pipe(
            Stream.ensuring(Ref.update(reads.subscribers, (count) => Math.max(0, count - 1))),
          ),
        ),
      ),
    );

  const board = Effect.fn("CoordinatorService.board")(function* (
    _caller: CoordinatorCaller,
    input: { readonly since: IsoDateTime },
  ) {
    const snapshot = yield* view();
    const segments = yield* store
      .listStageSegments({ since: input.since })
      .pipe(Effect.mapError(storeFailed));
    const byThread = new Map<ThreadId, Array<BoardSegment>>();
    for (const segment of segments) {
      const list = byThread.get(segment.threadId) ?? [];
      list.push({
        kind: segment.kind,
        stage: segment.stage,
        from: segment.startedAt,
        to: segment.endedAt,
      });
      byThread.set(segment.threadId, list);
    }
    const rows = snapshot.threads.map((thread): BoardRow => ({
      threadId: thread.threadId,
      title: thread.title,
      projectId: thread.projectId,
      group: thread.group,
      segments: byThread.get(thread.threadId) ?? [],
      due:
        thread.nextExpected.value === null
          ? null
          : { at: thread.nextExpected.value.dueAt, label: thread.nextExpected.value.label },
      spend: thread.spend,
    }));
    return { rows, now: snapshot.generatedAt };
  });

  const overseerOf = Effect.fn("CoordinatorService.overseerOf")(function* (threadId: ThreadId) {
    const record = yield* registry.record(threadId).pipe(Effect.option);
    if (Option.isNone(record) || record.value.link.releasedAt !== null) return null;
    const overseerThreadId = record.value.link.overseerThreadId;
    const info = yield* reads.thread(overseerThreadId);
    return { threadId: overseerThreadId, title: info?.title ?? "" };
  });

  const isOverseen = (threadId: ThreadId) =>
    Effect.map(registry.overseenReason(threadId), (reason) => reason !== null);

  const delegateLine = Effect.gen(function* () {
    const delegated = (yield* reads.delegate).value;
    if (delegated === null) return "Dispatch delegate registration: not known right now.";
    switch (delegated.state) {
      case "registered":
        return "Dispatch delegate registration: this thread is registered, so dispatch decisions that need a person can come to you.";
      case "not-registered":
        return "Dispatch delegate registration: this thread is not registered, so dispatch decisions that need a person will wait for the person until they register it.";
      case "no-coordinator":
        return "Dispatch delegate registration: no coordinator thread is set.";
    }
  });

  const handoverContext = Effect.fn("CoordinatorService.handoverContext")(function* (
    caller: CoordinatorCaller,
  ) {
    yield* personOrCoordinator(caller, "The handover");
    const { snapshot, openThreadCount, closedThreadCount } = yield* build();
    const unfinished = snapshot.threads.filter((thread) => !isRunFinished(thread));
    const coordinator = yield* registry.coordinatorThreadId;
    const head = [
      yield* delegateLine,
      `Overseen threads: ${openThreadCount}.`,
      ...(closedThreadCount > 0 ? [`Closed threads not listed: ${closedThreadCount}.`] : []),
    ];
    const asks = (thread: (typeof unfinished)[number]) =>
      thread.group === "needs-you" ||
      thread.waitingOn.value?.kind === "coordinator" ||
      thread.waitingOn.value?.kind === "dispatch-decision" ||
      thread.waitingOn.value?.kind === "person";
    const chats = unfinished.map((thread) => {
      const label = asks(thread) ? thread.waitingOn.value?.label : undefined;
      const waits = label === undefined ? "" : `; waits: ${label}`;
      // A helper of this chat that stopped is not on track, whatever its record last said.
      if (thread.helper?.parentThreadId === coordinator && !thread.helper.running) {
        const needsYou = thread.group === "needs-you" ? "needs-you, " : "";
        return `- ${thread.title} (${thread.threadId}): ${needsYou}your helper, not running${waits}`;
      }
      const stage = thread.stage.value?.stage;
      // An open run with a done stage has only merged a part, so neither word may say "done".
      const group = thread.group === "done" ? "" : `${thread.group}, `;
      const shown = stage === "done" ? "part merged" : (stage ?? "stage unknown");
      return `- ${thread.title} (${thread.threadId}): ${group}${shown}${waits}`;
    });
    const orders = snapshot.standingOrders.length;
    const rest = [
      // A call to review is already decided, so it is counted and not listed.
      `Calls: ${snapshot.calls.counts.waitsForYou} wait for the person, ${snapshot.calls.counts.toReview} to review.`,
      ...snapshot.calls.open
        .filter((call) => call.status === "waits-for-you")
        .map((call) => `- ${call.question} (${call.status})`),
      ...(snapshot.remoteThreads ?? []).flatMap(({ threadId, title, environmentLabel, question }) =>
        question === null
          ? []
          : [`- ${environmentLabel} · ${title} (${threadId}): asks ${question}`],
      ),
      // The coordinator's instructions list them, so a second copy only costs.
      ...(orders > 0
        ? [
            `Standing orders: ${orders}, in your instructions; full wording in coordinator_overview part orders.`,
          ]
        : []),
    ];
    // Calls and chats that ask something are never cut; the other chat lines give up the room.
    const encoder = new TextEncoder();
    const bytes = (lines: ReadonlyArray<string>) => encoder.encode(lines.join("\n")).length;
    const asking = chats.filter((_, index) => asks(unfinished[index]!));
    let room = HANDOVER_MAX_BYTES - bytes([...head, ...rest, ...asking]) - 100;
    const shown = chats.filter((line, index) => {
      if (asks(unfinished[index]!)) return true;
      const size = bytes([line]) + 1;
      if (size > room) return false;
      room -= size;
      return true;
    });
    const leftOut = chats.length - shown.length;
    const text = [
      ...head,
      ...shown,
      ...(leftOut > 0 ? [`- ${leftOut} more chats: coordinator_overview part chats.`] : []),
      ...rest,
    ].join("\n");
    return { text };
  });

  const coordinatorLog = Effect.fn("CoordinatorService.coordinatorLog")(function* (
    caller: CoordinatorCaller,
  ) {
    yield* personOrCoordinator(caller, "The log");
    const coordinator = yield* registry.coordinatorThreadId;
    if (coordinator === null) return yield* notConfigured();
    const { snapshot } = yield* build();
    const now = yield* DateTime.now;
    const nowIsoText = DateTime.formatIso(now);
    const since = DateTime.formatIso(DateTime.subtract(now, { hours: 24 }));
    const open = snapshot.threads.filter(
      (thread) => thread.settledAt == null && !isRunFinished(thread),
    );
    const remote = yield* store
      .listRecords({ kind: "remote-thread", status: "active", limit: -1 })
      .pipe(Effect.mapError(storeFailed));
    const chats = new Map<ThreadId, string>([
      ...remote.map(
        ({ body }) => [body.threadId, `${body.environmentLabel} · ${body.title}`] as const,
      ),
      ...open.map((thread) => [thread.threadId, thread.title] as const),
    ]);
    const sent = yield* reads.records.sent(coordinator, since);
    const answered =
      sent === null
        ? null
        : [...Map.groupBy(sent, (message) => message.threadId)].flatMap(([threadId, [newest]]) => {
            const chat = chats.get(threadId);
            return chat === undefined || newest === undefined
              ? []
              : [{ at: newest.at, chat: `${chat} (${threadId})`, text: newest.text }];
          });
    const allowed = yield* reads.records.allowed(coordinator, since);
    const waits = yield* store
      .listRecords({ kind: "piece-wait", limit: -1 })
      .pipe(Effect.mapError(storeFailed));
    const running = yield* reads.records.leftRunning(coordinator);
    const promised = [
      ...open.flatMap((thread) =>
        thread.nextExpected.value?.basis === "coordinator"
          ? [
              `- expected ${dayTime(thread.nextExpected.value.dueAt)} ${thread.title}: ${thread.nextExpected.value.label}`,
            ]
          : [],
      ),
      ...waits.flatMap(({ body }) => {
        const wait = body.waits.at(-1);
        return wait === undefined ||
          wait.setBy !== coordinator ||
          wait.endedAt !== undefined ||
          wait.until <= nowIsoText
          ? []
          : [
              `- wait until ${dayTime(wait.until)} ${body.initiative}/${body.part}: ${wait.reason}${wait.need === undefined ? "" : `, needs ${wait.need}`}`,
            ];
      }),
      ...open.flatMap((thread) =>
        thread.hold?.setBy === "coordinator" && thread.hold.until > nowIsoText
          ? [`- hold until ${dayTime(thread.hold.until)} ${thread.title}: ${thread.hold.reason}`]
          : [],
      ),
      ...(yield* orders.watches)
        .filter((watch) => watch.removedAt === null && watch.firedAt === null)
        .toSorted((left, right) => left.dueAt.localeCompare(right.dueAt))
        // The overview holds each reminder's condition; this only says it is still open.
        .map((watch) => `- reminder ${dayTime(watch.dueAt)} ${watch.label}`),
    ];
    return { text: renderLog({ running, promised, allowed, answered }) };
  });

  const remoteOversightOf = Effect.fn("CoordinatorService.remoteOversightOf")(function* (
    threadId: ThreadId,
  ) {
    const remote = yield* store
      .getRecord("remote-oversight", threadId)
      .pipe(Effect.mapError(storeFailed));
    return Option.isSome(remote) &&
      remote.value.status === "active" &&
      remote.value.body.releasedAt === null
      ? remote.value.body
      : null;
  });
  const peerReport = Effect.fn("CoordinatorService.peerReport")(function* (report: RemoteThread) {
    if ((yield* registry.coordinatorThreadId) === null) return yield* notConfigured();
    return yield* mutating(rules.peerReport(report));
  });
  const overseerIdentity = Effect.gen(function* () {
    const name = (yield* profile.pipe(Effect.orElseSucceed(() => null)))?.name ?? "Coordinator";
    const environmentLabel = Option.isSome(environment)
      ? (yield* environment.value.getDescriptor).label
      : "this server";
    return { name, environmentLabel };
  });

  // Never fails: the status is already recorded.
  const leftOutOrders = Effect.fn("CoordinatorService.leftOutOrders")(function* (
    threadId: ThreadId,
  ) {
    return yield* Effect.flatMap(overseerIdentity, (identity) =>
      orders.leftOutFor(threadId, identity),
    ).pipe(
      Effect.map((leftOut) =>
        leftOut.length === 0
          ? {}
          : {
              standingOrdersLeftOut: {
                count: leftOut.length,
                texts: leftOut.map((order) => order.text),
              },
            },
      ),
      Effect.catch((error) =>
        Effect.logWarning("Failed to read the standing orders left out of a thread.", {
          error,
        }).pipe(
          Effect.as({ message: "Recorded, but the left-out standing orders could not be read." }),
        ),
      ),
    );
  });
  const recordStatus = Effect.fnUntraced(function* (
    threadId: ThreadId,
    report: ReportStatusParameters,
  ) {
    const { report: form, ...status } = report;
    const { stageIgnored } = yield* registry.reportStatus(
      threadId,
      form === undefined
        ? status
        : { ...status, needsDetail: writtenForm(form, status.needsDetail) },
    );
    const states = yield* rules.states.pipe(Effect.orElseSucceed(() => []));
    const effect = states.find((state) => state.id === "thread-asks-question")?.effect;
    return {
      recorded: true,
      overseer: yield* overseerOf(threadId),
      stageIgnored,
      woke: report.needs !== "nothing" && effect === "now",
    } satisfies ReportStatusResult;
  });
  const reportStatus = Effect.fn("CoordinatorService.reportStatus")(function* (
    caller: CoordinatorCaller,
    threadId: ThreadId,
    report: ReportStatusParameters,
  ) {
    if (caller.kind === "thread" && caller.threadId !== threadId) {
      return yield* refuse("A thread reports only its own status.");
    }
    const { spendCeilingFor: limitOf, spendCeilingUsd, ...rest } = report;
    const valid = Number.isFinite(spendCeilingUsd) && spendCeilingUsd! > 0;
    // A client that fills every field with zero still gets its report through.
    const own = valid ? { ...rest, spendCeilingUsd: spendCeilingUsd! } : rest;
    // A coordinator has no status to report here, only limits on the threads it oversees.
    if (
      spendCeilingUsd !== undefined &&
      caller.kind === "thread" &&
      caller.threadId === (yield* registry.coordinatorThreadId)
    ) {
      if (!valid) return yield* refuse("A spend limit must be above zero.");
      const target = limitOf ?? threadId;
      // Nobody oversees a coordinator, so a limit saved on it would be read by nothing.
      if (target === threadId) {
        return yield* refuse(
          "Your limit is the daily limit in your settings. Name a thread you oversee in spendCeilingFor.",
        );
      }
      if ((yield* overseerOf(target))?.threadId !== threadId) {
        return yield* refuse("You set limits only on the threads you oversee.");
      }
      yield* mutating(registry.setSpendCeiling(target, spendCeilingUsd!));
      return { recorded: true, overseer: null, stageIgnored: null, woke: false };
    }
    if (limitOf !== undefined && limitOf !== threadId) {
      return yield* refuse("Only a coordinator sets another thread's limit.");
    }
    const remote = yield* remoteOversightOf(threadId);
    // An older server refuses a whole call for one argument it does not know.
    if (remote !== null && own.report !== undefined) {
      return yield* refuse(
        "`report` does not reach a coordinator on another server, so send the question in needsDetail.",
      );
    }
    const result: ReportStatusResult =
      remote !== null
        ? yield* forwarding.report(threadId, own, remote)
        : yield* recordStatus(threadId, own);
    // `turnContextFor` puts orders in this same case: a thread with a local overseer.
    if (caller.kind !== "thread" || (yield* overseerOf(threadId)) === null) return result;
    return { ...result, ...(yield* leftOutOrders(threadId)) };
  });

  const pendingRemoval = store
    .getSetting("coordinatorRemoval")
    .pipe(Effect.map(Option.getOrNull), Effect.mapError(storeFailed));
  type PendingRemoval = NonNullable<Effect.Success<typeof pendingRemoval>>;
  const refreshRegistration = reads.refreshDelegate.pipe(Effect.andThen(reads.refreshSlow));

  const withDriversReleased = <A>(change: Effect.Effect<A, CoordinatorError>) =>
    Option.isSome(control) ? control.value.withDriversReleased(change) : change;

  const register = Effect.fn("CoordinatorService.register")(function* (
    threadId: ThreadId | null,
    value: CoordinatorProfile | null,
  ) {
    const at = yield* nowIso;
    const change = registry.setCoordinatorThread(
      threadId,
      store.putSetting("coordinatorProfile", value, at).pipe(Effect.mapError(storeFailed)),
    );
    const previous = yield* registry.coordinatorThreadId;
    yield* previous !== null && previous !== threadId ? withDriversReleased(change) : change;
    yield* refreshRegistration;
  });

  const stopRemovedThread = Effect.fn("CoordinatorService.stopRemovedThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* threads.getThreadShell(threadId);
    if (thread === null || thread.activeRunId === null) return;
    // Stop holds the queue; after a plain interrupt the next queued wake starts in its place.
    yield* threads.dispatch({
      type: "thread.stop",
      commandId: CommandId.make(`coordinator-stop:${yield* randomUuidV4}`),
      threadId,
      stopDelegatedTasks: false,
    });
    const stopping = yield* threads.getThreadShell(threadId);
    if (stopping === null || stopping.activeRunId === null) return;
    yield* threads.waitForThread({
      threadId,
      projectId: thread.projectId,
      runId: stopping.activeRunId,
      timeoutMs: STOP_TIMEOUT_MS,
    });
  });

  const settleRemovedThread = Effect.fn("CoordinatorService.settleRemovedThread")(function* ({
    threadId,
    commandId,
  }: PendingRemoval) {
    const thread = yield* threads.getThreadShell(threadId);
    if (thread === null || thread.archivedAt !== null) return;
    yield* threads.closeThread({
      action: "settle",
      threadId,
      // A refusal is stored under its command id and would answer every later attempt.
      commandId: CommandId.make(`${commandId}:${yield* randomUuidV4}`),
      byOwnAgent: false,
    });
  });

  /** A thread that cannot be put away stays open in the sidebar; it never holds up the removal. */
  const finishRemoval = Effect.fn("CoordinatorService.finishRemoval")(function* <E>(
    { threadId, released, supersededCalls }: PendingRemoval,
    putAway: Effect.Effect<void, E>,
  ) {
    yield* putAway.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("a removed coordinator's thread stays open", { threadId, cause }),
      ),
    );
    yield* store
      .putSetting("coordinatorRemoval", null, yield* nowIso)
      .pipe(Effect.mapError(storeFailed));
    return { released, supersededCalls };
  });

  const resumeRemoval = Effect.fn("CoordinatorService.resumeRemoval")(function* () {
    const removal = yield* pendingRemoval;
    if (removal === null) return null;
    yield* scheduler.dropPending;
    // Never stops a turn: the person may have gone back to the thread since.
    return yield* finishRemoval(removal, settleRemovedThread(removal));
  });

  const create = Effect.fn("CoordinatorService.create")(
    function* (caller: CoordinatorCaller, input: CoordinatorCreateInput) {
      yield* personOnly(caller, "Creating a coordinator");
      yield* resumeRemoval();
      if ((yield* registry.coordinatorThreadId) !== null || (yield* profile) !== null) {
        return yield* refuse("already-exists");
      }
      const { projectId } = yield* folders.ensureScratchProject.pipe(
        Effect.mapError(
          (error) =>
            new CoordinatorError({
              reason: "source_unreadable",
              detail:
                error._tag === "ScratchUnavailableError"
                  ? error.message
                  : "Cannot prepare the scratch project.",
            }),
        ),
      );
      const threadId = ThreadId.make(yield* randomUuidV4);
      yield* threads
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`coordinator-create:${threadId}`),
          projectId,
          threadId,
          title: `${input.name} coordinator`,
          titleRenamed: true,
          modelSelection: { instanceId: input.providerInstanceId, model: input.model },
          runtimeMode: DEFAULT_RUNTIME_MODE,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(sourceFailure("Cannot create the coordinator thread."));
      const created = { ...input, limitStops: true, createdAt: yield* nowIso };
      yield* register(threadId, created);
      return { profile: created, threadId };
    },
    lifecycle.withPermit,
    mutating,
  );

  const update = Effect.fn("CoordinatorService.update")(
    function* (caller: CoordinatorCaller, input: CoordinatorUpdateInput) {
      yield* personOnly(caller, "Editing a coordinator");
      const previous = yield* profile;
      if (previous === null) return yield* notConfigured();
      const next = {
        ...previous,
        name: input.name ?? previous.name,
        scope: input.scope ?? previous.scope,
        dailyBudgetUsd: input.dailyBudgetUsd ?? previous.dailyBudgetUsd,
        ...(input.dailyBudgetUsd === undefined ? {} : { limitStops: true }),
      };
      yield* store
        .putSetting("coordinatorProfile", next, yield* nowIso)
        .pipe(Effect.mapError(storeFailed));
      if (input.dailyBudgetUsd !== undefined) yield* reads.refreshSlow;
      return next;
    },
    lifecycle.withPermit,
    mutating,
  );

  const coordinatorThread = Effect.fn("CoordinatorService.coordinatorThread")(function* () {
    const id = yield* registry.coordinatorThreadId;
    if (id === null) return yield* notConfigured();
    const thread = yield* threads
      .getThreadShell(id)
      .pipe(sourceFailure("Cannot read the coordinator thread."));
    return { threadId: id, thread };
  });

  const startFresh = Effect.fn("CoordinatorService.startFresh")(
    function* (caller: CoordinatorCaller) {
      yield* personOnly(caller, "Starting fresh");
      const { threadId, thread } = yield* coordinatorThread();
      if (thread === null) {
        return yield* new CoordinatorError({
          reason: "not_found",
          detail: "The coordinator thread is missing.",
        });
      }
      const { projectId } = thread;
      const messageId = MessageId.make(yield* randomUuidV4);
      const log = yield* coordinatorLog(caller).pipe(
        Effect.map(({ text }) => text),
        Effect.orElseSucceed(() => UNREADABLE_LOG),
      );
      yield* threads
        .sendToThread({
          projectId,
          threadId,
          messageId,
          commandId: CommandId.make(`coordinator-fresh:${messageId}`),
          text:
            log === ""
              ? COORDINATOR_ROLE_INSTRUCTIONS
              : `${COORDINATOR_ROLE_INSTRUCTIONS}\n\n${log}`,
          mode: "queue",
          freshContext: true,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(sourceFailure("Cannot start a fresh coordinator session."));
      return { threadId };
    },
    lifecycle.withPermit,
    mutating,
  );

  const supersedeOpenCalls = Effect.gen(function* () {
    const updatedAt = yield* nowIso;
    let count = 0;
    for (const status of ["waits-for-you", "to-review"] as const) {
      const open = yield* store.listRecords({ kind: "call", status, limit: -1 });
      for (const record of open) {
        yield* store.putRecord({
          ...record,
          updatedAt,
          status: "superseded",
          body: { ...superseded(record.body, updatedAt), note: "The coordinator was removed" },
        });
        count++;
      }
    }
    return count;
  });

  const remove = Effect.fn("CoordinatorService.remove")(
    function* (caller: CoordinatorCaller) {
      yield* personOnly(caller, "Removing a coordinator");
      const resumed = yield* resumeRemoval();
      if (resumed !== null) return resumed;
      const threadId = yield* registry.coordinatorThreadId;
      if (threadId === null) return yield* notConfigured();
      const commandId = CommandId.make(`coordinator-settle:${yield* randomUuidV4}`);
      const removal = yield* registry
        .removeCoordinator((released) =>
          Effect.gen(function* () {
            const supersededCalls = yield* supersedeOpenCalls;
            const removal = { threadId, commandId, released, supersededCalls };
            const at = yield* nowIso;
            const remotes = yield* store.listRecords({
              kind: "remote-thread",
              status: "active",
              limit: -1,
            });
            for (const remote of remotes)
              yield* store.putRecord({ ...remote, status: "released", updatedAt: at });
            yield* store.putSetting("coordinatorProfile", null, at);
            yield* store.putSetting("coordinatorRemoval", removal, at);
            return removal;
          }).pipe(Effect.mapError(storeFailed)),
        )
        .pipe(withDriversReleased);
      yield* scheduler.dropPending;
      yield* refreshRegistration;
      yield* touch;
      return yield* finishRemoval(
        removal,
        stopRemovedThread(threadId).pipe(
          Effect.andThen(settleRemovedThread(removal)),
          // A queued wake can start between an idle reading and the settle.
          Effect.retry({ times: 1 }),
        ),
      );
    },
    lifecycle.withPermit,
    mutating,
  );

  const setCoordinatorThread = Effect.fn("CoordinatorService.setCoordinatorThread")(
    function* (caller: CoordinatorCaller, threadId: ThreadId | null) {
      yield* personOnly(caller, "Choosing the coordinator thread");
      yield* resumeRemoval();
      const next =
        threadId === null
          ? null
          : threadId === (yield* registry.coordinatorThreadId)
            ? yield* profile
            : yield* legacyProfile(threadId);
      yield* register(threadId, next);
    },
    lifecycle.withPermit,
    mutating,
  );

  const setSettings = Effect.fn("CoordinatorService.setSettings")(function* (
    caller: CoordinatorCaller,
    input: CoordinatorSettingsInput,
  ) {
    yield* personOnly(caller, "Settings");
    const currentProfile = input.dailyBudgetUsd === undefined ? null : yield* profile;
    if (input.dailyBudgetUsd !== undefined && currentProfile === null) {
      return yield* notConfigured();
    }
    const at = yield* nowIso;
    yield* store
      .inTransaction(
        Effect.gen(function* () {
          if (input.dailyBudgetUsd !== undefined && currentProfile !== null) {
            yield* store.putSetting(
              "coordinatorProfile",
              { ...currentProfile, dailyBudgetUsd: input.dailyBudgetUsd, limitStops: true },
              at,
            );
          }
          if (input.routingTarget !== undefined) {
            yield* store.putSetting("routingTarget", input.routingTarget, at);
          }
          if (input.flagsFilePath !== undefined) {
            yield* store.putSetting("flagsFilePath", input.flagsFilePath, at);
          }
        }),
      )
      .pipe(Effect.mapError(storeFailed));
    yield* reads.refreshSlow;
    yield* touch;
  }, lifecycle.withPermit);

  const setFlagStatus = Effect.fn("CoordinatorService.setFlagStatus")(function* (
    caller: CoordinatorCaller,
    input: {
      readonly at: string;
      readonly summary: string;
      readonly status: FrictionFlag["status"];
    },
  ) {
    yield* personOnly(caller, "A flag's status");
    const at = yield* nowIso;
    yield* store
      .putRecord({
        kind: "flag-overlay",
        id: flagOverlayKey(input.at, input.summary),
        status: input.status,
        threadId: null,
        createdAt: at,
        updatedAt: at,
        body: { at: input.at, summary: input.summary, status: input.status },
      })
      .pipe(Effect.mapError(storeFailed));
    yield* reads.refreshSlow;
    yield* touch;
  });

  const flags = Effect.fn("CoordinatorService.flags")(function* (
    caller: CoordinatorCaller,
    input: { readonly status?: FrictionFlag["status"] },
  ) {
    yield* personOrCoordinator(caller, "The friction flags");
    const all = yield* reads.flags;
    if (all === null) {
      return yield* new CoordinatorError({
        reason: "source_unreadable",
        detail: `The friction flags file cannot be read right now: ${yield* reads.flagsTried}`,
      });
    }
    return input.status === undefined ? all : all.filter((flag) => flag.status === input.status);
  });

  const machine = Effect.fn("CoordinatorService.machine")(function* (caller: CoordinatorCaller) {
    yield* personOrCoordinator(caller, "The machine view");
    return { host: yield* reads.sampleMachineNow };
  });

  const guarded = <A, E, R>(
    caller: CoordinatorCaller,
    what: string,
    effect: Effect.Effect<A, E, R>,
  ) =>
    personOnly(caller, what).pipe(
      Effect.andThen(effect),
      Effect.tap(() => touch),
    );

  const listCalls = Effect.fn("CoordinatorService.listCalls")(function* (
    _caller: CoordinatorCaller,
    input: {
      readonly status?: CallStatus;
      readonly before?: IsoDateTime;
      readonly limit?: number;
    },
  ) {
    return yield* calls.list({
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.before === undefined ? {} : { before: input.before }),
      limit: input.limit ?? DEFAULT_CALL_LIMIT,
    });
  });

  const listWakes = Effect.fn("CoordinatorService.listWakes")(function* (
    _caller: CoordinatorCaller,
    input: { readonly limit?: number },
  ) {
    return yield* scheduler.listWakes(input.limit ?? DEFAULT_WAKE_LIMIT);
  });

  const oversee = Effect.fn("CoordinatorService.oversee")(function* (
    caller: CoordinatorCaller,
    input: { readonly threadId: ThreadId; readonly reason?: OverseenReason },
  ) {
    yield* personOrCoordinator(caller, "Overseeing a thread");
    // These reasons let a thread record creations, and the first makes its worktree and branch
    // deletable, so they come only from the server's own launches, never from what a caller says.
    if (input.reason === "launched-by-coordinator" || input.reason === "evidence-helper") {
      return yield* refuse(`${input.reason} is recorded by the server, not chosen.`);
    }
    const byPerson = caller.kind === "person";
    const reason = input.reason ?? (byPerson ? "marked-by-person" : undefined);
    if (reason === undefined) {
      return yield* refuse("A thread that oversees another says why: pass a reason.");
    }
    return yield* mutating(
      registry.oversee({
        threadId: input.threadId,
        reason,
        createdBy: byPerson ? "person" : "coordinator",
      }),
    );
  });

  const release = Effect.fn("CoordinatorService.release")(function* (
    caller: CoordinatorCaller,
    threadId: ThreadId,
    environmentId?: EnvironmentId,
  ) {
    yield* personOrCoordinator(caller, "Releasing a thread");
    const candidates = yield* store
      .listRecords({ kind: "remote-thread", threadId, status: "active", limit: -1 })
      .pipe(Effect.mapError(storeFailed));
    if (environmentId === undefined) {
      if (candidates.length === 0 || (yield* overseerOf(threadId)) !== null) {
        yield* mutating(registry.release(threadId));
        // "Stop coordinating" from the person also keeps a later link from taking the chat back.
        if (caller.kind === "person") yield* registry.markPersonChat(threadId);
        return;
      }
      if (candidates.length > 1)
        return yield* refuse("Include environmentId to release one of these remote threads.");
    }
    const match = candidates.find(
      (row) => environmentId === undefined || row.body.environmentId === environmentId,
    );
    if (!match)
      return yield* new CoordinatorError({
        reason: "not_found",
        detail: "No such remote thread on this desk.",
      });
    yield* mutating(
      store
        .putRecord({ ...match, status: "released", updatedAt: yield* nowIso })
        .pipe(Effect.mapError(storeFailed)),
    );
  });

  const setStage = Effect.fn("CoordinatorService.setStage")(function* (
    caller: CoordinatorCaller,
    threadId: ThreadId,
    input: { readonly stage: CoordinatorStage; readonly step?: string },
  ) {
    yield* personOrCoordinator(caller, "Setting a stage");
    return yield* mutating(registry.setStage(threadId, input));
  });

  const setHold = Effect.fn("CoordinatorService.setHold")(function* (
    caller: CoordinatorCaller,
    input: SetHoldParameters,
  ) {
    yield* selfOrCoordinator(caller, input.threadId, "A hold");
    const setBy =
      caller.kind === "person"
        ? ("person" as const)
        : caller.threadId === input.threadId
          ? ("status-tool" as const)
          : ("coordinator" as const);
    const hold =
      "clear" in input
        ? null
        : {
            until: input.until,
            reason: input.reason,
            ...(input.waitsFor ? { waitsFor: input.waitsFor } : {}),
            setBy,
          };
    return yield* mutating(registry.setHold(input.threadId, hold));
  });

  const closeQuestions = Effect.fn("CoordinatorService.closeQuestions")(function* (
    caller: CoordinatorCaller,
    answered: Answered,
  ) {
    yield* personOrCoordinator(caller, "An answer");
    const endsNeed = yield* scheduler.closeQuestions(answered);
    yield* mutating(registry.endNeed(answered.threadId, endsNeed));
  });

  const estimate = Effect.fn("CoordinatorService.estimate")(function* (
    caller: CoordinatorCaller,
    threadId: ThreadId,
    input: { readonly label: string; readonly dueAt: IsoDateTime },
  ) {
    yield* personOrCoordinator(caller, "An estimate");
    return yield* mutating(registry.estimate(threadId, input));
  });

  const raiseCall = Effect.fn("CoordinatorService.raiseCall")(function* (
    caller: CoordinatorCaller,
    draft: CallDraft,
  ) {
    yield* personOrCoordinator(caller, "Raising a call");
    return yield* mutating(calls.raise(asGrantCaller(caller), draft));
  });

  const decideCall = Effect.fn("CoordinatorService.decideCall")(function* (
    caller: CoordinatorCaller,
    callId: CoordinatorCallId,
    decision: CallDecision,
  ) {
    return yield* guarded(
      caller,
      "Deciding a call",
      calls.decide(asGrantCaller(caller), callId, decision),
    );
  });

  const askWhy = Effect.fn("CoordinatorService.askWhy")(function* (
    caller: CoordinatorCaller,
    callId: CoordinatorCallId,
    question: string,
  ) {
    return yield* guarded(
      caller,
      "Asking why",
      calls.askWhy(asGrantCaller(caller), callId, question),
    );
  });

  const completeCall = Effect.fn("CoordinatorService.completeCall")(function* (
    caller: CoordinatorCaller,
    callId: CoordinatorCallId,
    input: CompleteCallInput,
  ) {
    yield* personOrCoordinator(caller, "Completing a call");
    return yield* mutating(calls.complete(callId, input));
  });

  const checkGrant = Effect.fn("CoordinatorService.checkGrant")(function* (
    caller: CoordinatorCaller,
    input: GrantCheckInput,
  ) {
    yield* personOrCoordinator(caller, "Checking the grant");
    return yield* mutating(grant.check(asGrantCaller(caller), input.request, input.record));
  });

  const upsertGrantEntry = Effect.fn("CoordinatorService.upsertGrantEntry")(function* (
    caller: CoordinatorCaller,
    input: GrantEntryInput,
  ) {
    return yield* guarded(caller, "The grant", grant.upsert(asGrantCaller(caller), input));
  });

  const retireGrantEntry = Effect.fn("CoordinatorService.retireGrantEntry")(function* (
    caller: CoordinatorCaller,
    id: GrantEntryId,
  ) {
    return yield* guarded(caller, "The grant", grant.retire(asGrantCaller(caller), id));
  });

  const upsertStandingOrder = Effect.fn("CoordinatorService.upsertStandingOrder")(function* (
    caller: CoordinatorCaller,
    input: StandingOrderInput,
  ) {
    yield* personOrCoordinator(caller, "A standing order");
    return yield* mutating(orders.upsert(asGrantCaller(caller), input));
  });

  // Never fails: the order is already saved, and a failed tool call would invite setting it twice.
  const standingOrderFit = Effect.fn("CoordinatorService.standingOrderFit")(function* (
    id: StandingOrderId,
  ) {
    return yield* Effect.all([
      orders.allActive,
      overseerIdentity,
      registry.overseenThreadIds,
      registry.coordinatorThreadId,
    ]).pipe(
      Effect.map(([active, identity, overseen, coordinator]) => {
        const { bytesLeft, warning } = standingOrdersFit(
          active,
          id,
          identity,
          overseen,
          coordinator,
        );
        return warning === null ? { bytesLeft } : { bytesLeft, warning };
      }),
      Effect.catch((error) =>
        Effect.logWarning("Failed to check which standing orders reach threads.", { error }).pipe(
          Effect.as({
            warning: `${id} is saved, but whether every standing order still reaches its threads could not be checked.`,
          }),
        ),
      ),
    );
  });

  const addStandingOrder = Effect.fn("CoordinatorService.addStandingOrder")(function* (
    caller: CoordinatorCaller,
    input: StandingOrderInput,
  ) {
    const order = yield* upsertStandingOrder(caller, input);
    return { order, ...(yield* standingOrderFit(order.id)) };
  });

  const activeStandingOrder = (id: StandingOrderId) =>
    Effect.map(orders.allActive, (active) => active.find((order) => order.id === id) ?? null);

  const retireStandingOrder = Effect.fn("CoordinatorService.retireStandingOrder")(function* (
    caller: CoordinatorCaller,
    id: StandingOrderId,
  ) {
    yield* personOrCoordinator(caller, "A standing order");
    return yield* mutating(orders.retire(id));
  });

  const recordCreation = Effect.fn("CoordinatorService.recordCreation")(function* (
    caller: CoordinatorCaller,
    input: CreationInput,
  ) {
    return yield* mutating(grant.recordCreation(asGrantCaller(caller), input));
  });

  const completeDeletion = Effect.fn("CoordinatorService.completeDeletion")(function* (
    caller: CoordinatorCaller,
    target: DeletionTarget,
  ) {
    return yield* mutating(grant.completeDeletion(asGrantCaller(caller), target));
  });

  const markReviewed = Effect.fn("CoordinatorService.markReviewed")(function* (
    caller: CoordinatorCaller,
    input: Parameters<CoordinatorService["Service"]["markReviewed"]>[1],
  ) {
    if (caller.kind !== "thread") return yield* refuse("A review mark comes from a chat.");
    yield* mergePaper
      .markReviewed(store, { ...input, threadId: caller.threadId })
      .pipe(Effect.mapError(storeFailed));
  });

  const withdrawMark = Effect.fn("CoordinatorService.withdrawMark")(function* (
    _caller: CoordinatorCaller,
    input: Parameters<CoordinatorService["Service"]["withdrawMark"]>[1],
  ) {
    yield* mergePaper.withdrawMark(store, input).pipe(Effect.mapError(storeFailed));
  });

  const markDeadLetterRead = Effect.fn("CoordinatorService.markDeadLetterRead")(function* (
    caller: CoordinatorCaller,
    id: string,
  ) {
    yield* personOnly(caller, "Reading a dead letter");
    const existing = yield* store.getRecord("dead-letter", id).pipe(Effect.mapError(storeFailed));
    if (Option.isNone(existing)) {
      return yield* new CoordinatorError({ reason: "not_found", detail: `no dead letter ${id}` });
    }
    if (existing.value.status !== "unread") return;
    yield* store
      .putRecord({ ...existing.value, status: "read", updatedAt: yield* nowIso })
      .pipe(Effect.mapError(storeFailed));
    yield* touch;
  });

  const watch = Effect.fn("CoordinatorService.watch")(function* (
    caller: CoordinatorCaller,
    input: WatchInput,
  ) {
    yield* personOrCoordinator(caller, "A watch");
    return yield* mutating(orders.watch(input));
  });

  const removeWatch = Effect.fn("CoordinatorService.removeWatch")(function* (
    caller: CoordinatorCaller,
    id: WatchId,
  ) {
    yield* personOrCoordinator(caller, "A watch");
    return yield* mutating(orders.removeWatch(id));
  });

  const setRuleEffect = Effect.fn("CoordinatorService.setRuleEffect")(function* (
    caller: CoordinatorCaller,
    ruleId: RuleId,
    effect: RuleEffect,
  ) {
    return yield* guarded(caller, "A rule", rules.setEffect(asGrantCaller(caller), ruleId, effect));
  });

  const snoozeRule = Effect.fn("CoordinatorService.snoozeRule")(function* (
    caller: CoordinatorCaller,
    ruleId: RuleId,
    until: IsoDateTime | null,
  ) {
    return yield* guarded(caller, "A rule", rules.snooze(asGrantCaller(caller), ruleId, until));
  });

  const gatherEvidence = Effect.fn("CoordinatorService.gatherEvidence")(function* (
    caller: CoordinatorCaller,
    input: GatherInput,
  ) {
    return yield* evidence.gather(asGrantCaller(caller), input);
  });

  const attachEvidence = Effect.fn("CoordinatorService.attachEvidence")(function* (
    caller: CoordinatorCaller,
    input: AttachInput,
  ) {
    if (caller.kind !== "thread") {
      return yield* refuse("Evidence is attached by the helper thread that gathered it.");
    }
    return yield* evidence.attach(caller.threadId, input);
  });

  const mandate = Effect.fnUntraced(
    function* (hasChief: boolean) {
      const active = yield* orders.list;
      const chosen = yield* store.getSetting("routingTarget").pipe(Effect.mapError(storeFailed));
      const hasCodexTarget =
        Option.getOrNull(chosen) !== null || active.some((order) => order.codexShare !== undefined);
      return {
        mandate: coordinatorMandate(yield* grant.entries, active, hasCodexTarget, hasChief),
      };
    },
    Effect.catch((error) =>
      Effect.logWarning("Failed to read the coordinator's permissions and orders.", {
        error,
      }).pipe(Effect.as({})),
    ),
  );

  const turnContextFor = Effect.fn("CoordinatorService.turnContextFor")(function* (
    threadId: ThreadId,
    { hasChief }: { readonly hasChief: boolean } = { hasChief: false },
  ) {
    if (threadId === (yield* registry.coordinatorThreadId)) {
      const waiting = yield* scheduler.pending;
      return {
        ...(yield* mandate(hasChief)),
        ...(waiting.length === 0
          ? {}
          : { waiting: coordinatorContextText(renderWaiting(waiting)) }),
        key: "rucode_coordinator",
        text: coordinatorTurnContext(
          yield* calls.open.pipe(Effect.orElseSucceed(() => [])),
          yield* peers,
          hasChief,
        ),
        overseer: null,
        standingOrders: [],
      } satisfies TurnContext;
    }
    const overseer = yield* overseerOf(threadId);
    if (overseer !== null) {
      return yield* orders.turnContextFor(threadId, { ...overseer, ...(yield* overseerIdentity) });
    }
    const remote = yield* remoteOversightOf(threadId);
    if (remote === null) return null;
    const { environmentId, coordinatorName } = remote;
    const peer = (yield* peers).find((entry) => entry.environmentId === environmentId);
    return yield* orders.turnContextFor(threadId, {
      name: peer?.reachable ? peer.name : coordinatorName,
      environmentLabel: peer?.environmentLabel ?? environmentId,
      reachable: peer?.reachable ?? false,
    });
  });

  const isCoordinatorThread = Effect.fn("CoordinatorService.isCoordinatorThread")(function* (
    threadId: ThreadId,
  ) {
    const coordinatorId = yield* registry.coordinatorThreadId;
    return coordinatorId !== null && coordinatorId === threadId;
  });

  return CoordinatorService.of({
    snapshot: snapshotFor,
    subscribe,
    snapshotChanges,
    board,
    listCalls,
    listWakes,
    directory,
    profile,
    create,
    update,
    startFresh,
    remove,
    setCoordinatorThread,
    oversee,
    release,
    markPersonChat: Effect.fn("CoordinatorService.markPersonChat")((threadId: ThreadId) =>
      mutating(registry.markPersonChat(threadId)),
    ),
    endWatchForChief: Effect.fn("CoordinatorService.endWatchForChief")((threadId: ThreadId) =>
      mutating(registry.endWatchForChief(threadId)),
    ),
    syncChiefWatch: mutating(registry.syncChiefWatch),
    peerReport,
    remoteOversightOf,
    reportStatus,
    setStage,
    setHold,
    closeQuestions,
    estimate,
    raiseCall,
    decideCall,
    askWhy,
    completeCall,
    checkGrant,
    upsertGrantEntry,
    retireGrantEntry,
    upsertStandingOrder,
    addStandingOrder,
    activeStandingOrder,
    retireStandingOrder,
    recordCreation,
    completeDeletion,
    markReviewed,
    withdrawMark,
    markDeadLetterRead,
    watch,
    removeWatch,
    setRuleEffect,
    snoozeRule,
    setSettings,
    setFlagStatus,
    flags,
    machine,
    gatherEvidence,
    attachEvidence,
    handoverContext,
    coordinatorLog,
    turnContextFor,
    isCoordinatorThread,
    overseerOf,
    isOverseen,
  });
});

/** Starts the event ingest, dispatch ingest, wake rules and scheduler under the layer's scope. */
export const layer = Layer.effect(
  CoordinatorService,
  Effect.gen(function* () {
    const registry = yield* CoordinatorRegistry;
    const ingest = yield* DispatchFeedIngest;
    const rules = yield* WakeRules;
    const scheduler = yield* WakeScheduler;
    yield* ingest.start;
    yield* registry.start();
    const service = yield* make;
    yield* scheduler.start();
    yield* rules.start();
    return service;
  }),
);

/** The readings of the real world: events, usage, the machine, the dispatch CLI and the flags file. */
export const inputsLayer = Layer.effect(
  CoordinatorInputs,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const usage = yield* UsageService;
    const ledger = yield* UsageLedgerStore;
    const jobStore = yield* CoordinatorStore.CoordinatorStore;
    const runner = yield* ProcessRunner;
    const resources = yield* HostResources;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const agentScope = yield* AgentScope.AgentScope;
    const providers = yield* ProviderRegistry;
    const records = yield* CoordinatorRecords.make;
    const sql = yield* SqlClient.SqlClient;

    const provide = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        ProcessRunner | HostResources | FileSystem.FileSystem | Path.Path
      >,
    ): Effect.Effect<A, E> =>
      effect.pipe(
        Effect.provideService(ProcessRunner, runner),
        Effect.provideService(HostResources, resources),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.HomeDirectory, home),
      );

    const readTime = Effect.map(DateTime.nowAsDate, (date) => date.getTime());

    return CoordinatorInputs.of({
      records,
      thread: Effect.fn("CoordinatorInputs.thread")(function* (threadId: ThreadId) {
        const thread = yield* projections
          .findThread(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        return thread === null
          ? null
          : {
              title: thread.title,
              parentThreadId: thread.lineage.parentThreadId,
              worktreePath: thread.worktreePath,
            };
      }),
      stopFacts: Effect.fn("CoordinatorInputs.stopFacts")(
        function* (threadId: ThreadId) {
          const thread = yield* projections.findThread(threadId);
          if (thread === null) return null;
          const helpersOf = (id: ThreadId) =>
            projections
              .getThreadRecords(id, ["subagents"])
              .pipe(Effect.map(({ subagents }) => subagents));
          const parentId = thread.lineage.parentThreadId;
          const own =
            thread.lineage.relationshipToParent !== "subagent" || parentId === null
              ? undefined
              : (yield* helpersOf(parentId))
                  .filter((task) => task.childThreadId === threadId)
                  .at(-1);
          const delivery = own?.completionDelivery?.state;
          const { messages, runs } = yield* projections.getThreadRecords(
            threadId,
            ["messages", "runs"],
            { messageRoles: ["assistant"], recentMessageLimit: 1 },
          );
          // A turn since it finished, from a reminder say, ends with nobody told.
          const finishedAt = own?.completedAt;
          const worked =
            finishedAt != null &&
            runs.some((run) => DateTime.isGreaterThan(run.requestedAt, finishedAt));
          const resultOwed = (state: string | undefined) =>
            state === "pending" || state === "claimed";
          const [scheduled] = yield* sql`
            SELECT 1 FROM scheduled_tasks
            WHERE thread_id = ${threadId} AND enabled = 1 AND next_run_at IS NOT NULL
            LIMIT 1
          `;
          // What passed its end time already woke the chat once, so it no longer counts.
          const pending =
            (yield* projections.getThreadShell(threadId))?.pendingBackgroundTasks ?? [];
          const overdue = pending.filter((task) => task.overdue);
          const said = messages.at(-1)?.text.replace(/\s+/g, " ").trim() ?? "";
          return {
            resultDelivered:
              !worked &&
              own?.status === "completed" &&
              (delivery === "delivered" || delivery === "acknowledged"),
            willBeWoken:
              (delivery !== undefined && delivery !== "disposed") ||
              scheduled !== undefined ||
              (thread.openQuestions?.length ?? 0) > 0 ||
              (thread.pullRequests ?? []).some(
                (link) =>
                  link.watch !== undefined &&
                  !overdue.some((task) => task.taskId === pullRequestWatchTaskId(link)),
              ) ||
              (yield* helpersOf(threadId)).some(
                (task) =>
                  (isOrchestrationV2WorkActive(task.status) &&
                    !overdue.some(
                      (late) =>
                        late.taskId === task.nativeTaskRef?.nativeId ||
                        (late.kind === "subagent" &&
                          late.childThreadId !== undefined &&
                          late.childThreadId === task.childThreadId),
                    )) ||
                  resultOwed(task.completionDelivery?.state),
              ),
            lastWords:
              said === ""
                ? null
                : said.length <= LAST_WORDS_MAX
                  ? said
                  : `…${said.slice(1 - LAST_WORDS_MAX).replace(/^[\uDC00-\uDFFF]/, "")}`,
          };
        },
        Effect.orElseSucceed(() => null),
      ),
      openQuestions: Effect.fn("CoordinatorInputs.openQuestions")(
        function* (threadId: ThreadId, coordinatorThreadId: ThreadId) {
          const thread = yield* projections.findThread(threadId);
          if (thread?.overseenByThreadId !== coordinatorThreadId) return [];
          const own = yield* ownQuestions(projections, thread);
          const asked = (yield* withWholeText(projections, threadId, own)).map(
            ({ runId, text, full }) => ({
              runId,
              text,
              ...(full === undefined ? {} : { full }),
            }),
          );
          if (asked.length === 0) return [];
          const request = (yield* projections.getThreadShell(threadId))?.pendingRuntimeRequest;
          return request != null && questionKeyOfRequest(request.id) !== null ? asked : [];
        },
        Effect.orElseSucceed(() => []),
      ),
      pendingInputRequest: Effect.fn("CoordinatorInputs.pendingInputRequest")(
        function* (threadId: ThreadId) {
          const { runtimeRequests } = yield* projections.getThreadRecords(threadId, [
            "runtimeRequests",
          ]);
          const newest = runtimeRequests
            .filter(({ kind, status }) => kind === "user_input" && status === "pending")
            .toSorted((left, right) => DateTime.Order(right.createdAt, left.createdAt))[0];
          return newest?.id ?? null;
        },
        Effect.orElseSucceed(() => null),
      ),
      threadState: Effect.fn("CoordinatorInputs.threadState")(
        function* (threadId: ThreadId) {
          const shell = yield* projections.getThreadShell(threadId);
          if (shell === null) return null;
          // The shell shows the highest-numbered run, which may be queued or have ended before a held one.
          const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
            runStatuses: [],
            includeLatestExecutedRun: true,
          });
          const endedAt = latestExecutedRun(runs)?.completedAt;
          return {
            turnRunning: shell.activeRunId !== null,
            backgroundTasks: backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []),
            commandRunning: (shell.pendingBackgroundTasks ?? []).some((task) => !task.overdue),
            lastRunEndedAt: endedAt == null ? null : DateTime.formatIso(endedAt),
            settled: shell.settledOverride === "settled" || shell.archivedAt !== null,
            snoozedUntil:
              shell.snoozedUntil == null ? null : DateTime.formatIso(shell.snoozedUntil),
          };
        },
        Effect.orElseSucceed(() => null),
      ),
      machine: withSampledAccounts(
        provide(sampleMachine),
        sampleAccountUsage.pipe(
          Effect.provideService(AgentScope.AgentScope, agentScope),
          Effect.provideService(ProviderRegistry, providers),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ),
      ),
      flags: Effect.fn("CoordinatorInputs.flags")(function* ({
        explicitPath,
        roots,
        overlay,
      }: Parameters<CoordinatorInputs["Service"]["flags"]>[0]) {
        return yield* provide(
          Effect.gen(function* () {
            const found = explicitPath ?? (yield* findFlagsFile(roots));
            if (found === null) return { path: null, flags: null };
            const flags = yield* readFlags(found, overlay).pipe(
              Effect.map((read) => read.flags),
              Effect.orElseSucceed(() => null),
            );
            return { path: found, flags };
          }),
        );
      }),
      modelMix: Effect.fn("CoordinatorInputs.modelMix")(function* (target: RoutingTarget | null) {
        return yield* Effect.gen(function* () {
          const now = yield* readTime;
          const observedAt = isoOf(now);
          const day = (millis: number) => isoOf(millis).slice(0, 10);
          const summary = yield* usage.readSummary({
            sinceDay: day(now - 86_400_000) as never,
            untilDay: day(now) as never,
            timeZone: "UTC",
            resolution: "hour",
            sinceTime: isoOf(now - 86_400_000),
            untilTime: observedAt,
            maxStaleMs: MIX_BUDGET_SECONDS * 1_000,
          });
          let claude = 0;
          let codex = 0;
          let other = 0;
          for (const bucket of summary.buckets) {
            if (bucket.provider === "claude") claude += bucket.costUsd;
            else if (bucket.provider === "codex") codex += bucket.costUsd;
            else other += bucket.costUsd;
          }
          const total = claude + codex;
          return {
            value: {
              window: "24h" as const,
              claude,
              codex,
              other,
              codexShare: total === 0 ? null : codex / total,
              target,
            },
            source: "usage-pricing" as const,
            observedAt,
            budgetSeconds: MIX_BUDGET_SECONDS,
          };
        }).pipe(
          Effect.catch(() =>
            readTime.pipe(
              Effect.map((now) => ({
                ...nullFact<ModelMix>("usage-pricing", isoOf(now)),
                budgetSeconds: MIX_BUDGET_SECONDS,
              })),
            ),
          ),
        );
      }),
      spend: Effect.fn("CoordinatorInputs.spend")(function* ({
        threadIds,
        dailyBudgetUsd,
      }: Parameters<CoordinatorInputs["Service"]["spend"]>[0]) {
        return yield* Effect.gen(function* () {
          const nowMs = yield* readTime;
          const observedAt = isoOf(nowMs);
          const unknown = {
            ...nullFact<CoordinatorSpend>("usage-pricing", observedAt),
            budgetSeconds: SPEND_BUDGET_SECONDS,
          };
          if (threadIds.length === 0) return unknown;
          const local = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
          const startOfDay = DateTime.toEpochMillis(DateTime.startOf(local, "day"));
          let calls = 0;
          const priced = new Map<ThreadId, { usd: number; unpriced: number }>();
          // Helpers have chats of their own, and theirs can have helpers too.
          const chats = new Set(threadIds);
          for (const threadId of chats) {
            for (const child of yield* projections.listAppOwnedChildThreadIds(threadId)) {
              chats.add(child);
            }
            const own = { usd: 0, unpriced: 0 };
            priced.set(threadId, own);
            const read = projections.getThreadRecords(threadId, [
              "providerTurns",
              "attempts",
              "runs",
            ]);
            // A helper's chat can be gone while its parent's row still names it.
            const records = threadIds.includes(threadId)
              ? yield* read
              : Option.getOrNull(yield* Effect.option(read));
            if (records === null) continue;
            const { providerTurns, attempts, runs } = records;
            const runsById = new Map(runs.map((run) => [run.id, run]));
            const runByAttempt = new Map(
              attempts.map((attempt) => [attempt.id, runsById.get(attempt.runId)]),
            );
            for (const turn of providerTurns) {
              const startedAt =
                turn.startedAt === null ? null : DateTime.toEpochMillis(turn.startedAt);
              if (startedAt === null || startedAt < startOfDay || startedAt > nowMs) continue;
              const input = turnPricingInput(
                turn,
                turn.runAttemptId === null ? undefined : runByAttempt.get(turn.runAttemptId),
              );
              if (input === null) continue;
              calls++;
              if (input.model === undefined) {
                own.unpriced++;
                continue;
              }
              const cost = yield* usage.priceTokens({ ...input, model: input.model });
              if (cost.costSource === "unpriced") own.unpriced++;
              else own.usd += cost.costUsd;
            }
          }
          // The ledger has helper requests and the real cache rates, but lags; the turns cover
          // what it has not read yet.
          const recorded = yield* ledger
            .threadCosts(
              [...chats].map((threadId) => ({
                key: threadId,
                threadId,
                since: startOfDay,
                until: nowMs,
              })),
            )
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not read today's spend from the usage ledger", {
                  error,
                }).pipe(Effect.as([])),
              ),
            );
          for (const cost of recorded) {
            const own = priced.get(cost.key as ThreadId)!;
            own.usd = Math.max(own.usd, cost.usd);
            own.unpriced = Math.max(own.unpriced, cost.unpriced);
          }
          let usd = 0;
          let unpricedTurns = 0;
          for (const own of priced.values()) {
            usd += own.usd;
            unpricedTurns += own.unpriced;
          }
          const dispatched = yield* dispatchSpend(startOfDay).pipe(
            Effect.provideService(CoordinatorStore.CoordinatorStore, jobStore),
            Effect.provideService(UsageLedgerStore, ledger),
            Effect.provideService(Path.Path, path),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.catch((error) =>
              Effect.logWarning("Could not read today's unassigned dispatch spend", { error }).pipe(
                Effect.as(undefined),
              ),
            ),
          );
          return {
            value: {
              ...(dispatched === undefined
                ? {}
                : {
                    jobDispatchUsd: dispatched.inJobs,
                    notAssignedUsd: dispatched.notAssigned,
                  }),
              day: DateTime.formatIsoDate(local),
              usd,
              dailyBudgetUsd,
              calls,
              unpricedTurns,
              chats: [...priced]
                .flatMap(([threadId, own]) => (own.usd > 0 ? [{ threadId, usd: own.usd }] : []))
                .toSorted((left, right) => right.usd - left.usd),
            },
            source: "usage-pricing" as const,
            observedAt,
            budgetSeconds: SPEND_BUDGET_SECONDS,
          };
        }).pipe(
          Effect.catch(() =>
            readTime.pipe(
              Effect.map((now) => ({
                ...nullFact<CoordinatorSpend>("usage-pricing", isoOf(now)),
                budgetSeconds: SPEND_BUDGET_SECONDS,
              })),
            ),
          ),
        );
      }),
      delegate: Effect.fn("CoordinatorInputs.delegate")(function* (threadId: ThreadId | null) {
        return yield* provide(readDelegateRegistration(threadId));
      }),
    });
  }),
);
