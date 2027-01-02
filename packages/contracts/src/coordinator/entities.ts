import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const prefixedId = <Brand extends string>(
  brand: Parameters<typeof Schema.brand<Brand>>[0],
  prefix: string,
) =>
  TrimmedNonEmptyString.check(Schema.isPattern(new RegExp(`^${prefix}.+`))).pipe(
    Schema.brand<Brand>(brand),
  );

export const CoordinatorCallId = prefixedId("CoordinatorCallId", "call_");
export type CoordinatorCallId = typeof CoordinatorCallId.Type;
export const StandingOrderId = prefixedId("StandingOrderId", "order_");
export type StandingOrderId = typeof StandingOrderId.Type;
export const GrantEntryId = prefixedId("GrantEntryId", "grant_");
export type GrantEntryId = typeof GrantEntryId.Type;
export const WatchId = prefixedId("WatchId", "watch_");
export type WatchId = typeof WatchId.Type;
export const WakeId = prefixedId("WakeId", "wake_");
export type WakeId = typeof WakeId.Type;
export const CreationId = prefixedId("CreationId", "made_");
export type CreationId = typeof CreationId.Type;

export const CoordinatorSource = Schema.Literals([
  "rucode-events",
  "dispatch-feed",
  "dispatch-cli",
  "status-tool",
  "coordinator",
  "person",
  "referee",
  "host",
  "session-file",
  "assumed",
  "flags-file",
  "usage-pricing",
  "dead-letters",
]);
export type CoordinatorSource = typeof CoordinatorSource.Type;

export const SourceHealth = Schema.Struct({
  source: CoordinatorSource,
  state: Schema.Literals(["live", "silent", "failed"]),
  lastHeardAt: Schema.NullOr(IsoDateTime),
  budgetSeconds: Schema.Number,
  detail: Schema.optionalKey(Text(200)),
});
export type SourceHealth = typeof SourceHealth.Type;

export const Fact = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    value: Schema.NullOr(value),
    source: CoordinatorSource,
    observedAt: IsoDateTime,
    budgetSeconds: Schema.NullOr(Schema.Number),
  });
export interface Fact<Value> {
  readonly value: Value | null;
  readonly source: CoordinatorSource;
  readonly observedAt: IsoDateTime;
  readonly budgetSeconds: number | null;
}

export const CoordinatorStage = Schema.Literals([
  "exploring",
  "planning",
  "building",
  "testing",
  "fixing",
  "in-review",
  "ready-to-merge",
  "shipping",
  "blocked",
  "paused",
  "done",
]);
export type CoordinatorStage = typeof CoordinatorStage.Type;

export const StageValue = Schema.Struct({
  stage: CoordinatorStage,
  step: Schema.NullOr(Text(120)),
  stageSource: Schema.Literals(["dispatch", "status-tool", "coordinator"]),
});
export type StageValue = typeof StageValue.Type;

export const CoordinatorHealth = Schema.Literals([
  "ok",
  "attention",
  "failed",
  "stale",
  "paused",
  "done",
]);
export type CoordinatorHealth = typeof CoordinatorHealth.Type;

export const CoordinatorThreadGroup = Schema.Literals([
  "needs-you",
  "watching",
  "on-track",
  "paused",
  "done",
]);
export type CoordinatorThreadGroup = typeof CoordinatorThreadGroup.Type;

export const OverseenReason = Schema.Literals([
  "launched-by-coordinator",
  "dispatch-driver",
  "dispatch-planner",
  "dispatch-pair",
  "marked-by-person",
  "evidence-helper",
]);
export type OverseenReason = typeof OverseenReason.Type;

export const OverseenLink = Schema.Struct({
  threadId: ThreadId,
  overseerThreadId: ThreadId,
  reason: OverseenReason,
  createdAt: IsoDateTime,
  createdBy: Schema.Literals(["auto", "person", "coordinator"]),
  releasedAt: Schema.NullOr(IsoDateTime),
});
export type OverseenLink = typeof OverseenLink.Type;

export const WaitingOn = Schema.Struct({
  kind: Schema.Literals([
    "person",
    "coordinator",
    "thread",
    "dispatch-gate",
    "dispatch-decision",
    "pull-request-checks",
    "usage-limit",
    "background-work",
  ]),
  label: Text(120),
  since: IsoDateTime,
  threadId: Schema.optionalKey(ThreadId),
  resetAt: Schema.optionalKey(IsoDateTime),
});
export type WaitingOn = typeof WaitingOn.Type;

export const NextExpectedEvent = Schema.Struct({
  label: Text(120),
  dueAt: IsoDateTime,
  basis: Schema.Literals(["measured", "reported", "coordinator", "pause-end", "watch"]),
  samples: Schema.optionalKey(NonNegativeInt),
});
export type NextExpectedEvent = typeof NextExpectedEvent.Type;

