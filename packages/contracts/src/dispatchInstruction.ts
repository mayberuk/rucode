import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DispatchInstructionErrorReason = Schema.Literals([
  "dp-missing",
  "dp-incompatible",
  "operator-unbound",
  "not-found",
  "refused",
  "deferred",
  "degraded",
  "incomplete",
  "locked",
  "failed",
]);
export type DispatchInstructionErrorReason = typeof DispatchInstructionErrorReason.Type;

export class DispatchInstructionRpcError extends Schema.TaggedError<DispatchInstructionRpcError>()(
  "DispatchInstructionRpcError",
  {
    reason: DispatchInstructionErrorReason,
    dpCode: Schema.String,
    dpReason: Schema.String,
    message: Schema.String,
  },
) {}

export const DispatchInstructionFailure = Schema.Union([
  DispatchInstructionRpcError,
  EnvironmentAuthorizationError,
]);
export type DispatchInstructionFailure = typeof DispatchInstructionFailure.Type;

export const DispatchInstructionKind = Schema.Literals(["stop", "hold", "resume", "note"]);
export type DispatchInstructionKind = typeof DispatchInstructionKind.Type;

export const DispatchInstruction = Schema.Struct({
  id: Schema.String,
  run: Schema.String,
  threadId: ThreadId,
  kind: DispatchInstructionKind,
  text: Schema.String,
  digest: Schema.String,
  account: Schema.String,
  machine: Schema.String,
  requestId: Schema.String,
  operator: Schema.String,
  confirm: Schema.String,
  givenAt: Schema.String,
});
export type DispatchInstruction = typeof DispatchInstruction.Type;

export const DispatchInstructionAck = Schema.Struct({
  id: Schema.String,
  outcome: Schema.Literals(["accepted", "declined"]),
  note: Schema.String,
  threadId: ThreadId,
  session: Schema.String,
  account: Schema.String,
  ackedAt: Schema.String,
});
export type DispatchInstructionAck = typeof DispatchInstructionAck.Type;

export const DispatchInstructionEntry = Schema.Struct({
  instruction: DispatchInstruction,
  state: Schema.Literals(["pending", "accepted", "declined"]),
  ack: Schema.NullOr(DispatchInstructionAck),
  verified: Schema.Boolean,
  problem: Schema.String,
});
export type DispatchInstructionEntry = typeof DispatchInstructionEntry.Type;

const instructionSlug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,63}$/));
const instructionRequestId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/),
);
const instructionText = Schema.String.check(
  Schema.makeFilter((text) => new TextEncoder().encode(text).byteLength <= 4096, {
    expected: "a string of at most 4096 UTF-8 bytes",
  }),
);

export const DispatchInstructionPreviewInput = Schema.Struct({
  slug: instructionSlug,
  threadId: ThreadId,
  kind: DispatchInstructionKind,
  text: instructionText,
});
export type DispatchInstructionPreviewInput = typeof DispatchInstructionPreviewInput.Type;

export const DispatchInstructionPreview = Schema.Struct({
  confirm: Schema.String,
  digest: Schema.String,
  account: Schema.String,
});
export type DispatchInstructionPreview = typeof DispatchInstructionPreview.Type;

export const DispatchInstructionGiveInput = Schema.Struct({
  ...DispatchInstructionPreviewInput.fields,
  requestId: instructionRequestId,
  confirm: TrimmedNonEmptyString,
});
export type DispatchInstructionGiveInput = typeof DispatchInstructionGiveInput.Type;

export const DispatchInstructionGiveResult = Schema.Struct({
  instruction: DispatchInstruction,
  duplicate: Schema.Boolean,
  delivery: Schema.Literals(["started", "queued", "steered", "restarted", "failed"]),
  deliveryMessage: Schema.NullOr(Schema.String),
});
export type DispatchInstructionGiveResult = typeof DispatchInstructionGiveResult.Type;

export const DispatchInstructionSubscribeInput = Schema.Struct({
  slug: instructionSlug,
  threadId: Schema.NullOr(ThreadId),
});
export type DispatchInstructionSubscribeInput = typeof DispatchInstructionSubscribeInput.Type;

export const DispatchInstructionList = Schema.Struct({
  slug: instructionSlug,
  entries: Schema.Array(DispatchInstructionEntry),
});
export type DispatchInstructionList = typeof DispatchInstructionList.Type;
