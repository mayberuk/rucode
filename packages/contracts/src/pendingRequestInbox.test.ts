import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  PENDING_PANEL_PATH,
  PendingInboxAlreadyAnsweredError,
  PendingInboxAnswer,
  PendingInboxAnswered,
  PendingInboxItem,
  PendingInboxList,
  PendingInboxNotAnswerableError,
  PendingInboxNotFoundError,
} from "./pendingRequestInbox.ts";

const answerCodec = Schema.toCodecJson(PendingInboxAnswer);
const decodeAnswer = Schema.decodeUnknownSync(answerCodec);
const encodeAnswer = Schema.encodeSync(answerCodec);
const decodeAnswered = Schema.decodeSync(PendingInboxAnswered);
const decodeUnknownAnswered = Schema.decodeUnknownSync(PendingInboxAnswered);
const decodeUnknownList = Schema.decodeUnknownSync(PendingInboxList);
const decodeAlreadyAnsweredError = Schema.decodeUnknownSync(PendingInboxAlreadyAnsweredError);
const decodeNotAnswerableError = Schema.decodeUnknownSync(PendingInboxNotAnswerableError);

describe("pending inbox answers", () => {
  it.each([
    { type: "answers", answers: { color: "blue", days: ["mon", "wed"] } },
    { type: "answers", answers: {} },
    { type: "decision", decision: "accept" },
    { type: "decision", decision: "decline" },
  ])("round-trips %j", (wire) => {
    const decoded = decodeAnswer(wire);
    expect(decoded).toEqual(wire);
    expect(encodeAnswer(decoded)).toEqual(wire);
  });

  it.each([
    { type: "decision", decision: "acceptAlways" },
    { type: "decision", decision: "acceptForSession" },
    { type: "decision", decision: "cancel" },
    { type: "decision", decision: "allow" },
    { type: "decision", decision: "" },
    { type: "decision", decision: null },
    { type: "decision", decision: 1 },
    { type: "decision" },
    { type: "answers" },
    { type: "answers", answers: null },
    { type: "answers", answers: ["blue"] },
    { type: "answers", answers: { color: 1 } },
    { type: "answers", answers: { days: ["mon", 1] } },
    { type: "answers", answers: { color: "blue" }, decision: "accept" },
    { type: "decision", decision: "accept", answers: { color: "blue" } },
    { type: "answers", answers: { color: "blue" }, decision: null },
    { type: "decision", decision: "accept", answers: null },
    { type: "other", answers: { color: "blue" } },
    { decision: "accept" },
    { answers: { color: "blue" } },
    {},
    null,
    undefined,
  ])("refuses %j", (wire) => {
    expect(() => decodeAnswer(wire)).toThrow();
  });

  it("decodes the exact success response", () => {
    expect(decodeAnswered({ outcome: "answered" })).toEqual({
      outcome: "answered",
    });
    expect(() => decodeUnknownAnswered({ outcome: "pending" })).toThrow();
  });
});

const identity = {
  threadId: "thread-1",
  requestId: "request-1",
  projectName: "RuCode",
  threadTitle: "Build the panel",
  createdAt: "2026-12-14T18:00:00.000Z",
};
const questionItem = {
  ...identity,
  answerable: true,
  prompt: {
    type: "questions",
    questions: [
      {
        id: "theme",
        header: "Theme",
        question: "Which theme?",
        multiSelect: false,
        options: [
          { label: "Dusk", value: "dusk", description: "Dark Ember" },
          { label: "Morning", value: "morning" },
        ],
      },
      {
        id: "days",
        header: "",
        question: "Which days?",
        multiSelect: true,
        options: [{ label: "Monday", value: "mon" }],
      },
    ],
  },
};
const approvalItem = {
  ...identity,
  answerable: false,
  prompt: {
    type: "approval",
    requestKind: "mcp-elicitation",
    prompt: "Allow this operation?",
    reason: null,
  },
};
const itemCodec = Schema.toCodecJson(PendingInboxItem);
const decodeItem = Schema.decodeUnknownSync(itemCodec);
const encodeItem = Schema.encodeSync(itemCodec);

