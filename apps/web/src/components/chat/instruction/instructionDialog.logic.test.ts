import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DispatchInstructionRpcError,
  type DispatchInstruction,
  type DispatchInstructionEntry,
  type DispatchInstructionGiveResult,
  type DispatchInstructionPreview,
} from "@t3tools/contracts/dispatchInstruction";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  canSendInstruction,
  draftProblem,
  entryForInstruction,
  giveInputFor,
  initialInstructionState,
  instructionCommandOutcome,
  instructionHistory,
  instructionStep,
  previewInputFor,
  type CommandOutcome,
  type InstructionDraft,
  type InstructionEvent,
  type InstructionState,
} from "./instructionDialog.logic";

const thread = ThreadId.make("thread:checkout:driver");
const requestId = "rq-0a1b2c3d";
const confirm = "give stop to thread:checkout:driver on checkout as biruk";

const preview: DispatchInstructionPreview = {
  confirm,
  digest: "sha256:abc",
  account: "biruk",
};

const instruction = (id: string, givenAt: string): DispatchInstruction => ({
  id,
  run: "checkout",
  threadId: thread,
  kind: "stop",
  text: "",
  digest: "sha256:abc",
  account: "biruk",
  machine: "devbox",
  requestId,
  operator: "rucode",
  confirm,
  givenAt,
});

const given = (
  delivery: DispatchInstructionGiveResult["delivery"],
  id = "ins-0123456789ab",
): DispatchInstructionGiveResult => ({
  instruction: instruction(id, "2026-12-12T10:00:00.000Z"),
  duplicate: false,
  delivery,
  deliveryMessage: null,
});

const entry = (id: string, givenAt: string): DispatchInstructionEntry => ({
  instruction: instruction(id, givenAt),
  state: "pending",
  ack: null,
  verified: true,
  problem: "",
});

const refusalError = (
  reason: DispatchInstructionRpcError["reason"],
  dpCode: string,
  dpReason: string,
) =>
  new DispatchInstructionRpcError({
    reason,
    dpCode,
    dpReason,
    message: `dp said ${dpCode}/${dpReason}`,
  });

const start = (draft: Partial<InstructionDraft> = {}): InstructionState => {
  const state = initialInstructionState({ requestId, slug: "checkout" });
  return { ...state, draft: { ...state.draft, ...draft } };
};

const run = (state: InstructionState, ...events: ReadonlyArray<InstructionEvent>) =>
  events.reduce(instructionStep, state);

const done = <A>(value: A): CommandOutcome<A> => ({ kind: "done", value });

const previewed = (draft: Partial<InstructionDraft> = {}) => {
  const state = start(draft);
  return run(
    state,
    { type: "reviewRequested" },
    { type: "previewSettled", draft: state.draft, outcome: done(preview) },
  );
};

describe("draftProblem", () => {
  it("accepts a stop with no text", () => {
    expect(draftProblem({ slug: "checkout", kind: "stop", text: "" })).toBeNull();
  });

  it.each(["", "Checkout", "-checkout", "check out", "a".repeat(65)])(
    "rejects the slug %j",
    (slug) => {
      expect(draftProblem({ slug, kind: "stop", text: "" })).toBe("slug");
    },
  );

  it("accepts a slug of 64 characters", () => {
    expect(draftProblem({ slug: "a".repeat(64), kind: "stop", text: "" })).toBeNull();
  });

  it.each(["", "   \n"])("requires text for a note, not %j", (text) => {
    expect(draftProblem({ slug: "checkout", kind: "note", text })).toBe("text-required");
  });

  it.each(["stop", "hold", "resume"] as const)("does not require text for %s", (kind) => {
    expect(draftProblem({ slug: "checkout", kind, text: "" })).toBeNull();
  });

  it("allows exactly 4096 bytes and refuses 4097", () => {
    expect(draftProblem({ slug: "checkout", kind: "note", text: "x".repeat(4096) })).toBeNull();
    expect(draftProblem({ slug: "checkout", kind: "note", text: "x".repeat(4097) })).toBe(
      "text-too-long",
    );
  });

  it("counts bytes, not characters", () => {
    expect(draftProblem({ slug: "checkout", kind: "note", text: "é".repeat(2048) })).toBeNull();
    expect(draftProblem({ slug: "checkout", kind: "note", text: "é".repeat(2049) })).toBe(
      "text-too-long",
    );
  });
});