export const Spend = Schema.Struct({
  usd: Schema.Number,
  ceilingUsd: Schema.NullOr(Schema.Number),
  ceilingSource: Schema.NullOr(Schema.Literals(["status-tool", "coordinator"])),
  driverUsd: Schema.Number,
  helpersUsd: Schema.Number,
  unpricedTurns: NonNegativeInt,
  /** When the job's limit began. The sums count from then; without it they are the whole chat's. */
  since: Schema.optionalKey(IsoDateTime),
});
export type Spend = typeof Spend.Type;

export const HoldWaitsFor = Schema.Literals(["person", "chief", "date"]);
export const Hold = Schema.Struct({
  until: IsoDateTime,
  reason: Text(200),
  waitsFor: Schema.optionalKey(HoldWaitsFor),
  setBy: Schema.Literals(["person", "coordinator", "status-tool"]),
});
export type Hold = typeof Hold.Type;

export const DispatchRunView = Schema.Struct({
  run: Schema.String,
  part: Schema.String,
  initiative: Schema.NullOr(Schema.String),
  wave: NonNegativeInt,
  dir: Schema.String,
  role: Schema.Literals(["wave-run", "gate"]),
  state: Schema.Literals(["open", "settled", "silent"]),
  phases: Schema.Struct({
    total: NonNegativeInt,
    passed: NonNegativeInt,
    failed: NonNegativeInt,
  }),
  lastRowAt: IsoDateTime,
  heartbeatAfterFailure: Schema.optionalKey(IsoDateTime),
  everySeconds: Schema.Number,
  outcome: Schema.NullOr(Schema.String),
  gate: Schema.NullOr(
    Schema.Struct({
      outcome: Schema.Literals(["passed", "failed", "blocked", "cancelled"]),
      revision: Schema.String,
      failed: Schema.Array(Schema.String),
      reused: Schema.Boolean,
    }),
  ),
  openDecisions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      personOnly: Schema.NullOr(Schema.Literals(["secret", "outside-grant"])),
      needsPerson: Schema.Boolean,
      /** The folder it was raised in, which can differ from the run's. */
      dir: Schema.optionalKey(Schema.String),
      raisedAt: Schema.optionalKey(IsoDateTime),
    }),
  ),
  resolvedDecisions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
      state: Schema.Literals(["answered", "defaulted", "superseded"]),
      chosenBy: Schema.String,
      chosenVia: Schema.NullOr(Schema.String),
      at: IsoDateTime,
      dir: Schema.optionalKey(Schema.String),
    }),
  ).check(Schema.isMaxLength(10)),
  silenceConfirmed: Schema.NullOr(Schema.Literals(["alive", "gone", "unknown"])),
  /** The driving thread. Never derive its stage from this: one merged part does not end its work. */
  threadId: Schema.optionalKey(ThreadId),
});
export type DispatchRunView = typeof DispatchRunView.Type;

export const ProgressMark = Schema.Struct({
  kind: Schema.Literals(["phases", "waves", "review-rounds", "fixes", "workers"]),
  done: NonNegativeInt,
  total: NonNegativeInt,
});
export type ProgressMark = typeof ProgressMark.Type;

export const StatusNeeds = Schema.Literals(["nothing", "answer", "decision", "review", "unblock"]);
export type StatusNeeds = typeof StatusNeeds.Type;

export const CoordinatorPullRequest = Schema.Struct({
  number: NonNegativeInt,
  title: Schema.String,
  repository: Schema.String,
  state: Schema.Literals(["open", "merged", "closed"]),
  mergedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Absent from rows saved earlier and from older servers. */
  linkedAt: Schema.optionalKey(Schema.String),
  checks: Schema.Literals(["passing", "failing", "pending", "unknown"]),
  /** The commit the `checks` verdict applies to, absent from older servers. */
  headSha: Schema.optionalKey(Schema.String),
  draft: Schema.optionalKey(Schema.Literal(true)),
  conflicting: Schema.optionalKey(Schema.Literal(true)),
  url: Schema.String,
});
export type CoordinatorPullRequest = typeof CoordinatorPullRequest.Type;

const BudgetAmount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
export const CoordinatorThreadBudget = Schema.Struct({
  highMinutes: Schema.NullOr(BudgetAmount),
  highUsd: Schema.NullOr(BudgetAmount),
  activeMinutes: BudgetAmount,
  spentUsd: BudgetAmount,
  finishedShare: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  /** Planned at launch or plan approval. A server that predates the field sends none. */
  finishBy: Schema.optionalKey(IsoDateTime),
});
export type CoordinatorThreadBudget = typeof CoordinatorThreadBudget.Type;

