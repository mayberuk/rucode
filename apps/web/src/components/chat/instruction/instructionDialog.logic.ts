import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DispatchInstructionFailure,
  type DispatchInstructionEntry,
  type DispatchInstructionGiveInput,
  type DispatchInstructionGiveResult,
  type DispatchInstructionKind,
  type DispatchInstructionPreview,
  type DispatchInstructionPreviewInput,
} from "@t3tools/contracts/dispatchInstruction";
import * as Schema from "effect/Schema";

import { randomUUID } from "~/lib/utils";

export const INSTRUCTION_TEXT_MAX_BYTES = 4096;
const INSTRUCTION_HISTORY_LIMIT = 5;

export const INSTRUCTION_KINDS = ["stop", "hold", "resume", "note"] as const;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const isInstructionSlug = (slug: string) => SLUG_PATTERN.test(slug);

export const instructionTextBytes = (text: string) => new TextEncoder().encode(text).byteLength;

export interface InstructionDraft {
  readonly slug: string;
  readonly kind: DispatchInstructionKind;
  readonly text: string;
}

export type DraftProblem = "slug" | "text-required" | "text-too-long";

export function draftProblem(draft: InstructionDraft): DraftProblem | null {
  if (!isInstructionSlug(draft.slug)) return "slug";
  if (instructionTextBytes(draft.text) > INSTRUCTION_TEXT_MAX_BYTES) return "text-too-long";
  if (draft.kind === "note" && draft.text.trim() === "") return "text-required";
  return null;
}

const sameDraft = (a: InstructionDraft, b: InstructionDraft) =>
  a.slug === b.slug && a.kind === b.kind && a.text === b.text;

export type RefusalKind =
  | "operator_unconfirmed"
  | "account_mismatch"
  | "thread_not_driver"
  | "run_unknown"
  | "text_required"
  | "request_id_reused"
  | "actor_unbound"
  | "locked"
  | "dp-missing"
  | "dp-incompatible"
  | "other";

export interface InstructionRefusal {
  readonly kind: RefusalKind;
  readonly message: string;
}

const NAMED_REFUSALS: ReadonlySet<string> = new Set<RefusalKind>([
  "operator_unconfirmed",
  "account_mismatch",
  "thread_not_driver",
  "run_unknown",
  "text_required",
  "request_id_reused",
  "actor_unbound",
  "locked",
]);

const isNamedRefusal = (slug: string): slug is RefusalKind => NAMED_REFUSALS.has(slug);

const isServerRefusal = Schema.is(DispatchInstructionFailure);

function refusalFrom(error: DispatchInstructionFailure): InstructionRefusal {
  const { message } = error;
  if (error._tag === "DispatchInstructionRpcError") {
    if (error.reason === "dp-missing" || error.reason === "dp-incompatible") {
      return { kind: error.reason, message };
    }
    if (error.reason === "operator-unbound") return { kind: "actor_unbound", message };
    if (error.reason === "locked") return { kind: "locked", message };
    for (const slug of [error.dpReason, error.dpCode]) {
      if (isNamedRefusal(slug)) return { kind: slug, message };
    }
  }
  return { kind: "other", message };
}

/** Dispatch cannot take instructions at all, so retrying or editing will not help. */
export const refusalBlocksSending = (refusal: InstructionRefusal) =>
  refusal.kind === "dp-missing" || refusal.kind === "dp-incompatible";

export type CommandOutcome<A> =
  | { readonly kind: "done"; readonly value: A }
  | { readonly kind: "refused"; readonly refusal: InstructionRefusal }
  | { readonly kind: "unknown" };

/**
 * A refusal means the server answered and recorded nothing. Anything else (a dropped socket,
 * an interrupt, a defect) may have reached dp, so its outcome is unknown.
 */
export function instructionCommandOutcome<A>(
  result: AtomCommandResult<A, unknown>,
): CommandOutcome<A> {
  if (result._tag === "Success") return { kind: "done", value: result.value };
  if (isAtomCommandInterrupted(result)) return { kind: "unknown" };
  const error = squashAtomCommandFailure(result);
  return isServerRefusal(error)
    ? { kind: "refused", refusal: refusalFrom(error) }
    : { kind: "unknown" };
}

export type InstructionState = {
  readonly requestId: string;
  readonly draft: InstructionDraft;
} & (
  | { readonly tag: "editing"; readonly previewUnreachable: boolean }
  | { readonly tag: "previewing" }
  | { readonly tag: "confirming"; readonly preview: DispatchInstructionPreview }
  | {
      readonly tag: "giving";
      readonly preview: DispatchInstructionPreview;
      readonly previous: DispatchInstructionGiveResult | null;
    }
  | {
      readonly tag: "sent";
      readonly preview: DispatchInstructionPreview;
      readonly result: DispatchInstructionGiveResult;
      readonly redeliverFailed: boolean;
    }
  | { readonly tag: "refused"; readonly refusal: InstructionRefusal }
  | { readonly tag: "unknown"; readonly preview: DispatchInstructionPreview }
);