describe("review", () => {
  it("starts the preview for a valid draft", () => {
    expect(run(start(), { type: "reviewRequested" }).tag).toBe("previewing");
  });

  it.each([
    { slug: "Not A Slug" },
    { kind: "note" as const, text: "" },
    { kind: "note" as const, text: "x".repeat(4097) },
  ])("stays in editing for the invalid draft %j", (draft) => {
    expect(run(start(draft), { type: "reviewRequested" }).tag).toBe("editing");
  });

  it("does not start a second preview while one is loading", () => {
    const loading = run(start(), { type: "reviewRequested" });
    expect(instructionStep(loading, { type: "reviewRequested" })).toBe(loading);
  });

  it("keeps the preview pending, with nothing to send, until it settles", () => {
    const loading = run(start(), { type: "reviewRequested" });
    expect(canSendInstruction(loading)).toBe(false);
    expect(giveInputFor(loading, thread)).toBeNull();
  });
});

describe("preview settling", () => {
  it("moves to confirming with the preview dp returned", () => {
    const state = previewed({ kind: "note", text: "check the tests" });
    expect(state).toMatchObject({ tag: "confirming", preview });
  });

  it("ignores a result that arrives after the person went back to editing", () => {
    const draft = start().draft;
    const state = run(
      start(),
      { type: "reviewRequested" },
      { type: "edited", patch: { text: "later" } },
      { type: "previewSettled", draft, outcome: done(preview) },
    );
    expect(state.tag).toBe("editing");
    expect(giveInputFor(state, thread)).toBeNull();
  });

  it("ignores a result for a draft that is no longer the one being reviewed", () => {
    const original = start().draft;
    const state = run(
      start(),
      { type: "reviewRequested" },
      { type: "edited", patch: { kind: "hold" } },
      { type: "reviewRequested" },
      { type: "previewSettled", draft: original, outcome: done(preview) },
    );
    expect(state.tag).toBe("previewing");
  });

  it("returns to editing with the refusal when dp refuses the preview", () => {
    const draft = start().draft;
    const refusal = { kind: "account_mismatch" as const, message: "no" };
    const state = run(
      start(),
      { type: "reviewRequested" },
      { type: "previewSettled", draft, outcome: { kind: "refused", refusal } },
    );
    expect(state).toMatchObject({ tag: "refused", refusal });
    expect(run(state, { type: "edited", patch: { text: "x" } }).tag).toBe("editing");
    expect(run(state, { type: "reviewRequested" }).tag).toBe("previewing");
  });

  it("lets the person retry when the preview could not be reached", () => {
    const draft = start().draft;
    const state = run(
      start(),
      { type: "reviewRequested" },
      { type: "previewSettled", draft, outcome: { kind: "unknown" } },
    );
    expect(state).toMatchObject({ tag: "editing", previewUnreachable: true });
    expect(run(state, { type: "reviewRequested" }).tag).toBe("previewing");
  });

  it.each(["dp-missing", "dp-incompatible"] as const)(
    "offers no send, review or edit once dp is %s",
    (kind) => {
      const draft = start().draft;
      const refusal = { kind, message: "install dispatch" };
      const state = run(
        start(),
        { type: "reviewRequested" },
        { type: "previewSettled", draft, outcome: { kind: "refused", refusal } },
      );
      expect(state).toMatchObject({ tag: "refused", refusal });
      expect(run(state, { type: "reviewRequested" })).toBe(state);
      expect(run(state, { type: "edited", patch: { text: "x" } })).toBe(state);
      expect(canSendInstruction(state)).toBe(false);
      expect(giveInputFor(state, thread)).toBeNull();
    },
  );
});

describe("sending what was reviewed", () => {
  it("passes back the confirmation, the text and the dialog's request id unchanged", () => {
    const text = "  stop after the migration \n\n";
    const state = previewed({ kind: "note", text });
    expect(giveInputFor(state, thread)).toEqual({
      slug: "checkout",
      threadId: thread,
      kind: "note",
      text,
      requestId,
      confirm,
    });
  });

  it("previews the same fields it later gives", () => {
    const draft = { slug: "checkout", kind: "hold" as const, text: "wait" };
    expect(previewInputFor(draft, thread)).toEqual({
      slug: "checkout",
      threadId: thread,
      kind: "hold",
      text: "wait",
    });
  });

  it.each([
    ["slug", { slug: "other" }],
    ["kind", { kind: "resume" as const }],
    ["text", { text: "changed" }],
  ])("discards the preview when the %s is edited", (_field, patch) => {
    const state = run(previewed(), { type: "edited", patch });
    expect(state.tag).toBe("editing");
    expect(canSendInstruction(state)).toBe(false);
    expect(giveInputFor(state, thread)).toBeNull();
    expect(run(state, { type: "sendRequested" })).toBe(state);
  });

  it("requires a fresh review before sending an edited draft", () => {
    const edited = run(previewed(), { type: "edited", patch: { text: "changed" } });
    const reviewing = run(edited, { type: "reviewRequested" });
    expect(reviewing.tag).toBe("previewing");
    expect(giveInputFor(reviewing, thread)).toBeNull();
  });

  it("moves to giving on send and ignores a second send while giving", () => {
    const giving = run(previewed(), { type: "sendRequested" });
    expect(giving.tag).toBe("giving");
    expect(instructionStep(giving, { type: "sendRequested" })).toBe(giving);
  });

  it("cannot send from editing", () => {
    expect(run(start(), { type: "sendRequested" }).tag).toBe("editing");
  });

  it("cannot edit while giving or after it was recorded", () => {
    const giving = run(previewed(), { type: "sendRequested" });
    expect(instructionStep(giving, { type: "edited", patch: { text: "x" } })).toBe(giving);
    const sent = instructionStep(giving, { type: "giveSettled", outcome: done(given("started")) });
    expect(instructionStep(sent, { type: "edited", patch: { text: "x" } })).toBe(sent);
  });
});

