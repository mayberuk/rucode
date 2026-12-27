import { describe, expect, it } from "vite-plus/test";
import {
  ThreadId,
  type DispatchFixLoop,
  type DispatchFixTry,
  type QuestionInboxItem,
  type QuestionInboxState,
} from "@t3tools/contracts";

import {
  faultSentence,
  fixLoopMinutes,
  fixLoopView,
  fixTryMinutes,
} from "@t3tools/client-runtime/state/fix-loop";

const driverId = ThreadId.make("driver");
const askedAt = "2026-11-21T09:14:00Z";
const decision = { dir: "/repo", id: "fix-decision" };
const attempt: DispatchFixTry = {
  number: 1,
  state: "fixing",
  startedAt: "2026-11-21T09:10:45Z",
  endedAt: null,
};
const loop: DispatchFixLoop = {
  state: "asked",
  step: 3,
  stepsTotal: 7,
  title: "Search page",
  faults: [
    {
      taskId: "results",
      task: "Results",
      text: "Results repeat",
      tries: [{ ...attempt, number: 6 }],
    },
    { taskId: "filters", task: "Filters", text: "Filters reset", tries: [attempt] },
  ],
  startedAt: "2026-11-21T09:10:15Z",
  endedAt: null,
  gateFailedAt: null,
  asked: { at: askedAt, decision, answer: null },
};
const question: QuestionInboxItem = {
  id: "question-1",
  source: "question",
  decision,
  question: "Try again?",
  initiative: null,
  options: [{ key: "try-again", label: "Try again" }],
  protected: false,
  estimateUsd: null,
  raisedAt: askedAt,
  endsAt: null,
  parkedAt: null,
  threads: [{ threadId: driverId, title: "Build Search page" }],
  threadCount: 1,
  earlier: null,
  changed: null,
  wouldPick: null,
  pending: null,
  progress: null,
};

function inbox(...questions: ReadonlyArray<QuestionInboxItem>): QuestionInboxState {
  return {
    status: "ok",
    asOf: "2026-11-21T09:16:00Z",
    chiefThreadId: null,
    questions,
    questionTotal: questions.length,
    parked: [],
    notCounted: { coordinator: 0, agents: 0 },
    ready: [],
    olderTotal: 0,
    lastRefusal: null,
  };
}

