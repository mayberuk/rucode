import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type QuestionInboxItem,
  type QuestionInboxState,
  type ReadyToTryItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { combineQuestionInboxes, olderAfterRead, undoSecondsLeft } from "./questionInboxView.ts";

const home = EnvironmentId.make("home");
const work = EnvironmentId.make("work");

const question = (
  id: string,
  raisedAt: string,
  extra: Partial<QuestionInboxItem> = {},
): QuestionInboxItem => ({
  id,
  source: "question",
  question: `Question ${id}`,
  initiative: null,
  options: [],
  protected: false,
  estimateUsd: null,
  raisedAt,
  endsAt: null,
  parkedAt: null,
  threads: [{ threadId: ThreadId.make("thread-1"), title: "Fix the build" }],
  threadCount: 1,
  earlier: {
    quote: "Yes",
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    at: raisedAt,
  },
  changed: null,
  wouldPick: null,
  pending: null,
  progress: null,
  ...extra,
});

const ready = (
  threadId: string,
  reportedAt: string,
  doneAt: string | null = null,
): ReadyToTryItem => ({
  threadId: ThreadId.make(threadId),
  threadTitle: threadId,
  source: "report",
  failed: false,
  what: null,
  how: null,
  link: null,
  installedOn: [],
  reportedAt,
  doneAt,
  agedOutAt: null,
  settled: false,
});

const state = (extra: Partial<QuestionInboxState> = {}): QuestionInboxState => ({
  status: "ok",
  asOf: "2026-12-26T12:00:00.000Z",
  chiefThreadId: null,
  questions: [],
  questionTotal: 0,
  parked: [],
  notCounted: { coordinator: 0, agents: 0 },
  ready: [],
  olderTotal: 0,
  lastRefusal: null,
  ...extra,
});