export type InstructionEvent =
  | { readonly type: "edited"; readonly patch: Partial<InstructionDraft> }
  | { readonly type: "reviewRequested" }
  | {
      readonly type: "previewSettled";
      readonly draft: InstructionDraft;
      readonly outcome: CommandOutcome<DispatchInstructionPreview>;
    }
  | { readonly type: "sendRequested" }
  | {
      readonly type: "giveSettled";
      readonly outcome: CommandOutcome<DispatchInstructionGiveResult>;
    };

export function initialInstructionState(input: {
  readonly requestId: string;
  readonly slug: string;
}): InstructionState {
  return {
    tag: "editing",
    requestId: input.requestId,
    draft: { slug: input.slug, kind: "stop", text: "" },
    previewUnreachable: false,
  };
}

const canReview = (state: InstructionState) =>
  (state.tag === "editing" || (state.tag === "refused" && !refusalBlocksSending(state.refusal))) &&
  draftProblem(state.draft) === null;

export function canSendInstruction(state: InstructionState): boolean {
  return (
    state.tag === "confirming" ||
    state.tag === "unknown" ||
    (state.tag === "sent" && state.result.delivery === "failed")
  );
}

/** What the next send carries: the confirmation as the person saw it, and the dialog's request id. */
export function giveInputFor(
  state: InstructionState,
  threadId: ThreadId,
): DispatchInstructionGiveInput | null {
  if (!canSendInstruction(state) || !("preview" in state)) return null;
  return {
    ...previewInputFor(state.draft, threadId),
    requestId: state.requestId,
    confirm: state.preview.confirm,
  };
}

export function previewInputFor(
  draft: InstructionDraft,
  threadId: ThreadId,
): DispatchInstructionPreviewInput {
  return { slug: draft.slug, threadId, kind: draft.kind, text: draft.text };
}

export function instructionStep(
  state: InstructionState,
  event: InstructionEvent,
): InstructionState {
  const { requestId, draft } = state;
  switch (event.type) {
    case "edited": {
      if (state.tag === "refused" && refusalBlocksSending(state.refusal)) return state;
      if (state.tag === "giving" || state.tag === "sent") return state;
      return {
        tag: "editing",
        requestId,
        draft: { ...draft, ...event.patch },
        previewUnreachable: false,
      };
    }
    case "reviewRequested":
      return canReview(state) ? { tag: "previewing", requestId, draft } : state;
    case "previewSettled": {
      if (state.tag !== "previewing" || !sameDraft(state.draft, event.draft)) return state;
      const { outcome } = event;
      switch (outcome.kind) {
        case "done":
          return { tag: "confirming", requestId, draft, preview: outcome.value };
        case "refused":
          return { tag: "refused", requestId, draft, refusal: outcome.refusal };
        case "unknown":
          return { tag: "editing", requestId, draft, previewUnreachable: true };
      }
    }
    case "sendRequested": {
      if (!canSendInstruction(state) || !("preview" in state)) return state;
      return {
        tag: "giving",
        requestId,
        draft,
        preview: state.preview,
        previous: state.tag === "sent" ? state.result : null,
      };
    }
    case "giveSettled": {
      if (state.tag !== "giving") return state;
      const { preview, previous } = state;
      const { outcome } = event;
      switch (outcome.kind) {
        case "done":
          return {
            tag: "sent",
            requestId,
            draft,
            preview,
            result: outcome.value,
            redeliverFailed: false,
          };
        case "refused":
          return previous === null
            ? { tag: "refused", requestId, draft, refusal: outcome.refusal }
            : { tag: "sent", requestId, draft, preview, result: previous, redeliverFailed: true };
        case "unknown":
          return previous === null
            ? { tag: "unknown", requestId, draft, preview }
            : { tag: "sent", requestId, draft, preview, result: previous, redeliverFailed: true };
      }
    }
  }
}

/** This instruction's row in the run's list, or null while the subscription has not caught up. */
export function entryForInstruction(
  entries: ReadonlyArray<DispatchInstructionEntry>,
  id: string,
): DispatchInstructionEntry | null {
  return entries.find((entry) => entry.instruction.id === id) ?? null;
}

/** Newest first, without the instruction the dialog is already showing. */
export function instructionHistory(
  entries: ReadonlyArray<DispatchInstructionEntry>,
  excludeId: string | null,
): ReadonlyArray<DispatchInstructionEntry> {
  return entries
    .filter((entry) => entry.instruction.id !== excludeId)
    .toSorted((a, b) => (a.instruction.givenAt < b.instruction.givenAt ? 1 : -1))
    .slice(0, INSTRUCTION_HISTORY_LIMIT);
}

export function newInstructionRequestId(): string {
  return `rq-${randomUUID()}`;
}
