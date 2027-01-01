import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const QuestionText = Schema.String.check(Schema.isMaxLength(2000));
const AnswerLabel = Schema.String.check(Schema.isMaxLength(120));
const Fact = Schema.String.check(Schema.isMaxLength(500));
/** 2,000 characters of an agent's task, each up to two UTF-16 units, and "...". */
const AgentWords = Schema.String.check(Schema.isMaxLength(4_003));
const CopyName = Schema.String.check(Schema.isMaxLength(60));
const QuestionId = TrimmedNonEmptyString;

export const QuestionInboxItem = Schema.Struct({
  id: QuestionId,
  /** `question` is a recorded one; `call` is a coordinator card that waits for the user. */
  source: Schema.Literals(["question", "call"]),
  decision: Schema.optionalKey(Schema.Struct({ dir: Schema.String, id: Schema.String })),
  question: QuestionText,
  initiative: Schema.NullOr(Schema.String),
  options: Schema.Array(
    Schema.Struct({
      key: TrimmedNonEmptyString,
      label: AnswerLabel,
      /** Shown in place of `label`, which older apps show and answers are recorded under. */
      shortLabel: Schema.optionalKey(AnswerLabel),
      /** What happens after this answer. */
      effect: Schema.optionalKey(Fact),
      /** Set when only the user's own terminal can record this answer. */
      command: Schema.optionalKey(Schema.String),
    }),
  ).check(Schema.isMaxLength(8)),
  why: Schema.optionalKey(Fact),
  /** The page to look at before answering. */
  open: Schema.optionalKey(
    Schema.Struct({ url: Schema.String, label: Schema.optionalKey(AnswerLabel) }),
  ),
  /** `initiative` is its name for the user; the board finds it by this. */
  initiativeSlug: Schema.optionalKey(Schema.String),
  /** The answer that is picked at `at`. Without one, only the user's answer closes the question. */
  fallback: Schema.optionalKey(Schema.Struct({ label: AnswerLabel, at: IsoDateTime })),
  /** What has to happen before a step for later can be done. */
  waitsFor: Schema.optionalKey(Fact),
  /** An older dispatch wrote this step for agents, so show only which work it belongs to. */
  agentNotes: Schema.optionalKey(Schema.Boolean),
  /** An answer is recorded at once, so it cannot be undone. */
  final: Schema.optionalKey(Schema.Boolean),
  /** Nothing can close it but an answer. */
  cannotClose: Schema.optionalKey(Schema.Literal(true)),
  /** An agent wants an account only the user may choose. `words` are the agent's own. */
  accountAsk: Schema.optionalKey(
    Schema.Struct({
      accountName: AnswerLabel,
      words: AgentWords,
      limitUsd: Schema.NullOr(Schema.Finite),
    }),
  ),
  protected: Schema.Boolean,
  estimateUsd: Schema.NullOr(Schema.Finite),
  raisedAt: IsoDateTime,
  /** When the coordinator passed it to the user. */
  passedAt: Schema.optionalKey(IsoDateTime),
  endsAt: Schema.NullOr(IsoDateTime),
  parkedAt: Schema.NullOr(IsoDateTime),
  threads: Schema.Array(Schema.Struct({ threadId: ThreadId, title: Schema.String })).check(
    Schema.isMaxLength(20),
  ),
  /** The coordinator that put up this card; `threads` names the one the card is about. */
  askedBy: Schema.optionalKey(ThreadId),
  /** Every thread that waits, including those past the listed ones. */
  threadCount: NonNegativeInt,
  earlier: Schema.NullOr(
    Schema.Struct({
      quote: Schema.String.check(Schema.isMaxLength(1000)),
      threadId: ThreadId,
      messageId: MessageId,
      at: IsoDateTime,
    }),
  ),
  changed: Schema.NullOr(Schema.String),
  wouldPick: Schema.NullOr(Schema.String),
  /** An answer that can still be undone, until `until`. */
  pending: Schema.NullOr(Schema.Struct({ label: AnswerLabel, until: IsoDateTime })),
  progress: Schema.NullOr(
    Schema.Struct({
      status: Schema.Literals(["recording", "failed"]),
      label: Schema.NullOr(AnswerLabel),
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});
export type QuestionInboxItem = typeof QuestionInboxItem.Type;

/**
 * When a question became the user's to answer. Lists sort by it because `dp question answer
 * --latest` does: by any other order, a typed "yes" could answer a question that is not on top.
 */
export const questionReachedAt = ({
  raisedAt,
  passedAt,
}: {
  readonly raisedAt: string;
  readonly passedAt?: string | null | undefined;
}): string =>
  passedAt != null && Date.parse(passedAt) > Date.parse(raisedAt) ? passedAt : raisedAt;

export const InstalledCopy = Schema.Struct({
  place: CopyName,
  item: CopyName,
  version: Schema.NullOr(Schema.String.check(Schema.isMaxLength(40))),
  /** RuCode or the reporting thread read this version there; otherwise it is only claimed. */
  checked: Schema.Boolean,
});
export type InstalledCopy = typeof InstalledCopy.Type;

export const ReadyTriedMark = Schema.Union([
  // Outside RuCode the version follows the product name: 60 characters, a space, 40.
  Schema.Struct({ version: Schema.String.check(Schema.isMaxLength(101)) }),
  Schema.Struct({ notTried: Schema.String.check(Schema.isMaxLength(60)) }),
]);
export type ReadyTriedMark = typeof ReadyTriedMark.Type;

export const ReadyToTryItem = Schema.Struct({
  threadId: ThreadId,
  threadTitle: Schema.String,
  /** Only an older server sends `night`, for a chat that finished in quiet hours. Never shown. */
  source: Schema.Literals(["report", "night"]),
  failed: Schema.Boolean,
  what: Schema.NullOr(Schema.String.check(Schema.isMaxLength(120))),
  how: Schema.NullOr(Schema.String.check(Schema.isMaxLength(280))),
  /** Missing on work reported before names were saved, and from an older server. */
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(60))),
  firstStep: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  link: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2048))),
  picture: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  installedOn: Schema.Array(InstalledCopy).check(Schema.isMaxLength(8)),
  reportedAt: IsoDateTime,
  doneAt: Schema.NullOr(IsoDateTime),
  agedOutAt: Schema.NullOr(IsoDateTime),
  settled: Schema.Boolean,
  /** Linked pull requests whose state was never read, so whether they are merged is unknown. */
  unreadPullRequests: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Present only while it is true of what this server has installed. */
  triedMark: Schema.optionalKey(ReadyTriedMark),
});
export type ReadyToTryItem = typeof ReadyToTryItem.Type;