describe("pending inbox items", () => {
  it("exports the panel route", () => {
    expect(PENDING_PANEL_PATH).toBe("/panel");
  });

  it.each([
    questionItem,
    {
      ...questionItem,
      answerable: false,
      prompt: {
        type: "questions",
        questions: [{ ...questionItem.prompt.questions[0]!, options: [] }],
      },
    },
    approvalItem,
    ...(["command", "file-read", "file-change", "permission"] as const).map((requestKind) => ({
      ...approvalItem,
      answerable: true,
      prompt: { ...approvalItem.prompt, requestKind, reason: "Needed to finish the task" },
    })),
  ])("round-trips %j", (wire) => {
    expect(encodeItem(decodeItem(wire))).toEqual(wire);
  });

  it.each([
    { ...questionItem, threadId: "" },
    { ...questionItem, requestId: " " },
    { ...questionItem, createdAt: "yesterday" },
    { ...questionItem, answerable: "true" },
    { ...questionItem, prompt: { type: "questions" } },
    { ...approvalItem, prompt: { type: "approval", requestKind: "command", prompt: "Allow?" } },
    { ...approvalItem, prompt: { ...approvalItem.prompt, requestKind: "user_input" } },
    { ...approvalItem, prompt: { ...approvalItem.prompt, type: "other" } },
  ])("refuses a malformed item %j", (wire) => {
    expect(() => decodeItem(wire)).toThrow();
  });

  it.each([{ items: [] }, { items: [questionItem, approvalItem] }])(
    "round-trips the list %j",
    (wire) => {
      const codec = Schema.toCodecJson(PendingInboxList);
      expect(Schema.encodeSync(codec)(Schema.decodeSync(codec)(wire))).toEqual(wire);
    },
  );

  it("refuses a list with no items field", () => {
    expect(() => decodeUnknownList({})).toThrow();
  });
});

describe("pending inbox errors", () => {
  it.each(["resolved", "expired", "cancelled"] as const)(
    "encodes 409 with the exact %s status",
    (status) => {
      const codec = Schema.toCodecJson(PendingInboxAlreadyAnsweredError);
      expect(Schema.resolveAnnotations(PendingInboxAlreadyAnsweredError)?.httpApiStatus).toBe(409);
      expect(
        Schema.encodeSync(codec)(
          new PendingInboxAlreadyAnsweredError({ code: "already_answered", status }),
        ),
      ).toEqual({ code: "already_answered", status });
    },
  );

  it("refuses pending as an already answered status", () => {
    expect(() =>
      decodeAlreadyAnsweredError({
        code: "already_answered",
        status: "pending",
      }),
    ).toThrow();
  });

  it("encodes 404 with the exact not found body", () => {
    const codec = Schema.toCodecJson(PendingInboxNotFoundError);
    expect(Schema.resolveAnnotations(PendingInboxNotFoundError)?.httpApiStatus).toBe(404);
    expect(Schema.encodeSync(codec)(new PendingInboxNotFoundError({ code: "not_found" }))).toEqual({
      code: "not_found",
    });
  });

  it.each(["typed_answer_needed", "not_resumable", "invalid_answer"] as const)(
    "encodes 422 with the exact %s reason",
    (reason) => {
      const codec = Schema.toCodecJson(PendingInboxNotAnswerableError);
      expect(Schema.resolveAnnotations(PendingInboxNotAnswerableError)?.httpApiStatus).toBe(422);
      expect(
        Schema.encodeSync(codec)(
          new PendingInboxNotAnswerableError({ code: "not_answerable", reason }),
        ),
      ).toEqual({ code: "not_answerable", reason });
    },
  );

  it("refuses an unknown not answerable reason", () => {
    expect(() =>
      decodeNotAnswerableError({
        code: "not_answerable",
        reason: "resolved",
      }),
    ).toThrow();
  });
});