export const CoordinatorThreadRecord = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
  link: OverseenLink,
  settledAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  helper: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ parentThreadId: ThreadId, running: Schema.Boolean })),
  ),
  provider: Fact(
    Schema.Struct({ providerKind: Schema.String, model: Schema.NullOr(Schema.String) }),
  ),
  helpers: Fact(
    Schema.Struct({
      claude: NonNegativeInt,
      codex: NonNegativeInt,
      /** What the running helpers are called. */
      running: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  status: Fact(
    Schema.Struct({
      threadStatus: Schema.String,
      update: Schema.NullOr(Schema.String),
      needs: StatusNeeds,
    }),
  ),
  stage: Fact(StageValue),
  health: CoordinatorHealth,
  group: CoordinatorThreadGroup,
  waitingOn: Fact(Schema.NullOr(WaitingOn)),
  nextExpected: Fact(Schema.NullOr(NextExpectedEvent)),
  spend: Fact(Spend),
  budget: Schema.optionalKey(CoordinatorThreadBudget),
  run: Fact(Schema.NullOr(DispatchRunView)),
  progress: Fact(Schema.Array(ProgressMark)),
  pullRequests: Fact(Schema.Array(CoordinatorPullRequest)),
  stageClaim: Schema.NullOr(
    Schema.Struct({
      stage: Schema.Literals(["done", "ready-to-merge"]),
      by: Schema.Literals(["status-tool", "coordinator"]),
      at: IsoDateTime,
      missing: Schema.Literals(["done-needs-evidence", "passed-needs-evidence"]),
    }),
  ),
  hold: Schema.NullOr(Hold),
  lastHeardAt: Schema.NullOr(IsoDateTime),
  /** Null while it runs. Absent when not checked yet, or from a server that predates the field. */
  idleSince: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type CoordinatorThreadRecord = typeof CoordinatorThreadRecord.Type;

export const EvidenceSource = Schema.Struct({
  kind: Schema.Literals([
    "repo",
    "design-decision",
    "memory",
    "slack",
    "confluence",
    "jira",
    "common-sense",
    "event",
    "measurement",
  ]),
  ref: Schema.String,
  label: Text(80),
});
export type EvidenceSource = typeof EvidenceSource.Type;

export const CallReason = Schema.Struct({ text: Text(280), source: EvidenceSource });
export type CallReason = typeof CallReason.Type;

export const CallOption = Schema.Struct({
  key: Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,32}$/)),
  label: Text(80),
});
export type CallOption = typeof CallOption.Type;

export const CallStatus = Schema.Literals([
  "waits-for-you",
  "to-review",
  "logged",
  "approved",
  "declined",
  "kept",
  "reversed",
  "superseded",
]);
export type CallStatus = typeof CallStatus.Type;

export const GrantAction = Schema.Literals([
  "merge",
  "publish",
  "answer-dispatch-decision",
  "restart-rucode",
  "start-driver",
  "stop-process",
  "raise-spend-ceiling",
  "open-draft-pull-request",
  "delete-own-creation",
  "secrets",
  "merge-outside-grant",
  "post-in-your-name",
  "make-public",
  "spend-beyond-limit",
  "edit-in-overseen-worktree",
]);
export type GrantAction = typeof GrantAction.Type;

export const GrantLimits = Schema.Struct({
  repositories: Schema.optionalKey(Schema.Array(Schema.String)),
  maxRaiseFraction: Schema.optionalKey(Schema.Number),
  requireIdle: Schema.optionalKey(
    Schema.Literals(["no-pending-wait-or-subagent", "no-run-mid-step"]),
  ),
});
export type GrantLimits = typeof GrantLimits.Type;

export const GrantEntry = Schema.Struct({
  id: GrantEntryId,
  section: Schema.Literals(["without-asking", "still-yours"]),
  action: GrantAction,
  label: Text(80),
  words: Text(500),
  saidOn: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  limits: GrantLimits,
  enabled: Schema.Boolean,
  updatedAt: IsoDateTime,
  retiredAt: Schema.NullOr(IsoDateTime),
  usedToday: NonNegativeInt,
});
export type GrantEntry = typeof GrantEntry.Type;

export const CreationTarget = Schema.Struct({
  kind: Schema.Literals(["branch", "worktree", "folder"]),
  path: Schema.String,
});
export type CreationTarget = typeof CreationTarget.Type;

export const GrantRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("merge"),
    repository: Schema.String,
    pullRequest: NonNegativeInt,
  }),
  Schema.Struct({
    action: Schema.Literal("publish"),
    target: Schema.Literals(["dispatch", "rucode"]),
  }),
  Schema.Struct({
    action: Schema.Literal("answer-dispatch-decision"),
    dir: Schema.String,
    decisionId: Schema.String,
    personOnly: Schema.NullOr(Schema.Literals(["secret", "outside-grant"])),
  }),
  Schema.Struct({
    action: Schema.Literal("restart-rucode"),
    environmentId: Schema.optionalKey(EnvironmentId),
  }),
  Schema.Struct({
    action: Schema.Literal("start-driver"),
    briefPath: Schema.String,
    briefApproved: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("stop-process"),
    pid: NonNegativeInt,
    kind: Schema.Literals(["runaway", "test-job"]),
  }),
  Schema.Struct({
    action: Schema.Literal("raise-spend-ceiling"),
    /** The driver's thread id. Its raises count together. */
    run: ThreadId,
    currentUsd: Schema.Number,
    newUsd: Schema.Number,
  }),
  Schema.Struct({
    action: Schema.Literal("open-pull-request"),
    repository: Schema.String,
    draft: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("delete"),
    target: CreationTarget,
  }),
  Schema.Struct({ action: Schema.Literal("make-public"), target: Schema.String }),
  Schema.Struct({ action: Schema.Literal("edit-files"), path: Schema.String }),
]);
export type GrantRequest = typeof GrantRequest.Type;