describe("give settling", () => {
  const giving = () => run(previewed(), { type: "sendRequested" });

  it("shows the recorded instruction and its delivery", () => {
    const result = given("steered");
    expect(instructionStep(giving(), { type: "giveSettled", outcome: done(result) })).toMatchObject(
      { tag: "sent", result, redeliverFailed: false },
    );
  });

  it("returns to editing without the preview when dp says the instruction changed", () => {
    const refusal = { kind: "operator_unconfirmed" as const, message: "changed" };
    const refused = instructionStep(giving(), {
      type: "giveSettled",
      outcome: { kind: "refused", refusal },
    });
    expect(refused).toMatchObject({ tag: "refused", refusal });
    expect(canSendInstruction(refused)).toBe(false);
    const editing = run(refused, { type: "edited", patch: { text: "again" } });
    expect(editing.tag).toBe("editing");
    expect(giveInputFor(editing, thread)).toBeNull();
  });

  it("reviews again after a refusal that can be fixed", () => {
    const refused = instructionStep(giving(), {
      type: "giveSettled",
      outcome: { kind: "refused", refusal: { kind: "operator_unconfirmed", message: "x" } },
    });
    expect(run(refused, { type: "reviewRequested" }).tag).toBe("previewing");
  });

  it("says the outcome is unknown, and a retry sends the same request id and confirmation", () => {
    const first = giveInputFor(previewed(), thread);
    const unknown = instructionStep(giving(), {
      type: "giveSettled",
      outcome: { kind: "unknown" },
    });
    expect(unknown.tag).toBe("unknown");
    expect(canSendInstruction(unknown)).toBe(true);
    expect(giveInputFor(unknown, thread)).toEqual(first);
    const retrying = run(unknown, { type: "sendRequested" });
    expect(retrying.tag).toBe("giving");
    expect(giveInputFor(unknown, thread)?.requestId).toBe(requestId);
  });

  it("keeps the same request id after a refusal and an edit", () => {
    const refused = instructionStep(giving(), {
      type: "giveSettled",
      outcome: { kind: "refused", refusal: { kind: "locked", message: "busy" } },
    });
    const state = run(
      refused,
      { type: "edited", patch: { text: "retry" } },
      { type: "reviewRequested" },
    );
    expect(state.requestId).toBe(requestId);
  });

  it("ignores a give result that arrives when nothing is being given", () => {
    const state = previewed();
    expect(instructionStep(state, { type: "giveSettled", outcome: done(given("started")) })).toBe(
      state,
    );
  });
});

describe("delivery that failed", () => {
  const recordedUndelivered = () =>
    run(
      previewed(),
      { type: "sendRequested" },
      { type: "giveSettled", outcome: done(given("failed")) },
    );

  it("offers Deliver again only when delivery failed", () => {
    expect(canSendInstruction(recordedUndelivered())).toBe(true);
    const delivered = run(
      previewed(),
      { type: "sendRequested" },
      { type: "giveSettled", outcome: done(given("queued")) },
    );
    expect(canSendInstruction(delivered)).toBe(false);
    expect(run(delivered, { type: "sendRequested" })).toBe(delivered);
  });

  it("repeats the give with the same request id and confirmation", () => {
    const first = giveInputFor(previewed(), thread);
    const state = recordedUndelivered();
    expect(giveInputFor(state, thread)).toEqual(first);
    expect(run(state, { type: "sendRequested" }).tag).toBe("giving");
  });

  it("shows the new delivery once the repeat settles", () => {
    const result = { ...given("started"), duplicate: true };
    const state = run(
      recordedUndelivered(),
      { type: "sendRequested" },
      { type: "giveSettled", outcome: done(result) },
    );
    expect(state).toMatchObject({ tag: "sent", result, redeliverFailed: false });
  });

  it.each([
    ["unknown", { kind: "unknown" } as const],
    ["refused", { kind: "refused", refusal: { kind: "locked", message: "busy" } } as const],
  ])("stays on the recorded instruction when the repeat is %s", (_name, outcome) => {
    const before = recordedUndelivered();
    const state = run(before, { type: "sendRequested" }, { type: "giveSettled", outcome });
    expect(state).toMatchObject({
      tag: "sent",
      result: given("failed"),
      redeliverFailed: true,
    });
    expect(canSendInstruction(state)).toBe(true);
  });
});

