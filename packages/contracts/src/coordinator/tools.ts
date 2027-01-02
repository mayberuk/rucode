import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { ChiefProfile, ChiefWorkRef } from "../chief/entities.ts";
import { AgentReport } from "../chief/mail.ts";
import {
  CallDraft,
  CallOption,
  CoordinatorCall,
  CoordinatorCallId,
  CoordinatorProfile,
  CoordinatorSnapshot,
  CoordinatorStage,
  CoordinatorWatch,
  CreationId,
  CreationTarget,
  Fact,
  FrictionFlag,
  GrantRequest,
  GrantVerdict,
  HostView,
  EvidenceSource,
  NextExpectedEvent,
  OverseenLink,
  OverseenReason,
  StageValue,
  StandingOrder,
  StandingOrderId,
  StatusNeeds,
  WatchId,
  HoldWaitsFor,
} from "./entities.ts";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const NoResult = Schema.Struct({});

const StageRefusal = Schema.Literals(["done-needs-evidence", "passed-needs-evidence"]);
const OverseerRef = Schema.Struct({ threadId: ThreadId, title: Schema.String });

export const CoordinatorDirectoryResult = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  profile: Schema.NullOr(CoordinatorProfile),
  threadId: Schema.NullOr(ThreadId),
  snapshot: Schema.optionalKey(CoordinatorSnapshot),
  /** Present while this server has a Chief that is on. */
  chief: Schema.optionalKey(
    Schema.Struct({
      createdAt: ChiefProfile.fields.createdAt,
      failed: Schema.optionalKey(Schema.Boolean),
      openQuestions: Schema.optionalKey(Schema.Array(ChiefWorkRef)),
    }),
  ),
});
export type CoordinatorDirectoryResult = typeof CoordinatorDirectoryResult.Type;

const NAME_WORDS = 6;
const isShortName = Schema.makeFilter(
  (name: string) => name.trim().split(/\s+/u).length <= NAME_WORDS || "Use at most six plain words",
);
const saysNothingToDo = /^(?:nothing|none|no steps?|n\/a)\b/iu;
const isStep = Schema.makeFilter(
  (step: string) =>
    !saysNothingToDo.test(step) || "Report only work the person can see or use themselves",
);

/** Who followed the steps on which installed version, or why nobody could. */
export const ReadyTried = Schema.Union([
  Schema.Struct({
    threadId: ThreadId,
    product: Text(60),
    version: Text(40),
    picture: Text(2048),
  }),
  Schema.Struct({ notTried: TrimmedNonEmptyString.check(Schema.isMaxLength(60), isShortName) }),
]);
export type ReadyTried = typeof ReadyTried.Type;

export const ReadyToTryReport = Schema.Struct({
  picture: Schema.optionalKey(Text(2048)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60), isShortName),
  firstStep: TrimmedNonEmptyString.check(Schema.isMaxLength(120), isStep),
  how: TrimmedNonEmptyString.check(Schema.isMaxLength(280)),
  link: Schema.optionalKey(Text(2048).check(Schema.isPattern(/^https?:\/\/\S+$/))),
  installedOn: Schema.Array(
    Schema.Struct({
      place: Text(60),
      item: Text(60),
      version: Schema.optionalKey(Text(40)),
      readBack: Schema.optionalKey(Text(40)),
    }),
  ).check(Schema.isBetweenLength(1, 8)),
});
export type ReadyToTryReport = typeof ReadyToTryReport.Type;

/** Not null: some clients fill every optional field. */
const ReadyToTryWithdrawal = Schema.Struct({
  withdrawn: TrimmedNonEmptyString.check(Schema.isMaxLength(280)),
});

export const ReportStatusParameters = Schema.Struct({
  stage: Schema.optionalKey(CoordinatorStage),
  step: Schema.optionalKey(Text(120)),
  update: Text(200),
  needs: StatusNeeds,
  needsDetail: Schema.optionalKey(Text(280)),
  report: Schema.optionalKey(
    AgentReport.mapFields(
      Struct.pick(["headline", "options", "pick", "withoutAnswer", "answerBy", "stopped"]),
    ).annotate({
      description:
        "A question as separate fields, `headline` being the question. Only for a coordinator on this server.",
    }),
  ),
  nextExpected: Schema.optionalKey(Schema.Struct({ label: Text(120), dueAt: IsoDateTime })),
  nextReportBy: Schema.optionalKey(IsoDateTime),
  spendCeilingUsd: Schema.optionalKey(Schema.Number),
  /** Whose limit `spendCeilingUsd` sets, for a coordinator. */
  spendCeilingFor: Schema.optionalKey(ThreadId),
  readyToTry: Schema.optionalKey(Schema.Union([ReadyToTryReport, ReadyToTryWithdrawal])),
});
export type ReportStatusParameters = typeof ReportStatusParameters.Type;