export const GrantVerdict = Schema.Union([
  Schema.Struct({ allowed: Schema.Literal(true), entryId: GrantEntryId }),
  Schema.Struct({
    allowed: Schema.Literal(false),
    reason: Schema.Literals([
      "outside-grant",
      "still-yours",
      "disabled",
      "limit-exceeded",
      "not-idle",
      "not-own-creation",
      "brief-not-approved",
      "person-only",
    ]),
    entryId: Schema.NullOr(GrantEntryId),
    needsCallCard: Schema.Boolean,
    repositories: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The limit all of a run's raises are measured from. */
    agreedUsd: Schema.optionalKey(Schema.Number),
  }),
]);
export type GrantVerdict = typeof GrantVerdict.Type;

/** What the grant reads of a peer's `t3_environment_restart` status; the entries are only counted. */
export const PeerRestartStatus = Schema.Struct({
  cutOff: Schema.optionalKey(
    Schema.Struct({
      blockers: Schema.Array(Schema.Unknown),
      unreadable: Schema.Array(Schema.Unknown),
    }),
  ),
});

export const GrantFacts = Schema.Struct({
  pendingWaits: NonNegativeInt,
  pendingSubagents: NonNegativeInt,
  runsMidStep: NonNegativeInt,
  ownCreation: Schema.Boolean,
  overseenWorktrees: Schema.Array(Schema.String),
  /** Set when a restart names an environment; `self` is this one, judged like naming none. */
  namedEnvironment: Schema.optionalKey(Schema.Literals(["self", "idle", "not-idle"])),
  /** The limits this run's recorded raises started from, oldest first. */
  raisedFromUsd: Schema.optionalKey(Schema.Array(Schema.Number)),
});
export type GrantFacts = typeof GrantFacts.Type;

const callFields = {
  id: CoordinatorCallId,
  createdAt: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  class: Schema.Literals(["implementation", "direction"]),
  status: CallStatus,
  question: Text(280),
  options: Schema.Array(CallOption).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  recommended: Schema.String,
  chosen: Schema.NullOr(Schema.String),
  why: Schema.Array(CallReason).check(Schema.isMinLength(2), Schema.isMaxLength(3)),
  rejected: Schema.Array(
    Schema.Struct({ option: Schema.NullOr(Schema.String), text: Text(280) }),
  ).check(Schema.isMinLength(1)),
  reverse: Schema.Struct({
    reversible: Schema.Boolean,
    how: Text(280),
    cost: Text(120),
    undoEstimate: Schema.NullOr(Text(40)),
  }),
  evidence: Schema.Array(
    Schema.Struct({
      label: Text(60),
      tone: Schema.Literals(["info", "warn"]),
      source: EvidenceSource,
    }),
  ),
  evidenceNote: Schema.Literals(["none", "no-work-tool-evidence"]),
  grantEntryId: Schema.NullOr(GrantEntryId),
  outsideGrant: Schema.Boolean,
  comparison: Schema.NullOr(
    Schema.Array(
      Schema.Struct({ label: Schema.String, value: Schema.Number, unit: Schema.String }),
    ),
  ),
  actedAt: Schema.NullOr(IsoDateTime),
  reviewedAt: Schema.NullOr(IsoDateTime),
  previousStatus: Schema.NullOr(CallStatus),
  askWhy: Schema.Array(
    Schema.Struct({
      at: IsoDateTime,
      question: Schema.String,
      answer: Schema.NullOr(Schema.String),
      answeredAt: Schema.NullOr(IsoDateTime),
    }),
  ),
  dispatchDecision: Schema.NullOr(Schema.Struct({ dir: Schema.String, id: Schema.String })),
  /** The other environment a restart card is about; absent when it is about this one. */
  environmentId: Schema.optionalKey(EnvironmentId),
  helperThreadId: Schema.NullOr(ThreadId),
  repeats: Schema.optionalKey(PositiveInt),
  answeredIn: Schema.optionalKey(Schema.Literals(["desk", "chat"])),
  waitsForChief: Schema.optionalKey(Schema.Boolean),
  note: Schema.optionalKey(Text(280)),
};

export const CoordinatorCall = Schema.Struct(callFields);
export type CoordinatorCall = typeof CoordinatorCall.Type;

