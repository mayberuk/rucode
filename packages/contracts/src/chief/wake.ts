import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  PositiveInt,
  RunId,
  ThreadId,
} from "../baseSchemas.ts";
import type { ChiefProfile } from "./entities.ts";
import { ChiefMailReport } from "./mail.ts";

export const CHIEF_NOTICES_PER_DAY = 6;
export const CHIEF_NOTICE_MAX_CHARS = 300;
export const CHIEF_SNAPSHOT_WAKE_LIMIT = 400;

export const ChiefWakeCause = Schema.Literals(["person", "agent"]);
export type ChiefWakeCause = typeof ChiefWakeCause.Type;

export const ChiefWakeClass = Schema.Literals([
  "answer",
  "failed",
  "question",
  "ready-to-try",
  "due-reminder",
  "short-notice",
  "muted",
]);
export type ChiefWakeClass = typeof ChiefWakeClass.Type;

export const ChiefWake = Schema.Struct({
  runId: RunId,
  messageId: MessageId,
  cause: ChiefWakeCause,
  class: Schema.NullOr(ChiefWakeClass),
  at: IsoDateTime,
});
export type ChiefWake = typeof ChiefWake.Type;

export const ChiefAwaited = Schema.Struct({
  by: Schema.Literals(["person", "chief"]),
  at: IsoDateTime,
  until: IsoDateTime,
  noticeLeft: Schema.Boolean,
});
export type ChiefAwaited = typeof ChiefAwaited.Type;

export const ChiefHeldMessage = Schema.Struct({
  messageId: MessageId,
  seq: PositiveInt,
  text: Schema.String,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  environmentLabel: Schema.String,
  at: IsoDateTime,
  awaited: Schema.NullOr(ChiefAwaited.fields.by),
  batchId: Schema.NullOr(Schema.String),
  heldWhileOff: Schema.optionalKey(Schema.Boolean),
  urgent: Schema.optionalKey(Schema.Boolean),
  report: Schema.optionalKey(ChiefMailReport),
  /** When it goes at the latest. Missing on messages held before this was recorded. */
  dueAt: Schema.optionalKey(IsoDateTime),
});
export type ChiefHeldMessage = typeof ChiefHeldMessage.Type;

export const ChiefHold = Schema.Struct({
  pending: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      key: Schema.String,
      threadId: ThreadId,
      messageIds: Schema.Array(MessageId),
      text: Schema.String,
    }),
  ),
});
export type ChiefHold = typeof ChiefHold.Type;

export const ChiefNotice = Schema.Struct({
  runId: RunId,
  text: Schema.String,
  day: Schema.String,
  handedRunId: Schema.NullOr(RunId),
});
export type ChiefNotice = typeof ChiefNotice.Type;

export const isQuiet = (profile: ChiefProfile | null) => profile?.quiet ?? true;

const HELD_MESSAGE_ID = /^chief-tell:.+:(?:held|reply-for-person):/;

/** A message the server wrote around what other chats had sent Chief. */
export const isChiefMailId = (messageId: string) => HELD_MESSAGE_ID.test(messageId);

export function chiefTellKey(messageId: string, threadId: ThreadId): string | null {
  if (messageId.startsWith("chief-answer:")) return messageId;
  const prefix = `chief-tell:${threadId}:`;
  return messageId.startsWith(prefix) ? messageId.slice(prefix.length) : null;
}