export const ReportStatusResult = Schema.Struct({
  /** False when only the ready report was handled, because the thread may not report a status. */
  recorded: Schema.Boolean,
  overseer: Schema.NullOr(OverseerRef),
  stageIgnored: Schema.NullOr(Schema.Literals(["dispatch-owns-stage", ...StageRefusal.literals])),
  woke: Schema.Boolean,
  message: Schema.optionalKey(Schema.String),
  standingOrdersLeftOut: Schema.optionalKey(
    Schema.Struct({ count: Schema.Number, texts: Schema.Array(Schema.String) }),
  ),
});
export type ReportStatusResult = typeof ReportStatusResult.Type;

export const PeerReportResult = Schema.Struct({ woke: Schema.Boolean });
export type PeerReportResult = typeof PeerReportResult.Type;

export const OverviewPart = Schema.Literals([
  "problems",
  "calls",
  "orders",
  "permissions",
  "rules",
  "watches",
  "machine",
  "spend",
  "peers",
  "flags",
  "last-wake",
  "chats",
  "pieces",
  "whole",
]);
export type OverviewPart = typeof OverviewPart.Type;

export const OverviewParameters = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  part: Schema.optionalKey(OverviewPart),
  page: Schema.optionalKey(PositiveInt),
});
export type OverviewParameters = typeof OverviewParameters.Type;

const OverviewCall = Schema.Struct({
  id: CoordinatorCallId,
  threadId: CoordinatorCall.fields.threadId,
  question: Text(120),
  status: CoordinatorCall.fields.status,
  since: IsoDateTime,
});

export const UnstartedPart = Schema.Struct({
  initiative: Schema.String,
  part: Schema.String,
  /** When it could first start, or was last touched. */
  since: IsoDateTime,
  driverThreadId: ThreadId,
});
export type UnstartedPart = typeof UnstartedPart.Type;

export const OVERVIEW_MAX_CHARACTERS = 12_000;

const overviewSection = <Line extends Schema.Top>(line: Line, limit: number) => ({
  lines: Schema.Array(line).check(Schema.isMaxLength(limit)),
  leftOut: NonNegativeInt,
});

export const OverviewSummary = Schema.Struct({
  asOf: IsoDateTime,
  problems: Schema.Struct(overviewSection(Text(200), 15)),
  calls: Schema.Struct(overviewSection(OverviewCall, 10)),
  pieces: Schema.Struct(overviewSection(Text(160), 15)),
  chats: Schema.Struct({
    ...overviewSection(Text(200), 30),
    comparison: Schema.String,
  }),
  more: Schema.Array(OverviewPart),
});
export type OverviewSummary = typeof OverviewSummary.Type;

export const OverviewDetail = Schema.Struct({
  asOf: IsoDateTime,
  page: PositiveInt,
  hasMore: Schema.Boolean,
  text: Text(OVERVIEW_MAX_CHARACTERS),
});
export type OverviewDetail = typeof OverviewDetail.Type;

export const OverviewResult = Schema.Union([OverviewSummary, OverviewDetail]);
export type OverviewResult = typeof OverviewResult.Type;

// The page aims at 8,000; calls and questions are never cut, so the refusal sits well above.
const HANDOVER_CONTEXT_MAX_BYTES = 32_000;

export const HandoverContextParameters = NoResult;
export const HandoverContextResult = Schema.Struct({
  text: Schema.String.check(
    Schema.makeFilter(
      (text: string) => new TextEncoder().encode(text).length <= HANDOVER_CONTEXT_MAX_BYTES,
      { expected: `at most ${HANDOVER_CONTEXT_MAX_BYTES} bytes` },
    ),
  ),
});
export type HandoverContextResult = typeof HandoverContextResult.Type;

export const OverseeParameters = Schema.Struct({
  threadId: ThreadId,
  reason: Schema.optionalKey(OverseenReason),
});
export const OverseeResult = Schema.Struct({ link: OverseenLink });
export const ReleaseParameters = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optionalKey(EnvironmentId),
});
export const ReleaseResult = NoResult;

export const SetStageParameters = Schema.Struct({
  threadId: ThreadId,
  stage: CoordinatorStage,
  step: Schema.optionalKey(Text(120)),
});
export const SetStageResult = Schema.Struct({
  stage: Fact(StageValue),
  claimRecorded: Schema.NullOr(StageRefusal),
});
export type SetStageResult = typeof SetStageResult.Type;

export const SetHoldParameters = Schema.Union([
  Schema.Struct({
    threadId: ThreadId,
    until: IsoDateTime,
    reason: Text(200),
    waitsFor: Schema.optionalKey(HoldWaitsFor),
  }),
  Schema.Struct({ threadId: ThreadId, clear: Schema.Literal(true) }),
]);
export type SetHoldParameters = typeof SetHoldParameters.Type;
export const SetHoldResult = NoResult;

export const EstimateParameters = Schema.Struct({
  threadId: ThreadId,
  label: Text(120),
  dueAt: IsoDateTime,
});
export const EstimateResult = Schema.Struct({ nextExpected: Fact(NextExpectedEvent) });

