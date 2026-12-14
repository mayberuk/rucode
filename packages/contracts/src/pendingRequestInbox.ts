import * as Schema from "effect/Schema";

import { RuntimeRequestId, ThreadId } from "./baseSchemas.ts";
import { ProviderRequestKind } from "./providerPolicy.ts";

export const PENDING_PANEL_PATH = "/panel";

export const PendingInboxOption = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  description: Schema.optionalKey(Schema.String),
});
export type PendingInboxOption = typeof PendingInboxOption.Type;

export const PendingInboxQuestion = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  multiSelect: Schema.Boolean,
  options: Schema.Array(PendingInboxOption),
});
export type PendingInboxQuestion = typeof PendingInboxQuestion.Type;

export const PendingInboxPrompt = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("questions"),
    questions: Schema.Array(PendingInboxQuestion),
  }),
  Schema.Struct({
    type: Schema.Literal("approval"),
    requestKind: ProviderRequestKind,
    prompt: Schema.String,
    reason: Schema.NullOr(Schema.String),
  }),
]);
export type PendingInboxPrompt = typeof PendingInboxPrompt.Type;

export const PendingInboxItem = Schema.Struct({
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  projectName: Schema.String,
  threadTitle: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  answerable: Schema.Boolean,
  prompt: PendingInboxPrompt,
});
export type PendingInboxItem = typeof PendingInboxItem.Type;

export const PendingInboxList = Schema.Struct({
  items: Schema.Array(PendingInboxItem),
});
export type PendingInboxList = typeof PendingInboxList.Type;

export const PendingInboxAnswer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("answers"),
    answers: Schema.Record(
      Schema.String,
      Schema.Union([Schema.String, Schema.Array(Schema.String)]),
    ),
    decision: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    type: Schema.Literal("decision"),
    decision: Schema.Literals(["accept", "decline"]),
    answers: Schema.optionalKey(Schema.Never),
  }),
]);
export type PendingInboxAnswer = typeof PendingInboxAnswer.Type;

export const PendingInboxAnswered = Schema.Struct({
  outcome: Schema.Literal("answered"),
});
export type PendingInboxAnswered = typeof PendingInboxAnswered.Type;

export class PendingInboxAlreadyAnsweredError extends Schema.Error<PendingInboxAlreadyAnsweredError>(
  "PendingInboxAlreadyAnsweredError",
)(
  {
    code: Schema.Literal("already_answered"),
    status: Schema.Literals(["resolved", "expired", "cancelled"]),
  },
  { httpApiStatus: 409 },
) {}

export class PendingInboxNotFoundError extends Schema.Error<PendingInboxNotFoundError>(
  "PendingInboxNotFoundError",
)({ code: Schema.Literal("not_found") }, { httpApiStatus: 404 }) {}

export class PendingInboxNotAnswerableError extends Schema.Error<PendingInboxNotAnswerableError>(
  "PendingInboxNotAnswerableError",
)(
  {
    code: Schema.Literal("not_answerable"),
    reason: Schema.Literals(["typed_answer_needed", "not_resumable", "invalid_answer"]),
  },
  { httpApiStatus: 422 },
) {}
