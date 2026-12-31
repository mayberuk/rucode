import * as Schema from "effect/Schema";

import { IsoDateTime, MessageId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";

/** Why a message stays in the list without being sent by the clock. */
export const SendLaterHoldReason = Schema.Literals([
  "stopped",
  "late",
  "archived",
  "failed",
  "off",
]);
export type SendLaterHoldReason = typeof SendLaterHoldReason.Type;

const content = {
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  modelSelection: Schema.optional(ModelSelection),
};

export const SendLaterContent = Schema.Struct(content);
export type SendLaterContent = typeof SendLaterContent.Type;

export const SendLaterMessage = Schema.Struct({
  messageId: MessageId,
  threadId: ThreadId,
  ...content,
  sendAt: IsoDateTime,
  createdAt: IsoDateTime,
  held: Schema.NullOr(
    Schema.Struct({
      reason: SendLaterHoldReason,
      /** Set for `failed`: what a person can read about the refusal. */
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});
export type SendLaterMessage = typeof SendLaterMessage.Type;

export const SendLaterScheduleInput = Schema.Struct({
  messageId: MessageId,
  threadId: ThreadId,
  ...content,
  sendAt: IsoDateTime,
  creationSource: Schema.optional(Schema.Literals(["web", "mobile"])),
});
export type SendLaterScheduleInput = typeof SendLaterScheduleInput.Type;

export const SendLaterUpdateInput = Schema.Struct({
  messageId: MessageId,
  /** Replaces text, context, attachments and model together. */
  content: Schema.optional(SendLaterContent),
  /** A new time also releases a held message. */
  sendAt: Schema.optional(IsoDateTime),
});
export type SendLaterUpdateInput = typeof SendLaterUpdateInput.Type;

export const SendLaterMessageInput = Schema.Struct({ messageId: MessageId });
export type SendLaterMessageInput = typeof SendLaterMessageInput.Type;

export const SendLaterSubscribeInput = Schema.Struct({ threadId: ThreadId });
export type SendLaterSubscribeInput = typeof SendLaterSubscribeInput.Type;

/** One chat's waiting and held messages, soonest first. */
export const SendLaterList = Schema.Struct({ messages: Schema.Array(SendLaterMessage) });
export type SendLaterList = typeof SendLaterList.Type;

export class SendLaterError extends Schema.TaggedError<SendLaterError>()("SendLaterError", {
  /** `gone`: already sent or cancelled. */
  reason: Schema.Literals(["off", "time", "gone", "chat", "attachment", "failed"]),
  detail: TrimmedNonEmptyString,
}) {
  override get message(): string {
    return this.detail;
  }
}