export const RaiseCallParameters = Schema.Struct({
  ...CallDraft.fields,
  grantRequest: Schema.optionalKey(CallDraft.fields.grantRequest),
  outsideGrantReason: Schema.optionalKey(Schema.String.check(Schema.isBetweenLength(1, 280))),
});
export type RaiseCallParameters = typeof RaiseCallParameters.Type;
export const RaiseCallResult = Schema.Struct({
  call: CoordinatorCall,
  mayAct: Schema.Boolean,
  merged: Schema.Boolean,
  repeats: PositiveInt,
});
export type RaiseCallResult = typeof RaiseCallResult.Type;

export const CompleteCallParameters = Schema.Union([
  Schema.Struct({
    callId: CoordinatorCallId,
    done: Schema.Literals(["reversed", "applied", "answered-in-chat", "withdrawn"]),
    optionId: Schema.optionalKey(CallOption.fields.key),
    note: CoordinatorCall.fields.note,
    replacedBy: Schema.optionalKey(CoordinatorCallId),
  }).check(
    Schema.makeFilter(
      (input) =>
        input.done === "answered-in-chat" ||
        (input.note !== undefined && input.note.trim() !== "") ||
        "A note is required after applying, reversing or withdrawing a call.",
    ),
  ),
  Schema.Struct({ callId: CoordinatorCallId, answerWhy: Text(1000) }),
]);
export type CompleteCallParameters = typeof CompleteCallParameters.Type;
export const CompleteCallResult = Schema.Struct({ call: CoordinatorCall });

export const CheckGrantParameters = Schema.Struct({
  request: GrantRequest,
  record: Schema.Boolean,
});
export type CheckGrantParameters = typeof CheckGrantParameters.Type;
const beforeStart = { beforeStart: Schema.optionalKey(Schema.String) };
export const CheckGrantResult = Schema.Union([
  Schema.Struct({ ...GrantVerdict.members[0].fields, ...beforeStart }),
  Schema.Struct({ ...GrantVerdict.members[1].fields, ...beforeStart }),
]);

export const RecordCreationParameters = Schema.Struct({
  ...CreationTarget.fields,
  threadId: Schema.optionalKey(ThreadId),
});
export const RecordCreationResult = Schema.Struct({ id: CreationId });

export const CompleteDeletionParameters = CreationTarget;
export const CompleteDeletionResult = NoResult;

export const MarkDeadLetterReadParameters = Schema.Struct({ id: Schema.String });
export const MarkDeadLetterReadResult = NoResult;

export const WatchParameters = Schema.Struct({
  label: Text(80),
  condition: Text(200),
  dueAt: IsoDateTime,
  threadId: Schema.optionalKey(ThreadId),
});
export const WatchResult = Schema.Struct({ watch: CoordinatorWatch });
export const UnwatchParameters = Schema.Struct({ id: WatchId });
export const UnwatchResult = NoResult;

const newOrderFields = {
  text: Text(500),
  codexShare: StandingOrder.fields.codexShare,
  forPerson: Schema.optionalKey(Schema.Boolean).annotate({
    description: "True when the person gave this rule and you are recording it for them.",
  }),
};

const notTaken = Schema.optionalKey(Schema.Never);

// A union drops the keys its matched branch does not name, so without `notTaken` an add with a bad
// text or scope would pass as a later branch: a bare retirement, or a replacement with the old scope.
export const StandingOrderParameters = Schema.Union([
  Schema.Struct({
    ...newOrderFields,
    scope: StandingOrder.fields.scope,
    retire: Schema.optionalKey(StandingOrderId),
  }),
  Schema.Struct({ ...newOrderFields, retire: StandingOrderId, scope: notTaken }),
  Schema.Struct({ retire: StandingOrderId, text: notTaken, scope: notTaken }),
]);
export type StandingOrderParameters = typeof StandingOrderParameters.Type;
export const StandingOrderResult = Schema.Struct({
  order: StandingOrder,
  bytesLeft: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Room left for standing orders in the fullest thread; below zero is too much.",
    }),
  ),
  warning: Schema.optionalKey(Schema.String),
});

export const GatherEvidenceParameters = Schema.Struct({
  question: Text(1000),
  callId: Schema.optionalKey(CoordinatorCallId),
  workTools: Schema.Boolean,
  projectId: Schema.optionalKey(ProjectId),
});
export const GatherEvidenceResult = Schema.Struct({ helperThreadId: ThreadId });

const ATTACH_EVIDENCE_MAX_ITEMS = 12;

export const AttachEvidenceParameters = Schema.Struct({
  callId: Schema.optionalKey(CoordinatorCallId),
  items: Schema.Array(Schema.Struct({ text: Text(280), source: EvidenceSource })).check(
    Schema.isMaxLength(ATTACH_EVIDENCE_MAX_ITEMS),
  ),
  noWorkToolEvidence: Schema.Boolean,
});
export const AttachEvidenceResult = Schema.Struct({ attached: NonNegativeInt });

export const MachineParameters = NoResult;
export const MachineResult = Schema.Struct({ host: Fact(HostView) });

export const FlagsParameters = Schema.Struct({
  status: Schema.optionalKey(Schema.Literals(["open", "fixed", "wontfix"])),
});
export const FlagsResult = Schema.Struct({ flags: Schema.Array(FrictionFlag) });