export const CallDraft = Schema.Struct({
  threadId: callFields.threadId,
  class: callFields.class,
  question: callFields.question,
  options: callFields.options,
  recommended: callFields.recommended,
  why: callFields.why,
  rejected: callFields.rejected,
  reverse: callFields.reverse,
  evidence: callFields.evidence,
  evidenceNote: callFields.evidenceNote,
  comparison: callFields.comparison,
  dispatchDecision: callFields.dispatchDecision,
  grantRequest: Schema.NullOr(GrantRequest),
  chosen: Schema.optionalKey(Schema.String),
});
export type CallDraft = typeof CallDraft.Type;

export const CallDecision = Schema.Union([
  Schema.Struct({ action: Schema.Literal("approve"), option: Schema.String }),
  Schema.Struct({ action: Schema.Literal("not-now") }),
  Schema.Struct({ action: Schema.Literal("keep") }),
  Schema.Struct({ action: Schema.Literal("reverse") }),
  Schema.Struct({ action: Schema.Literal("undo") }),
]);
export type CallDecision = typeof CallDecision.Type;

export const CallSummary = Schema.Struct({
  id: CoordinatorCallId,
  question: Schema.String,
  status: CallStatus,
  at: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  note: CoordinatorCall.fields.note,
});
export type CallSummary = typeof CallSummary.Type;

const CodexShare = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const StandingOrder = Schema.Struct({
  id: StandingOrderId,
  text: Text(500),
  scope: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("all-overseen") }),
    Schema.Struct({ kind: Schema.Literal("threads"), threadIds: Schema.Array(ThreadId) }),
  ]),
  /** The least share of Claude and Codex spend this order wants Codex to take. */
  codexShare: Schema.optionalKey(CodexShare),
  createdAt: IsoDateTime,
  createdBy: Schema.Literals(["person", "coordinator"]),
  /** The coordinator says it recorded this for the person; nothing verifies it. */
  forPerson: Schema.optionalKey(Schema.Boolean),
  retiredAt: Schema.NullOr(IsoDateTime),
});
export type StandingOrder = typeof StandingOrder.Type;

export const CoordinatorWatch = Schema.Struct({
  id: WatchId,
  label: Text(80),
  condition: Text(200),
  dueAt: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  removedAt: Schema.NullOr(IsoDateTime),
  firedAt: Schema.NullOr(IsoDateTime),
});
export type CoordinatorWatch = typeof CoordinatorWatch.Type;