describe("fixLoopView", () => {
  it.each([
    { state: "working", gateFailedAt: null, moment: "working" },
    { state: "stopped", gateFailedAt: null, moment: "stopped" },
    { state: "taken-over", gateFailedAt: null, moment: "taken-over" },
    { state: "fixed", gateFailedAt: null, moment: "fixed" },
    { state: "fixed", gateFailedAt: "2026-11-21T09:25:00Z", moment: "gate-failed" },
    { state: "working", gateFailedAt: "2026-11-21T09:25:00Z", moment: "working" },
  ] as const)("shows $moment for a $state loop with gate failure $gateFailedAt", (fields) => {
    const { moment, ...state } = fields;
    const current = { ...loop, ...state };
    expect(fixLoopView(current, driverId, inbox(question))).toStrictEqual({
      moment,
      loop: current,
      triesUsed: 6,
      question: null,
      withAgent: false,
      personPicked: null,
    });
  });

  it.each(["question", "call"] as const)("joins a %s by decision across threads", (source) => {
    const matching: QuestionInboxItem = {
      ...question,
      source,
      threads: [{ threadId: ThreadId.make("coordinator"), title: "Coordinator" }],
    };
    const unrelated = {
      ...question,
      id: "newer-unrelated",
      decision: { ...decision, id: "other" },
      raisedAt: "2026-11-21T09:15:00Z",
    };
    expect(fixLoopView(loop, driverId, inbox(unrelated, matching))).toStrictEqual({
      moment: "needs-you",
      loop,
      triesUsed: 6,
      question: matching,
      withAgent: false,
      personPicked: null,
    });
  });

  it.each([
    { list: "parked", state: { ...inbox(), parked: [{ ...question, parkedAt: askedAt }] } },
    { list: "open", state: inbox({ ...question, parkedAt: askedAt }) },
  ])("keeps a question past its deadline answerable in the $list list", ({ state }) => {
    expect(fixLoopView(loop, driverId, state)).toMatchObject({
      moment: "needs-you",
      withAgent: false,
      question: { id: question.id },
    });
  });

  it("says nobody else holds a fix that raised no question", () => {
    const unraised = { ...loop, asked: { ...loop.asked!, decision: null } };
    expect(fixLoopView(unraised, driverId, inbox())).toMatchObject({
      moment: "asked",
      withAgent: false,
    });
  });

  it("joins a recorded question passed to the person when the loop asked", () => {
    const passed = { ...question, raisedAt: "2026-11-21T09:12:00Z", passedAt: askedAt };
    expect(fixLoopView(loop, driverId, inbox(passed))).toMatchObject({
      moment: "needs-you",
      question: passed,
    });
  });

  it.each([
    {
      name: "a newer recorded question for another decision",
      source: "question",
      decision: { ...decision, id: "other" },
    },
    {
      name: "a newer coordinator card for another decision",
      source: "call",
      decision: { ...decision, id: "other" },
    },
    {
      name: "the same decision id in another folder",
      source: "question",
      decision: { ...decision, dir: "/another-repo" },
    },
    { name: "a newer coordinator card without a decision", source: "call" },
    { name: "a newer recorded question without a decision", source: "question" },
  ] as const)("leaves the card asked for $name on the driver thread", ({ source, ...row }) => {
    const { decision: _decision, ...withoutDecision } = question;
    const unrelated = {
      ...withoutDecision,
      source,
      raisedAt: "2026-11-21T09:15:00Z",
      ...("decision" in row ? { decision: row.decision } : {}),
    };
    expect(fixLoopView(loop, driverId, inbox(unrelated))).toMatchObject({
      moment: "asked",
      question: null,
    });
  });

  it.each([
    {
      name: "an older question for the same decision",
      withAgent: true,
      state: inbox({ ...question, raisedAt: "2026-11-21T09:13:59Z" }),
    },
    { name: "the list is loading", withAgent: false, state: undefined },
    { name: "the server has no inbox", withAgent: false, state: null },
    { name: "the inbox is empty", withAgent: true, state: inbox() },
    {
      name: "there has been no successful read",
      withAgent: false,
      state: { ...inbox(question), asOf: null },
    },
    {
      name: "the request failed with cached questions",
      withAgent: false,
      state: { ...inbox(question), status: "failed" },
    },
    {
      name: "dispatch is missing with cached questions",
      withAgent: false,
      state: { ...inbox(question), status: "dp-missing" },
    },
    {
      name: "dispatch is too old with cached questions",
      withAgent: false,
      state: { ...inbox(question), status: "dp-too-old" },
    },
  ] as const)("shows asked with no question when $name", ({ state, withAgent }) => {
    expect(fixLoopView(loop, driverId, state)).toStrictEqual({
      moment: "asked",
      loop,
      triesUsed: 6,
      question: null,
      withAgent,
      personPicked: null,
    });
  });

  it.each([
    { name: "without an ask record", asked: null },
    { name: "without a decision reference", asked: { at: askedAt, decision: null, answer: null } },
  ])("leaves a loop $name asked and keeps the standalone inbox card", ({ asked }) => {
    const withoutDecision = { ...loop, asked };
    const { decision: _decision, ...standalone } = question;
    const state = inbox(standalone);
    expect(fixLoopView(withoutDecision, driverId, state)).toStrictEqual({
      moment: "asked",
      loop: withoutDecision,
      triesUsed: 6,
      question: null,
      withAgent: false,
      personPicked: null,
    });
    expect(state.questions).toStrictEqual([standalone]);
  });

  it.each([
    { name: "can still be undone", given: { pending: { label: "Try once more", until: askedAt } } },
    {
      name: "is being recorded",
      given: { progress: { status: "recording", label: "Try once more", detail: null } },
    },
  ] as const)("shows the answer as picked while it $name", ({ given }) => {
    const item = {
      ...question,
      options: [{ key: "try-again", label: "Try once more" }],
      ...given,
    };
    expect(fixLoopView(loop, driverId, inbox(item))).toMatchObject({
      moment: "asked",
      question: null,
      personPicked: "try-again",
    });
  });

  it("still waits for the person when recording the answer failed", () => {
    const item = {
      ...question,
      progress: { status: "failed", label: "Try once more", detail: null },
    } as const;
    expect(fixLoopView(loop, driverId, inbox(item))).toMatchObject({
      moment: "needs-you",
      personPicked: null,
    });
  });

  it("keeps the answer once dispatch has it, whatever the list still says", () => {
    const answered: DispatchFixLoop = {
      ...loop,
      asked: {
        at: askedAt,
        decision,
        answer: { choice: "try-again", byPerson: true, at: "2026-11-21T09:15:00Z" },
      },
    };
    expect(fixLoopView(answered, driverId, inbox(question))).toMatchObject({
      moment: "asked",
      question: null,
      personPicked: "try-again",
    });
  });

  it.each([
    { state: "working", byPerson: true, picked: "try-again" },
    { state: "fixed", byPerson: true, picked: "try-again" },
    { state: "working", byPerson: false, picked: null },
  ] as const)(
    "shows the answer byPerson=$byPerson after the loop is $state",
    ({ state, byPerson, picked }) => {
      const resumed: DispatchFixLoop = {
        ...loop,
        state,
        asked: {
          at: askedAt,
          decision,
          answer: { choice: "try-again", byPerson, at: "2026-11-21T09:15:00Z" },
        },
      };
      expect(fixLoopView(resumed, driverId, undefined)).toStrictEqual({
        moment: state,
        loop: resumed,
        triesUsed: 6,
        question: null,
        withAgent: false,
        personPicked: picked,
      });
    },
  );

  it("shows zero tries before any start", () => {
    const starting = { ...loop, state: "working", asked: null, faults: [] } as const;
    expect(fixLoopView(starting, driverId, undefined)).toStrictEqual({
      moment: "working",
      loop: starting,
      triesUsed: 0,
      question: null,
      withAgent: false,
      personPicked: null,
    });
  });
});