describe("instructionCommandOutcome", () => {
  it("is done with the value on success", () => {
    expect(instructionCommandOutcome(AsyncResult.success(preview))).toEqual({
      kind: "done",
      value: preview,
    });
  });

  it.each([
    ["refused", "operator_unconfirmed", "confirm_mismatch", "operator_unconfirmed"],
    ["refused", "instruction_refused", "account_mismatch", "account_mismatch"],
    ["refused", "instruction_refused", "thread_not_driver", "thread_not_driver"],
    ["refused", "instruction_refused", "run_unknown", "run_unknown"],
    ["refused", "instruction_refused", "text_required", "text_required"],
    ["refused", "instruction_refused", "request_id_reused", "request_id_reused"],
    ["operator-unbound", "actor_unbound", "", "actor_unbound"],
    ["locked", "locked", "ledger_busy", "locked"],
    ["dp-incompatible", "unknown_command", "", "dp-incompatible"],
    ["dp-missing", "", "", "dp-missing"],
    ["failed", "", "", "other"],
    ["refused", "instruction_refused", "a_reason_from_a_newer_dp", "other"],
  ] as const)("maps %s %s %s to the refusal %s", (reason, dpCode, dpReason, kind) => {
    const error = refusalError(reason, dpCode, dpReason);
    expect(instructionCommandOutcome(AsyncResult.fail(error))).toEqual({
      kind: "refused",
      refusal: { kind, message: error.message },
    });
  });

  it("treats a missing scope as a refusal the server answered", () => {
    const error = new EnvironmentAuthorizationError({
      message: "Needs the operate scope.",
      requiredScope: "orchestration:operate",
    });
    expect(instructionCommandOutcome(AsyncResult.fail(error))).toEqual({
      kind: "refused",
      refusal: { kind: "other", message: "Needs the operate scope." },
    });
  });

  it("is unknown when the request was interrupted", () => {
    expect(instructionCommandOutcome(AsyncResult.failure(Cause.interrupt()))).toEqual({
      kind: "unknown",
    });
  });

  it("is unknown when the transport failed", () => {
    expect(instructionCommandOutcome(AsyncResult.fail(new Error("socket closed")))).toEqual({
      kind: "unknown",
    });
  });

  it("is unknown on a defect", () => {
    expect(instructionCommandOutcome(AsyncResult.failure(Cause.die(new Error("boom"))))).toEqual({
      kind: "unknown",
    });
  });
});

describe("instruction lists", () => {
  const entries = [
    entry("ins-000000000001", "2026-12-12T09:00:00.000Z"),
    entry("ins-000000000002", "2026-12-12T11:00:00.000Z"),
    entry("ins-000000000003", "2026-12-12T10:00:00.000Z"),
  ];

  it("finds this instruction by id, or nothing while the list has not caught up", () => {
    expect(entryForInstruction(entries, "ins-000000000003")).toBe(entries[2]);
    expect(entryForInstruction(entries, "ins-ffffffffffff")).toBeNull();
    expect(entryForInstruction([], "ins-000000000003")).toBeNull();
  });

  it("lists the newest first", () => {
    expect(instructionHistory(entries, null).map((item) => item.instruction.id)).toEqual([
      "ins-000000000002",
      "ins-000000000003",
      "ins-000000000001",
    ]);
  });

  it("leaves out the instruction the dialog already shows", () => {
    expect(
      instructionHistory(entries, "ins-000000000002").map((item) => item.instruction.id),
    ).toEqual(["ins-000000000003", "ins-000000000001"]);
  });

  it("keeps the five newest of a longer list", () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      entry(`ins-00000000000${index}`, `2026-12-12T0${index}:00:00.000Z`),
    );
    expect(instructionHistory(many, null).map((item) => item.instruction.id)).toEqual([
      "ins-000000000006",
      "ins-000000000005",
      "ins-000000000004",
      "ins-000000000003",
      "ins-000000000002",
    ]);
  });

  it("is empty when there is no instruction yet", () => {
    expect(instructionHistory([], null)).toEqual([]);
  });
});
