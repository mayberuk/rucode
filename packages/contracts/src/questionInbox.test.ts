import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  InstalledCopy,
  QuestionInboxItem,
  QuestionInboxState,
  ReadyOlderResult,
  ReadyToTryItem,
} from "./questionInbox.ts";

const at = "2026-12-26T09:00:00.000Z";
const option = { key: "yes", label: "Ship it" };
const thread = { threadId: "thread-1", title: "Fix the build" };
const earlier = { quote: "Yes, do that.", threadId: "thread-1", messageId: "message-1", at };
const copy = { place: "server", item: "RuCode", version: "1.2.3", checked: true };
const question = {
  id: "0123456789ab-1",
  source: "question",
  question: "Ship it?",
  initiative: null,
  options: [option],
  protected: false,
  estimateUsd: null,
  raisedAt: at,
  endsAt: null,
  parkedAt: null,
  threads: [thread],
  threadCount: 1,
  earlier: null,
  changed: null,
  wouldPick: null,
  pending: null,
  progress: null,
};
const ready = {
  threadId: "thread-1",
  threadTitle: "Fix the build",
  source: "report",
  failed: false,
  what: null,
  how: null,
  link: null,
  installedOn: [copy],
  reportedAt: at,
  doneAt: null,
  agedOutAt: null,
  settled: false,
};
const state = {
  status: "ok",
  asOf: at,
  chiefThreadId: null,
  questions: [],
  questionTotal: 0,
  parked: [],
  notCounted: { coordinator: 0, agents: 0 },
  ready: [],
  olderTotal: 0,
  lastRefusal: null,
};

const readyCodec = Schema.toCodecJson(ReadyToTryItem);
const decodeReady = Schema.decodeSync(readyCodec);
const encodeReady = Schema.encodeSync(readyCodec);

const questionCodec = Schema.toCodecJson(QuestionInboxItem);
const decodeQuestion = Schema.decodeUnknownOption(questionCodec);
const decodeReadyOption = Schema.decodeUnknownOption(readyCodec);
const decodeCopy = Schema.decodeUnknownOption(Schema.toCodecJson(InstalledCopy));
const decodeState = Schema.decodeUnknownOption(Schema.toCodecJson(QuestionInboxState));
const decodeOlder = Schema.decodeUnknownOption(Schema.toCodecJson(ReadyOlderResult));

const text = (length: number) => "a".repeat(length);
const many = <A>(value: A, length: number) => Array.from({ length }, () => value);

describe("InstalledCopy", () => {
  it.each([copy, { place: "laptop", item: "dispatch", version: null, checked: false }])(
    "keeps $item on $place with checked $checked through the wire",
    (installed) => {
      const sent = encodeReady(decodeReady({ ...ready, installedOn: [installed] }));

      expect(decodeReady(sent).installedOn).toStrictEqual([installed]);
    },
  );
});

it.each([{}, { picture: "/api/assets/billing-preview.png" }])(
  "round-trips a ready entry with picture fields %j",
  (fields) => {
    const item = { ...ready, ...fields };
    const decoded = decodeReady(item);
    expect(decoded).toStrictEqual(item);
    expect(encodeReady(decoded)).toStrictEqual(item);
  },
);

describe("question inbox decision", () => {
  it.each([
    { name: "an older question", fields: {} },
    { name: "a linked decision", fields: { decision: { dir: "/repo", id: "decision-1" } } },
  ])("round-trips $name", ({ fields }) => {
    const input = { ...question, ...fields };
    const decoded = Schema.decodeSync(questionCodec)(input);

    expect(decoded).toStrictEqual(input);
    expect(Schema.encodeSync(questionCodec)(decoded)).toStrictEqual(input);
  });

  it.each([
    ["no directory", { id: "decision-1" }],
    ["no id", { dir: "/repo" }],
    ["a null value", null],
  ])("refuses a decision with %s", (_name, decision) => {
    expect(decodeQuestion({ ...question, decision })._tag).toBe("None");
  });
});

describe("question inbox limits", () => {
  it.each<[string, (value: unknown) => { _tag: string }, number, (length: number) => unknown]>([
    ["question", decodeQuestion, 2000, (n) => ({ ...question, question: text(n) })],
    [
      "option label",
      decodeQuestion,
      120,
      (n) => ({ ...question, options: [{ ...option, label: text(n) }] }),
    ],
    [
      "pending label",
      decodeQuestion,
      120,
      (n) => ({ ...question, pending: { label: text(n), until: at } }),
    ],
    [
      "progress label",
      decodeQuestion,
      120,
      (n) => ({ ...question, progress: { status: "failed", label: text(n), detail: null } }),
    ],
    [
      "earlier quote",
      decodeQuestion,
      1000,
      (n) => ({ ...question, earlier: { ...earlier, quote: text(n) } }),
    ],
    ["what", decodeReadyOption, 120, (n) => ({ ...ready, what: text(n) })],
    ["how", decodeReadyOption, 280, (n) => ({ ...ready, how: text(n) })],
    ["name", decodeReadyOption, 60, (n) => ({ ...ready, name: text(n) })],
    ["firstStep", decodeReadyOption, 120, (n) => ({ ...ready, firstStep: text(n) })],
    ["link", decodeReadyOption, 2048, (n) => ({ ...ready, link: text(n) })],
    ["picture", decodeReadyOption, 2048, (n) => ({ ...ready, picture: text(n) })],
    ["place", decodeCopy, 60, (n) => ({ ...copy, place: text(n) })],
    ["item", decodeCopy, 60, (n) => ({ ...copy, item: text(n) })],
    ["version", decodeCopy, 40, (n) => ({ ...copy, version: text(n) })],
    ["options", decodeQuestion, 8, (n) => ({ ...question, options: many(option, n) })],
    ["threads", decodeQuestion, 20, (n) => ({ ...question, threads: many(thread, n) })],
    ["installedOn", decodeReadyOption, 8, (n) => ({ ...ready, installedOn: many(copy, n) })],
    ["questions", decodeState, 200, (n) => ({ ...state, questions: many(question, n) })],
    ["parked", decodeState, 50, (n) => ({ ...state, parked: many(question, n) })],
    ["ready", decodeState, 100, (n) => ({ ...state, ready: many(ready, n) })],
  ])("allows %s up to its limit and no further", (_name, decode, limit, build) => {
    expect(decode(build(limit))._tag).toBe("Some");
    expect(decode(build(limit + 1))._tag).toBe("None");
  });

  it("does not limit the older list", () => {
    expect(decodeOlder({ items: many(ready, 101) })._tag).toBe("Some");
  });
});