export const Creation = Schema.Struct({
  id: CreationId,
  ...CreationTarget.fields,
  threadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type Creation = typeof Creation.Type;

export const RoutingTarget = Schema.Struct({
  codexShare: CodexShare,
  tolerance: Schema.Number,
});
export type RoutingTarget = typeof RoutingTarget.Type;

const TURN_CONTEXT_MAX_BYTES = 3500;
const TurnContextText = Schema.String.check(
  Schema.makeFilter(
    (text: string) => new TextEncoder().encode(text).length <= TURN_CONTEXT_MAX_BYTES,
    {
      expected: `at most ${TURN_CONTEXT_MAX_BYTES} bytes`,
    },
  ),
);

export const TurnContext = Schema.Struct({
  key: Schema.Literal("rucode_coordinator"),
  text: TurnContextText,
  /** The coordinator's own permissions and standing orders; absent for overseen threads. */
  mandate: Schema.optionalKey(TurnContextText),
  /** The coordinator's undelivered wake items; absent when none wait. */
  waiting: Schema.optionalKey(TurnContextText),
  overseer: Schema.NullOr(Schema.Struct({ threadId: ThreadId, title: Schema.String })),
  standingOrders: Schema.Array(StandingOrder),
});
export type TurnContext = typeof TurnContext.Type;

export const RuleId = Schema.Literals([
  "thread-failed",
  "usage-limit-hit",
  "thread-asks-question",
  "decision-opened",
  "machine-overloaded",
  "process-silent",
  "idle-nothing-to-wait-on",
  "test-run-under-share",
  "pull-request-green-in-grant",
  "pause-reached-end",
  "deadline-passed",
  "routing-drift",
  "thread-spend",
  "person-messaged-thread",
  "agent-message",
  "person-acted-on-call",
  "watch-due",
  "friction-flag-opened",
]);
export type RuleId = typeof RuleId.Type;

export const RuleEffect = Schema.Literals(["now", "batch", "panel"]);
export type RuleEffect = typeof RuleEffect.Type;

export const CoordinatorRuleState = Schema.Struct({
  id: RuleId,
  effect: RuleEffect,
  defaultEffect: RuleEffect,
  snoozedUntil: Schema.NullOr(IsoDateTime),
  firesToday: Schema.Array(
    Schema.Struct({
      at: IsoDateTime,
      threadId: Schema.NullOr(ThreadId),
      summary: Text(160),
    }),
  ),
  lastFiredAt: Schema.NullOr(IsoDateTime),
  unreadableSince: Schema.optionalKey(IsoDateTime),
});
export type CoordinatorRuleState = typeof CoordinatorRuleState.Type;

/** A message RuCode read from the coordinator's own tool calls. */
export const CoordinatorSentMessage = Schema.Struct({
  kind: Schema.Literals(["answer", "directive", "heads-up", "message"]),
  at: IsoDateTime,
  text: Schema.String,
});
export type CoordinatorSentMessage = typeof CoordinatorSentMessage.Type;

/** What RuCode adds under a question. An absent value could not be read or does not apply. */
export const WakeQuestionFacts = Schema.Struct({
  lastMessage: Schema.optionalKey(CoordinatorSentMessage),
  latestCommit: Schema.optionalKey(Schema.String),
  failingCheck: Schema.optionalKey(Schema.String),
});
export type WakeQuestionFacts = typeof WakeQuestionFacts.Type;

export const WakeQuestion = Schema.Struct({
  needs: Schema.optionalKey(Schema.Literals(["answer", "decision", "review", "unblock"])),
  /** Never shortened: `fact.text` is the short line the panel shows. */
  text: Schema.String,
  added: Schema.optionalKey(WakeQuestionFacts),
});
export type WakeQuestion = typeof WakeQuestion.Type;

export const WakeItem = Schema.Struct({
  ruleId: RuleId,
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.NullOr(Schema.String),
  fact: Schema.Struct({ kind: Schema.String, text: Text(160) }),
  /** The fired-once records behind an idle line, marked untold if it is dropped unsent. */
  fireIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The end of the chat's own last message, when its words may hold what it waits for. */
  quote: Schema.optionalKey(Text(400)),
  question: Schema.optionalKey(WakeQuestion),
  message: Schema.optionalKey(
    Schema.Struct({
      senderThreadId: Schema.NullOr(ThreadId),
      senderTitle: Schema.String,
      environmentLabel: Schema.String,
      text: Text(4000),
      omittedCharacters: Schema.optionalKey(PositiveInt),
    }),
  ),
  source: CoordinatorSource,
  observedAt: IsoDateTime,
  count: NonNegativeInt,
});
export type WakeItem = typeof WakeItem.Type;

export const COORDINATOR_WAKE_MESSAGE_ID_PREFIX = "message:coordinator-wake:";

export const coordinatorWakeMessageId = (wakeId: WakeId) =>
  `${COORDINATOR_WAKE_MESSAGE_ID_PREFIX}${wakeId}`;

export const isCoordinatorWakeMessageId = (messageId: string) =>
  messageId.startsWith(COORDINATOR_WAKE_MESSAGE_ID_PREFIX);

export const WakeDigest = Schema.Struct({
  id: WakeId,
  createdAt: IsoDateTime,
  since: IsoDateTime,
  reason: Schema.Literals(["urgent", "cache-window", "person"]),
  items: Schema.Array(WakeItem),
  text: Text(16000),
  messageId: Schema.NullOr(Schema.String),
});
export type WakeDigest = typeof WakeDigest.Type;

export const CacheWindow = Schema.Struct({
  windowSeconds: Schema.Literals([300, 3600]),
  lastModelCallAt: Schema.NullOr(IsoDateTime),
  lapsesAt: Schema.NullOr(IsoDateTime),
});
export type CacheWindow = typeof CacheWindow.Type;

export const HostJob = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: Schema.String,
  threadId: Schema.NullOr(ThreadId),
  requestedByCoordinator: Schema.Boolean,
  startedAt: Schema.NullOr(IsoDateTime),
  share: Schema.Struct({
    cpus: Schema.NullOr(Schema.Number),
    memoryBytes: Schema.NullOr(Schema.Number),
    workers: Schema.NullOr(Schema.Number),
  }),
  use: Schema.Struct({
    cpus: Schema.NullOr(Schema.Number),
    memoryBytes: Schema.NullOr(Schema.Number),
  }),
  shareUsed: Schema.NullOr(Schema.Number),
});
export type HostJob = typeof HostJob.Type;

export const HostView = Schema.Struct({
  host: Schema.String,
  platform: Schema.String,
  cores: Schema.Struct({
    total: NonNegativeInt,
    busy: Schema.Number,
    perCore: Schema.Array(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  }),
  memory: Schema.Struct({
    totalBytes: Schema.Number,
    usedBytes: Schema.Number,
    agentsBytes: Schema.NullOr(Schema.Number),
  }),
  disk: Schema.Struct({ usedFraction: Schema.NullOr(Schema.Number) }),
  load1: Schema.NullOr(Schema.Number),
  jobs: Schema.Array(HostJob),
  groups: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals(["login", "account"]),
      rows: Schema.Array(
        Schema.Struct({
          label: Schema.String,
          threads: NonNegativeInt,
          memoryBytes: Schema.NullOr(Schema.Number),
        }),
      ),
    }),
  ),
});
export type HostView = typeof HostView.Type;

