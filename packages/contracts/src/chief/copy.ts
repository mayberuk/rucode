import * as Schema from "effect/Schema";

import { ChatAttachment } from "../chatAttachment.ts";
import { EnvironmentId, IsoDateTime, MessageId, ThreadId } from "../baseSchemas.ts";
import { MessageCopiedFrom, OrchestrationMessageContext } from "../composerContext.ts";

/** Where a person's message that tagged Chief has got to. */
export const ChiefCopyState = Schema.Literals([
  /** Collecting the chat's notes. */
  "preparing",
  "queued",
  "working",
  "answered",
  /** Chief's turn ended without an answer. */
  "unanswered",
  /** Withdrawn before Chief started. */
  "stopped",
  "off",
  "offline",
  /** Chief's computer runs a RuCode that cannot take copies. */
  "outdated",
  /** The tagged chat is no longer Chief. */
  "gone",
  "failed",
]);
export type ChiefCopyState = typeof ChiefCopyState.Type;

export const ChiefCopy = Schema.Struct({
  /** The message in the chat it was typed in. */
  messageId: MessageId,
  threadId: ThreadId,
  chief: Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
  state: ChiefCopyState,
  at: IsoDateTime,
});
export type ChiefCopy = typeof ChiefCopy.Type;

export const CHIEF_SNAPSHOT_COPY_LIMIT = 50;

export const ChiefChangeCopyInput = Schema.Struct({
  messageId: MessageId,
  action: Schema.Literals(["stop", "send"]),
  /** With `send`: switch Chief on first. */
  turnOn: Schema.optionalKey(Schema.Boolean),
});
export type ChiefChangeCopyInput = typeof ChiefChangeCopyInput.Type;

/** What one server gives Chief's server. Attachments are pending uploads there. */
export const ChiefReceiveCopyParameters = Schema.Struct({
  copiedFrom: MessageCopiedFrom,
  text: Schema.String,
  context: OrchestrationMessageContext,
  attachments: Schema.Array(ChatAttachment),
  creationSource: Schema.Literals(["web", "mobile"]),
  turnOn: Schema.optionalKey(Schema.Boolean),
});
export type ChiefReceiveCopyParameters = typeof ChiefReceiveCopyParameters.Type;
export const ChiefReceiveCopyResult = Schema.Struct({
  state: ChiefCopyState,
  threadId: Schema.optionalKey(ThreadId),
});

export const ChiefStopCopyParameters = Schema.Struct({ messageId: MessageId });
export const ChiefStopCopyResult = Schema.Struct({ state: ChiefCopyState });

/** What Chief's server gives back to the server the message was typed on. */
export const ChiefCopyUpdateParameters = Schema.Struct({
  messageId: MessageId,
  state: ChiefCopyState,
  answer: Schema.optionalKey(Schema.String),
});
export type ChiefCopyUpdateParameters = typeof ChiefCopyUpdateParameters.Type;
export const ChiefCopyUpdateResult = Schema.Struct({});
