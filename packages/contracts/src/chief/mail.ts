import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "../baseSchemas.ts";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Line = (max: number) =>
  Schema.String.check(
    // A custom check has no JSON schema and would take the description of the field with it.
    Schema.makeFilter((text) => text.trim() !== "" || "Write at least one word."),
    Schema.isMaxLength(max),
  );

export const CHIEF_RIDE_LIMIT = 100;
export const CHIEF_RIDE_MESSAGES = 12;

export const AgentReport = Schema.Struct({
  kind: Schema.Literals(["question", "result", "note"]),
  headline: Line(200).annotate({ description: "One line that makes sense on its own." }),
  about: Schema.optional(Line(300).annotate({ description: "The work, by name and link." })),
  stopped: Schema.optional(
    Line(300).annotate({ description: "Only if you stopped: what is stopped, and until when." }),
  ),
  withoutAnswer: Schema.optional(
    Line(300).annotate({
      description:
        "Required for a question: what you will do with no answer. `Nothing, I'll wait` is fine.",
    }),
  ),
  options: Schema.optional(
    Schema.Array(Line(200)).check(Schema.isMinLength(2), Schema.isMaxLength(6)),
  ),
  pick: Schema.optional(Line(200).annotate({ description: "The option you would take." })),
  answerBy: Schema.optional(
    Line(60).annotate({ description: "When you need the answer, such as 2026-12-30T18:00Z." }),
  ),
  spentUsd: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  details: Schema.optional(
    Schema.Array(Schema.Struct({ title: Line(120), text: Line(20_000) }))
      .check(Schema.isMaxLength(5))
      .annotate({ description: "Extra material the reader can open, such as a log or a table." }),
  ),
});
export type AgentReport = typeof AgentReport.Type;

/** A detail without `text` is too long to send along; Chief opens it by its id. */
export const ChiefMailDetail = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  size: Schema.Int,
  text: Schema.optionalKey(Schema.String),
});
export type ChiefMailDetail = typeof ChiefMailDetail.Type;

export const ChiefMailReport = Schema.Struct({
  ...AgentReport.mapFields(Struct.omit(["details"])).fields,
  details: Schema.Array(ChiefMailDetail),
});
export type ChiefMailReport = typeof ChiefMailReport.Type;

export const ChiefDetailRecord = Schema.Struct({
  messageId: MessageId,
  title: Schema.String,
  text: Schema.String,
});

/** Messages that reached Chief along with a turn something else had started. */
export const ChiefRide = Schema.Struct({
  runId: RunId,
  at: IsoDateTime,
  chats: Schema.Int,
  /** The sender, when they all came from one chat. */
  chat: Schema.optionalKey(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, title: Schema.String }),
  ),
  asked: Schema.optionalKey(Schema.Boolean),
});
export type ChiefRide = typeof ChiefRide.Type;

export const ChiefRideRecord = Schema.Struct({
  ...ChiefRide.fields,
  /** The start of the turn that took the messages along last. */
  attemptId: RunAttemptId,
  messageIds: Schema.Array(MessageId),
  /** Those whose chat had stopped by then, as Chief was told. */
  stoppedIds: Schema.Array(MessageId),
});

export const ChiefReadMailInput = Schema.Union([
  Schema.Struct({ runId: RunId }),
  Schema.Struct({ detailId: Text(64) }),
]);
export type ChiefReadMailInput = typeof ChiefReadMailInput.Type;
export const ChiefReadMailResult = Schema.Struct({ text: Schema.String });
export type ChiefReadMailResult = typeof ChiefReadMailResult.Type;

export const ChiefOpenDetailsParameters = Schema.Struct({
  ids: Schema.Array(Text(64)).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});
export const ChiefOpenDetailsResult = Schema.Struct({
  details: Schema.Array(
    Schema.Struct({ id: Schema.String, title: Schema.String, text: Schema.String }),
  ),
  missing: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Found, but with no room in this answer. */
  leftOut: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ChiefOpenDetailsResult = typeof ChiefOpenDetailsResult.Type;