export const DelegateRegistration = Schema.Struct({
  state: Schema.Literals(["registered", "not-registered", "no-coordinator"]),
  threadId: Schema.NullOr(ThreadId),
  reason: Schema.NullOr(Text(500)),
});
export type DelegateRegistration = typeof DelegateRegistration.Type;

export const CoordinatorSpend = Schema.Struct({
  day: Schema.String,
  usd: Schema.Number,
  dailyBudgetUsd: Schema.Number,
  calls: NonNegativeInt,
  unpricedTurns: NonNegativeInt,
  /** The chats the figure contains, dearest first. Older servers send none. */
  chats: Schema.optionalKey(
    Schema.Array(Schema.Struct({ threadId: ThreadId, usd: Schema.Number })),
  ),
  /** Dispatch spend today that jobs' figures hold; `usd` has none of it. */
  jobDispatchUsd: Schema.optionalKey(Schema.Number),
  /** Dispatch spend today that no job's figure holds. Older servers send none. */
  notAssignedUsd: Schema.optionalKey(Schema.Number),
});
export type CoordinatorSpend = typeof CoordinatorSpend.Type;

export const ModelMix = Schema.Struct({
  window: Schema.Literal("24h"),
  claude: Schema.Number,
  codex: Schema.Number,
  other: Schema.Number,
  codexShare: Schema.NullOr(Schema.Number),
  target: Schema.NullOr(RoutingTarget),
});
export type ModelMix = typeof ModelMix.Type;

export const FrictionFlag = Schema.Struct({
  at: Schema.String,
  by: Schema.String,
  area: Schema.String,
  summary: Schema.String,
  detail: Schema.String,
  status: Schema.Literals(["open", "fixed", "wontfix"]),
  statusSource: Schema.Literals(["file", "overlay"]),
});
export type FrictionFlag = typeof FrictionFlag.Type;

const RepositoryGlob = Schema.String.check(
  Schema.isPattern(/^[a-z\d.*:-]+\/(?:[^/\s]+(?:\/[^/\s]+)+|[^/\s]*\*[^/\s]*)$/i),
);
const TicketKeyGlob = Schema.String.check(Schema.isPattern(/^[a-z\d*]+-[a-z\d*]+$/i));

export const CoordinatorScope = Schema.Struct({
  patterns: Schema.Array(Schema.Union([RepositoryGlob, TicketKeyGlob])),
  unmatched: Schema.Boolean,
});
export type CoordinatorScope = typeof CoordinatorScope.Type;

export const CoordinatorProfile = Schema.Struct({
  name: Schema.String.check(Schema.isBetweenLength(1, 40)),
  scope: CoordinatorScope,
  providerInstanceId: Schema.String,
  model: Schema.String,
  dailyBudgetUsd: Schema.Finite.check(Schema.isGreaterThan(0)),
  createdAt: IsoDateTime,
  switchedOffAt: Schema.optionalKey(Schema.NullOr(IsoDateTime.check(Schema.isMaxLength(64)))),
  limitStops: Schema.optionalKey(Schema.Boolean),
});
export type CoordinatorProfile = typeof CoordinatorProfile.Type;

export const RemoteOversight = Schema.Struct({
  environmentId: EnvironmentId,
  coordinatorName: Schema.String,
  matchedBy: Schema.Literals(["scope", "dispatch", "person"]),
  createdAt: IsoDateTime,
  releasedAt: Schema.NullOr(IsoDateTime),
});
export type RemoteOversight = typeof RemoteOversight.Type;

export const REMOTE_THREAD_TITLE_MAX = 300;
export const REMOTE_THREAD_PULL_REQUESTS_MAX = 20;
const RemotePullRequest = Schema.Struct({
  ...CoordinatorPullRequest.fields,
  title: Text(REMOTE_THREAD_TITLE_MAX),
  repository: Text(300),
  url: Text(2000),
  // Only a linked server sends a report, so no agent needs these four listed.
  linkedAt: CoordinatorPullRequest.fields.linkedAt.annotateKey({ advertise: false }),
  headSha: Schema.optionalKey(Text(64)).annotateKey({ advertise: false }),
  draft: CoordinatorPullRequest.fields.draft.annotateKey({ advertise: false }),
  conflicting: CoordinatorPullRequest.fields.conflicting.annotateKey({ advertise: false }),
});

/** Sent by a linked server, so every field that reaches the snapshot is bounded. */
export const RemoteThread = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Text(200),
  threadId: ThreadId,
  /** Set for a delegated helper. A server that predates the field sends none. */
  parentThreadId: Schema.optionalKey(ThreadId),
  title: Text(REMOTE_THREAD_TITLE_MAX),
  stage: Schema.NullOr(CoordinatorStage),
  waitingOn: Schema.NullOr(Text(280)),
  question: Schema.NullOr(Text(280)),
  pullRequests: Schema.Array(RemotePullRequest).check(
    Schema.isMaxLength(REMOTE_THREAD_PULL_REQUESTS_MAX),
  ),
  spendUsd: Schema.NullOr(Schema.Number),
  reportedAt: IsoDateTime,
});
export type RemoteThread = typeof RemoteThread.Type;

