import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const ThreadRecapGenerateInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadRecapGenerateInput = typeof ThreadRecapGenerateInput.Type;

export const ThreadRecap = Schema.Struct({
  about: Schema.String,
  decided: Schema.Array(Schema.String),
  open: Schema.Array(Schema.String),
  lastAsk: Schema.String,
  lastReply: Schema.String,
  newestMessageId: Schema.String,
  newestMessageAt: Schema.optionalKey(IsoDateTime),
  includedMessageCount: NonNegativeInt,
  totalMessageCount: NonNegativeInt,
  modelSelection: ModelSelection,
  generatedAt: IsoDateTime,
});
export type ThreadRecap = typeof ThreadRecap.Type;

export class ThreadRecapError extends Schema.TaggedError<
  ThreadRecapError,
  { readonly brand: unique symbol }
>()("ThreadRecapError", {
  reason: Schema.Literals(["no-messages", "no-model", "failed"]),
  detail: Schema.String,
}) {}