export const QuestionInboxStatus = Schema.Literals(["ok", "dp-missing", "dp-too-old", "failed"]);
export type QuestionInboxStatus = typeof QuestionInboxStatus.Type;

export const QuestionInboxState = Schema.Struct({
  status: QuestionInboxStatus,
  /** When the lists were last read successfully; null before the first time. */
  asOf: Schema.NullOr(IsoDateTime),
  chiefThreadId: Schema.NullOr(ThreadId),
  withChief: Schema.optionalKey(
    Schema.Array(Schema.Struct({ threadId: ThreadId, key: Schema.String })),
  ),
  questions: Schema.Array(QuestionInboxItem).check(Schema.isMaxLength(200)),
  /** Every open question for the user, including those past the listed ones. */
  questionTotal: NonNegativeInt,
  /**
   * Open questions that may be the user's and that the server cannot read, so `questionTotal`
   * lacks them. Absent when none, and from older servers.
   */
  unreadable: Schema.optionalKey(NonNegativeInt),
  /** Empty now: a question whose time ran out still takes an answer, so it stays in `questions`. */
  parked: Schema.Array(QuestionInboxItem).check(Schema.isMaxLength(50)),
  /** Steps raised ahead of time. Nobody can do them yet, so they are never counted. */
  later: Schema.optionalKey(Schema.Array(QuestionInboxItem).check(Schema.isMaxLength(100))),
  notCounted: Schema.Struct({ coordinator: NonNegativeInt, agents: NonNegativeInt }),
  ready: Schema.Array(ReadyToTryItem).check(Schema.isMaxLength(100)),
  /** Ready entries that `ready` leaves out. */
  olderTotal: NonNegativeInt,
  lastRefusal: Schema.NullOr(Schema.Struct({ detail: Schema.String, at: IsoDateTime })),
});
export type QuestionInboxState = typeof QuestionInboxState.Type;

export const ReadyOlderResult = Schema.Struct({ items: Schema.Array(ReadyToTryItem) });
export type ReadyOlderResult = typeof ReadyOlderResult.Type;

export const QuestionAnswerInput = Schema.Struct({
  id: QuestionId,
  optionKey: TrimmedNonEmptyString,
  /** The user's reason for saying no to an account. */
  note: Schema.optionalKey(Fact),
});
export type QuestionAnswerInput = typeof QuestionAnswerInput.Type;

export const QuestionIdInput = Schema.Struct({ id: QuestionId });
export type QuestionIdInput = typeof QuestionIdInput.Type;

export const ReadyThreadInput = Schema.Struct({ threadId: ThreadId });
export type ReadyThreadInput = typeof ReadyThreadInput.Type;

export const KeptSummaryInput = Schema.Struct({ threadId: ThreadId, completedAt: IsoDateTime });
export type KeptSummaryInput = typeof KeptSummaryInput.Type;

export const KeptSummaryResult = Schema.Struct({ text: Schema.NullOr(Schema.String) });
export type KeptSummaryResult = typeof KeptSummaryResult.Type;

export class QuestionInboxError extends Schema.TaggedError<QuestionInboxError>()(
  "QuestionInboxError",
  {
    reason: Schema.Literals([
      "not-found",
      "closed",
      "too-late",
      "nowhere-to-answer",
      "not-recorded",
      "dp-missing",
      "dp-too-old",
      "refused",
      "failed",
    ]),
    /** dp's own words for a refusal, shown to the user as plain text. */
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ?? this.reason;
  }
}