export const CoordinatorPeer = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  name: Schema.String,
  scope: CoordinatorScope,
  reachable: Schema.Boolean,
  observedAt: IsoDateTime,
});
export type CoordinatorPeer = typeof CoordinatorPeer.Type;

export const CoordinatorSession = Schema.Struct({
  threadId: ThreadId,
  sessionStartedAt: Schema.NullOr(IsoDateTime),
  usedTokens: Schema.NullOr(Schema.Number),
  rotation: Schema.Literals(["idle", "armed", "sent"]),
  carriedOverItems: Schema.NullOr(Schema.Number),
});
export type CoordinatorSession = typeof CoordinatorSession.Type;

const CoordinatorWatchCondition = Schema.Struct({
  kind: Schema.Literals(["nobody", "unmerged", "check-twice"]),
  subjectId: Schema.String,
  projectId: ProjectId,
  title: Schema.String,
  detail: Schema.String,
});
export type CoordinatorWatchCondition = typeof CoordinatorWatchCondition.Type;

export const CoordinatorSnapshot = Schema.Struct({
  generatedAt: IsoDateTime,
  coordinatorThreadId: Schema.NullOr(ThreadId),
  profile: Schema.optionalKey(Schema.NullOr(CoordinatorProfile)),
  runState: Schema.optionalKey(Schema.Literals(["on", "limit", "stopping", "off"])),
  spentTodayUsd: Schema.optionalKey(BudgetAmount),
  session: Schema.optionalKey(Schema.NullOr(CoordinatorSession)),
  remoteThreads: Schema.optionalKey(Schema.Array(RemoteThread)),
  /** How many remote threads there are, sent only when `remoteThreads` was cut. */
  remoteThreadTotal: Schema.optionalKey(NonNegativeInt),
  peers: Schema.optionalKey(Schema.Array(CoordinatorPeer)),
  sources: Schema.Array(SourceHealth),
  threads: Schema.Array(CoordinatorThreadRecord).check(Schema.isMaxLength(100)),
  budgetWatch: Schema.optionalKey(
    Schema.Struct({
      drivers: Schema.NullOr(Schema.Array(CoordinatorWatchCondition)),
      checks: Schema.NullOr(Schema.Array(CoordinatorWatchCondition)),
    }),
  ),
  workspaceNames: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** How many threads there are, `threads` being the first 100. */
  threadTotal: Schema.optionalKey(NonNegativeInt),
  calls: Schema.Struct({
    open: Schema.Array(CoordinatorCall).check(Schema.isMaxLength(50)),
    reviewedToday: Schema.Array(CallSummary),
    implementationToday: Schema.Array(CallSummary),
    counts: Schema.Struct({ waitsForYou: NonNegativeInt, toReview: NonNegativeInt }),
  }),
  rules: Schema.Array(CoordinatorRuleState),
  cacheWindow: Fact(CacheWindow),
  nextBatchAt: Schema.NullOr(IsoDateTime),
  pendingBatch: NonNegativeInt,
  watches: Schema.Array(CoordinatorWatch),
  grant: Schema.Array(GrantEntry),
  standingOrders: Schema.Array(StandingOrder),
  host: Fact(HostView),
  spend: Fact(CoordinatorSpend),
  modelMix: Fact(ModelMix),
  flags: Schema.Struct({
    open: NonNegativeInt,
    latest: Schema.Array(FrictionFlag).check(Schema.isMaxLength(5)),
  }),
  lastWake: Schema.NullOr(WakeDigest),
  delegate: Fact(DelegateRegistration),
});
export type CoordinatorSnapshot = typeof CoordinatorSnapshot.Type;

export const BoardSegment = Schema.Struct({
  kind: Schema.Literals(["stage", "expected", "no-signal", "paused", "waiting-person"]),
  stage: Schema.NullOr(CoordinatorStage),
  from: IsoDateTime,
  to: Schema.NullOr(IsoDateTime),
});
export type BoardSegment = typeof BoardSegment.Type;

export const BoardRow = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  projectId: ProjectId,
  group: CoordinatorThreadGroup,
  segments: Schema.Array(BoardSegment),
  due: Schema.NullOr(Schema.Struct({ at: IsoDateTime, label: Schema.String })),
  spend: Fact(Spend),
});
export type BoardRow = typeof BoardRow.Type;

export const CoordinatorErrorReason = Schema.Literals([
  "not_configured",
  "not_found",
  "call_card_invalid",
  "call_transition_refused",
  "stage_owned_by_source",
  "grant_refused",
  "store_failed",
  "source_unreadable",
]);
export type CoordinatorErrorReason = typeof CoordinatorErrorReason.Type;

export class CoordinatorError extends Schema.TaggedError<CoordinatorError>()("CoordinatorError", {
  reason: CoordinatorErrorReason,
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}