describe("faultSentence", () => {
  // dp cuts a fault at 200 bytes, in the middle of a word.
  const cut = (text: string) => text.slice(0, 200);
  const long = "and it happens on every page that lists more than one screen of orders ".repeat(3);

  it.each([
    ["Total missing: The total is missing.", "The total is missing."],
    ["Drops `wrap: true`: up.sh deletes the choice.", "up.sh deletes the choice."],
    ["Total missing: refunds of zero", "Total missing: refunds of zero"],
    ["Missing: the total of an order: The total is missing.", "The total is missing."],
    ["The watcher misses a rename", "The watcher misses a rename"],
    [
      cut(`Total missing: The total is missing. It is lost first, ${long}`),
      "The total is missing.",
    ],
    [cut(`Total missing: The total is missing ${long}`), "Total missing"],
  ])("gives the sentence of %j", (text, sentence) => {
    expect(faultSentence(text)).toBe(sentence);
  });

  it("marks a title that was cut", () => {
    expect(faultSentence(cut(long))).toBe(`${cut(long).trimEnd()}…`);
  });
});

describe("fix loop minutes", () => {
  it.each([
    {
      name: "while running",
      end: null,
      now: "2026-11-21T09:15:31Z",
      tryMinutes: 4,
      loopMinutes: 5,
    },
    {
      name: "at a whole minute",
      end: null,
      now: "2026-11-21T09:11:45Z",
      tryMinutes: 1,
      loopMinutes: 1,
    },
    {
      name: "after settlement",
      end: "2026-11-21T09:12:22Z",
      now: "2026-11-21T09:45:00Z",
      tryMinutes: 1,
      loopMinutes: 2,
    },
    {
      name: "with a clock behind the server",
      end: null,
      now: "2026-11-21T09:10:00Z",
      tryMinutes: 0,
      loopMinutes: 0,
    },
    {
      name: "with an unreadable end time",
      end: "unreadable",
      now: "2026-11-21T09:45:00Z",
      tryMinutes: 0,
      loopMinutes: 0,
    },
  ])("counts elapsed whole minutes $name", ({ end, now, tryMinutes, loopMinutes }) => {
    expect(fixTryMinutes({ ...attempt, endedAt: end }, Date.parse(now))).toBe(tryMinutes);
    expect(fixLoopMinutes({ ...loop, endedAt: end }, Date.parse(now))).toBe(loopMinutes);
  });
});