describe("combineQuestionInboxes", () => {
  it("sorts by when a question reached the user, and those out of time last", () => {
    const passedOn = question("a-1", "2026-12-26T08:00:00.000Z", {
      passedAt: "2026-12-26T11:00:00.000Z",
    });
    const raisedLater = question("b-1", "2026-12-26T10:00:00.000Z", {
      passedAt: "2026-12-26T09:00:00.000Z",
    });
    const plain = question("c-1", "2026-12-26T10:30:00.000Z");
    const outOfTime = question("d-1", "2026-12-26T11:30:00.000Z", {
      parkedAt: "2026-12-26T11:40:00.000Z",
    });
    const combined = combineQuestionInboxes([
      {
        environmentId: home,
        state: state({ questions: [passedOn, raisedLater], parked: [passedOn] }),
      },
      { environmentId: work, state: state({ questions: [plain, outOfTime], parked: [plain] }) },
    ]);
    expect(combined.questions.map(({ id }) => id)).toEqual(["a-1", "c-1", "b-1", "d-1"]);
    expect(combined.parked.map(({ id }) => id)).toEqual(["a-1", "c-1"]);
  });

  it("joins every list newest first and keeps the environment of each item", () => {
    const oldest = question("a-1", "2026-12-26T08:00:00.000Z");
    const middle = question("b-1", "2026-12-26T09:00:00.000Z");
    const newest = question("c-1", "2026-12-26T10:00:00.000Z");
    const parkedOld = question("d-1", "2026-12-24T08:00:00.000Z");
    const parkedNew = question("e-1", "2026-12-25T08:00:00.000Z");
    const readyOld = ready("old", "2026-12-26T01:00:00.000Z");
    const readyNew = ready("new", "2026-12-26T02:00:00.000Z");

    const combined = combineQuestionInboxes([
      {
        environmentId: home,
        state: state({
          questions: [newest, oldest],
          questionTotal: 2,
          parked: [parkedOld],
          ready: [readyOld],
          notCounted: { coordinator: 1, agents: 2 },
          olderTotal: 3,
          lastRefusal: { detail: "newer", at: "2026-12-26T11:00:00.000Z" },
        }),
      },
      {
        environmentId: work,
        state: state({
          questions: [middle],
          questionTotal: 1,
          parked: [parkedNew],
          ready: [readyNew],
          notCounted: { coordinator: 4, agents: 8 },
          olderTotal: 5,
          lastRefusal: { detail: "older", at: "2026-12-26T07:00:00.000Z" },
        }),
      },
    ]);

    expect(combined).toStrictEqual({
      questions: [
        { ...newest, environmentId: home },
        { ...middle, environmentId: work },
        { ...oldest, environmentId: home },
      ],
      parked: [
        { ...parkedNew, environmentId: work },
        { ...parkedOld, environmentId: home },
      ],
      later: [],
      ready: [
        { ...readyNew, environmentId: work },
        { ...readyOld, environmentId: home },
      ],
      notCounted: { coordinator: 5, agents: 10 },
      olderTotal: 8,
      lastRefusal: { detail: "newer", at: "2026-12-26T11:00:00.000Z", environmentId: home },
      needsYou: 3,
      readyCount: 2,
      problems: [],
      loading: [],
    });
  });

  it.each(["dp-missing", "dp-too-old", "failed"] as const)(
    "lists an environment reporting %s as a problem and keeps every question",
    (status) => {
      const kept = question("a-1", "2026-12-26T08:00:00.000Z");
      const fresh = question("b-1", "2026-12-26T09:00:00.000Z");

      const combined = combineQuestionInboxes([
        {
          environmentId: home,
          state: state({
            status,
            asOf: "2026-12-26T08:30:00.000Z",
            questions: [kept],
            questionTotal: 1,
          }),
        },
        { environmentId: work, state: state({ questions: [fresh], questionTotal: 1 }) },
      ]);

      expect(combined.problems).toStrictEqual([
        { environmentId: home, status, asOf: "2026-12-26T08:30:00.000Z" },
      ]);
      expect(combined.questions.map((item) => item.id)).toStrictEqual(["b-1", "a-1"]);
    },
  );

  it("lists an environment that has sent nothing as loading", () => {
    const combined = combineQuestionInboxes([
      { environmentId: home, state: null },
      { environmentId: work, state: state() },
    ]);

    expect(combined.loading).toStrictEqual([home]);
    expect(combined.problems).toStrictEqual([]);
  });

  it("counts questions past the listed ones but not those with a pending answer", () => {
    const waiting = question("a-1", "2026-12-26T08:00:00.000Z");
    const answered = question("b-1", "2026-12-26T09:00:00.000Z", {
      pending: { label: "Yes", until: "2026-12-26T12:01:00.000Z" },
    });

    const combined = combineQuestionInboxes([
      {
        environmentId: home,
        state: state({ questions: [waiting, answered], questionTotal: 205 }),
      },
    ]);

    expect(combined.needsYou).toBe(204);
    expect(combined.questions).toHaveLength(2);
  });

  it("leaves done entries out of the ready count", () => {
    const combined = combineQuestionInboxes([
      {
        environmentId: home,
        state: state({
          ready: [
            ready("open", "2026-12-26T01:00:00.000Z"),
            ready("done", "2026-12-26T02:00:00.000Z", "2026-12-26T03:00:00.000Z"),
          ],
        }),
      },
    ]);

    expect(combined.readyCount).toBe(1);
    expect(combined.ready).toHaveLength(2);
  });
});

it("keeps the older entries of an environment whose read failed, and replaces the others", () => {
  const at = "2026-12-20T08:00:00.000Z";
  const shown = [
    { ...ready("home-1", at), environmentId: home },
    { ...ready("work-1", at), environmentId: work },
  ];
  const after = olderAfterRead(shown, [
    { environmentId: home, items: null },
    { environmentId: work, items: [ready("work-2", at)] },
  ]);
  expect(after.map((item) => [item.environmentId, item.threadId])).toStrictEqual([
    [home, "home-1"],
    [work, "work-2"],
  ]);
});

describe("undoSecondsLeft", () => {
  const until = "2026-12-26T12:01:00.000Z";

  it.each([
    ["2026-12-26T12:00:00.000Z", 60],
    ["2026-12-26T12:00:00.999Z", 60],
    ["2026-12-26T12:00:59.999Z", 1],
    ["2026-12-26T12:01:00.000Z", 0],
    ["2026-12-26T12:01:05.000Z", 0],
  ])("at %s leaves %i seconds", (now, seconds) => {
    expect(undoSecondsLeft(until, Date.parse(now))).toBe(seconds);
  });
});
