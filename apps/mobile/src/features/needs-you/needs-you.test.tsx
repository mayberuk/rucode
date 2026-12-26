import {
  EnvironmentId,
  QuestionInboxError,
  ThreadId,
  type QuestionInboxItem,
  type QuestionInboxState,
  type ReadyToTryItem,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import type { MessageResolver } from "../../i18n/messages";
import {
  chiefRowHidesStatus,
  chiefRowShowsLabels,
  installedWord,
  listShowsLabels,
  nightWord,
  problemLine,
  questionControls,
  questionStatus,
  readQuestionInboxes,
  readyAction,
  refusalLine,
  screenNotices,
  webLink,
} from "./needsYou.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const chief = ThreadId.make("chief");
const words: MessageResolver = (message) => mSource(message);

const question = (overrides: Partial<QuestionInboxItem> = {}) =>
  ({
    id: "q1",
    raisedAt: "2026-12-26T11:00:00.000Z",
    pending: null,
    progress: null,
    ...overrides,
  }) as QuestionInboxItem;

const ready = (overrides: Partial<ReadyToTryItem> = {}) =>
  ({
    threadId: ThreadId.make("work"),
    source: "report",
    failed: false,
    reportedAt: "2026-12-26T10:00:00.000Z",
    doneAt: null,
    ...overrides,
  }) as ReadyToTryItem;

const inbox = (overrides: Partial<QuestionInboxState> = {}): QuestionInboxState =>
  ({
    status: "ok",
    asOf: "2026-12-26T12:00:00.000Z",
    chiefThreadId: null,
    questions: [],
    questionTotal: overrides.questions?.length ?? 0,
    parked: [],
    notCounted: { coordinator: 0, agents: 0 },
    ready: [],
    olderTotal: 0,
    lastRefusal: null,
    ...overrides,
  }) as QuestionInboxState;

type Result = AsyncResult.AsyncResult<QuestionInboxState | null, unknown>;
const listed = (state: QuestionInboxState): Result => AsyncResult.success(state);
/** A server without the list stays waiting around its null. */
const olderServer: Result = AsyncResult.success(null, { waiting: true });
const nothingYet: Result = AsyncResult.initial(true);
const lost: Result = AsyncResult.failure(Cause.fail("lost"));
const lostAfter = (state: QuestionInboxState): Result =>
  AsyncResult.failure(Cause.fail("lost"), {
    previousSuccess: Option.some(AsyncResult.success(state)),
  });

const read = (result: Result) => readQuestionInboxes([{ environmentId: local, result }]);

function notices(result: Result, phase = "connected") {
  const view = read(result);
  const found = screenNotices(
    view,
    [{ environmentId: local, label: "Laptop", phase, enabled: true }],
    true,
  );
  return {
    lines: found.problems.map(({ problem, retry }) => [problem, retry]),
    loading: found.loading,
    nothingWaiting: found.nothingWaiting,
    questions: view.inbox.questions.map((item) => item.id),
  };
}

const state = (overrides: Partial<ReturnType<typeof notices>> = {}) => ({
  lines: [],
  loading: false,
  nothingWaiting: false,
  questions: [],
  ...overrides,
});

const one = inbox({ questions: [question()] });

describe("what the screen says about an environment", () => {
  it.each([
    ["no list yet", nothingYet, "connected", state({ loading: true })],
    ["still connecting", nothingYet, "connecting", state({ loading: true })],
    ["an empty list", listed(inbox()), "connected", state({ nothingWaiting: true })],
    ["a list with a question", listed(one), "connected", state({ questions: ["q1"] })],
    [
      "a server without the list",
      olderServer,
      "connected",
      state({ lines: [["needs-update", false]] }),
    ],
    [
      "dispatch missing",
      listed(inbox({ status: "dp-missing" })),
      "connected",
      state({ lines: [["dp-missing", false]] }),
    ],
    [
      "dispatch too old",
      listed(inbox({ status: "dp-too-old" })),
      "connected",
      state({ lines: [["dp-too-old", false]] }),
    ],
    ["offline", listed(one), "offline", state({ lines: [["offline", true]], questions: ["q1"] })],
    ["an unknown connection", nothingYet, "available", state({ lines: [["offline", true]] })],
    [
      "a read that failed on the server",
      listed(inbox({ status: "failed", questions: [question()] })),
      "connected",
      state({ lines: [["read-failed", true]], questions: ["q1"] }),
    ],
    [
      "a read that failed on the wire",
      lostAfter(one),
      "connected",
      state({ lines: [["read-failed", true]], questions: ["q1"] }),
    ],
    ["a first read that failed", lost, "connected", state({ lines: [["read-failed", true]] })],
  ])("handles %s", (_name, result, phase, expected) => {
    expect(notices(result, phase)).toEqual(expected);
  });

  it("names the environment with a problem and keeps the others' questions", () => {
    const view = readQuestionInboxes([
      { environmentId: local, result: listed(inbox({ status: "dp-missing" })) },
      { environmentId: remote, result: listed(one) },
    ]);
    const found = screenNotices(
      view,
      [
        { environmentId: local, label: "Laptop", phase: "connected", enabled: true },
        { environmentId: remote, label: "Devbox", phase: "connected", enabled: true },
      ],
      true,
    );
    expect(found.problems.map((problem) => problem.label)).toEqual(["Laptop"]);
    expect(view.inbox.questions.map((item) => item.environmentId)).toEqual([remote]);
  });

  it("is loading until the environments are known, and skips a disabled one", () => {
    const view = readQuestionInboxes([]);
    const disabled = { environmentId: local, label: "Laptop", phase: "offline", enabled: false };
    expect(screenNotices(view, [], false).loading).toBe(true);
    expect(screenNotices(view, [disabled], true).problems).toEqual([]);
  });

  it.each([
    [
      "on the server",
      listed(inbox({ status: "failed", asOf: "2026-12-26T11:50:00.000Z" })),
      "2026-12-26T11:50:00.000Z",
    ],
    ["on the wire", lostAfter(one), "2026-12-26T12:00:00.000Z"],
    ["before any list", lost, null],
  ])("knows how old the list is after a read that failed %s", (_name, result, asOf) => {
    const environment = { environmentId: local, label: "Laptop", phase: "connected" };
    const found = screenNotices(read(result), [{ ...environment, enabled: true }], true);
    expect(found.problems.map((problem) => problem.asOf)).toEqual([asOf]);
  });

  it.each([
    ["offline", null, "Laptop is offline"],
    ["needs-update", null, "Update RuCode on Laptop to see its questions"],
    ["dp-missing", null, "dispatch is not installed on Laptop"],
    ["dp-too-old", null, "dispatch on Laptop is too old"],
    ["read-failed", null, "Couldn't read the questions on Laptop"],
    ["read-failed", "2026-12-26T12:00:00.000Z", "Laptop: Last read 12 minutes ago"],
    ["read-failed", "2026-12-26T12:11:00.000Z", "Laptop: Last read 1 minute ago"],
    ["read-failed", "2026-12-26T12:13:00.000Z", "Laptop: Last read 0 minutes ago"],
  ] as const)("words %s with a list from %s as the web page does", (problem, asOf, line) => {
    const now = Date.parse("2026-12-26T12:12:00.000Z");
    expect(problemLine({ label: "Laptop", problem, asOf }, { now, several: true }, words)).toBe(
      line,
    );
  });

  it("leaves the name out of the age while there is one environment", () => {
    const problem = {
      label: "Laptop",
      problem: "read-failed",
      asOf: "2026-12-26T12:00:00.000Z",
    } as const;
    const now = Date.parse("2026-12-26T12:12:00.000Z");
    expect(problemLine(problem, { now, several: false }, words)).toBe("Last read 12 minutes ago");
  });

  it("asks for the older entries only where there are some", () => {
    const view = readQuestionInboxes([
      { environmentId: local, result: listed(inbox()) },
      { environmentId: remote, result: listed(inbox({ olderTotal: 2 })) },
    ]);
    expect(view.withOlder).toEqual([remote]);
    expect(view.inbox.olderTotal).toBe(2);
  });
});

describe("the two labels", () => {
  const waiting = inbox({
    chiefThreadId: chief,
    questions: [question()],
    questionTotal: 2,
    ready: [ready()],
  });

  it("shows both counts on Chief's row only, and not at the top of the list", () => {
    const view = read(listed(waiting));
    expect([view.inbox.needsYou, view.inbox.readyCount]).toEqual([2, 1]);
    expect(chiefRowShowsLabels(view, "local:chief")).toBe(true);
    expect(chiefRowShowsLabels(view, "local:work")).toBe(false);
    expect(chiefRowShowsLabels(view, "remote:chief")).toBe(false);
    expect(listShowsLabels(view, [{ environmentId: local, id: chief }])).toBe(false);
  });

  it("shows both counts at the top of a list that leaves Chief's row out", () => {
    const view = read(listed(waiting));
    expect(listShowsLabels(view, [])).toBe(true);
    expect(listShowsLabels(view, [{ environmentId: local, id: "work" }])).toBe(true);
    expect(listShowsLabels(view, [{ environmentId: remote, id: chief }])).toBe(true);
  });

  it("gives Chief's own Needs you status way only to a counted question", () => {
    const view = read(listed(waiting));
    expect(chiefRowHidesStatus(view, "local:chief", "action")).toBe(true);
    expect(chiefRowHidesStatus(view, "local:chief", "working")).toBe(false);
    expect(chiefRowHidesStatus(view, "local:work", "action")).toBe(false);
    const readyOnly = read(listed(inbox({ chiefThreadId: chief, ready: [ready()] })));
    expect(chiefRowShowsLabels(readyOnly, "local:chief")).toBe(true);
    expect(chiefRowHidesStatus(readyOnly, "local:chief", "action")).toBe(false);
  });

  it.each([
    ["a question", inbox({ questions: [question()] }), true],
    ["something ready", inbox({ ready: [ready()] }), true],
    ["only what is done", inbox({ ready: [ready({ doneAt: "2026-12-26T11:00:00.000Z" })] }), false],
    ["nothing", inbox(), false],
  ])("with no Chief and %s, shows the top line: %s", (_name, list, shown) => {
    expect(listShowsLabels(read(listed(list)), [{ environmentId: local, id: chief }])).toBe(shown);
  });

  it("shows nothing on a Chief with nothing to count", () => {
    const view = read(listed(inbox({ chiefThreadId: chief })));
    expect(chiefRowShowsLabels(view, "local:chief")).toBe(false);
  });
});

describe("a question's controls", () => {
  const held = question({ pending: { label: "Postgres", until: "2026-12-26T12:00:07.000Z" } });

  it.each([
    ["an open question", question(), 0, "options"],
    ["a held answer", held, 7, "undo"],
    ["a hold that ran out", held, 0, "held"],
    [
      "an answer being recorded",
      question({ progress: { status: "recording", label: "Postgres", detail: null } }),
      0,
      "recording",
    ],
    [
      "a failed recording",
      question({ progress: { status: "failed", label: "Postgres", detail: "dp: locked" } }),
      0,
      "options",
    ],
  ])("for %s", (_name, item, secondsLeft, controls) => {
    expect(questionControls(item, secondsLeft)).toBe(controls);
  });

  it.each([
    ["Postgres", "Recording"],
    // Not needed records no answer.
    [null, "Recording"],
  ])("says that it is recording %s", (label, line) => {
    const item = question({ progress: { status: "recording", label, detail: null } });
    expect(questionStatus(item, 0, words)).toBe(line);
  });

  it("names a held answer, with the seconds while it can be undone", () => {
    expect(questionStatus(held, 7, words)).toBe("Postgres · 7 s");
    expect(questionStatus(held, 0, words)).toBe("Postgres");
    expect(questionStatus(question(), 0, words)).toBeNull();
  });

  it.each([
    [{ reason: "refused", detail: "dp: the question moved" }, "dp: the question moved"],
    [{ reason: "not-found" }, "This question is no longer there."],
    [{ reason: "closed" }, "This question is already closed"],
    [{ reason: "too-late" }, "Too late to undo"],
    [{ reason: "nowhere-to-answer" }, "Open the thread to answer"],
    [{ reason: "not-recorded" }, "The answer wasn't recorded. Try again."],
    [{ reason: "dp-missing" }, "dispatch is not installed"],
    [{ reason: "dp-too-old" }, "dispatch needs an update"],
    [{ reason: "refused" }, "The answer was refused."],
    [{ reason: "failed" }, "That didn't work. Try again."],
  ] as const)("says why %o was refused", (error, line) => {
    expect(refusalLine(new QuestionInboxError(error), words)).toBe(line);
  });

  it("leaves other errors to the app's own wording", () => {
    expect(refusalLine(new Error("socket closed"), words)).toBeNull();
  });
});

describe("a ready entry", () => {
  const doneAt = "2026-12-26T11:00:00.000Z";

  it.each([
    ["an open one", null, false, "done"],
    ["a done one", doneAt, false, "undo"],
    ["an older one", null, true, null],
    ["an older done one", doneAt, true, null],
  ])("gives %s its button", (_name, at, older, action) => {
    expect(readyAction(ready({ doneAt: at }), older)).toBe(action);
  });

  it.each([
    [true, "Installed"],
    [false, "Says it's installed"],
  ])("words a copy with checked=%s", (checked, word) => {
    const copy = { place: "Devbox", item: "dispatch", version: null, checked };
    expect(words(installedWord(copy))).toBe(word);
  });

  it.each([
    [false, "Finished overnight"],
    [true, "Failed overnight"],
  ])("says how a night entry with failed=%s ended", (failed, word) => {
    expect(words(nightWord(ready({ source: "night", failed }))!)).toBe(word);
  });

  it("says nothing about the night for a report", () => {
    expect(nightWord(ready({ failed: true }))).toBeNull();
  });

  it.each([
    ["https://example.test/page", "https://example.test/page"],
    ["HTTP://example.test", "HTTP://example.test"],
    ["file:///etc/hosts", null],
    ["javascript:alert(1)", null],
    [null, null],
  ])("opens %s as %s", (link, opened) => {
    expect(webLink(link)).toBe(opened);
  });
});
