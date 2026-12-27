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
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { MessageResolver } from "../../i18n/messages.ts";
import {
  askedLine,
  chiefRowHidesStatus,
  chiefRowShowsLabels,
  earlierLead,
  emptyHomeTops,
  failureDetail,
  heldAnswer,
  IDLE,
  installedLine,
  isRecording,
  listShowsLabels,
  liveRequest,
  needsYouLabel,
  nightWord,
  readyLabel,
  notCountedLine,
  openReady,
  pageSections,
  problemLine,
  quietHoursClock,
  quietHoursTime,
  readQuestionInboxes,
  readyKey,
  rowRefusal,
  type RowRequest,
  screenNotices,
  sharedQuietHours,
  showsSettled,
  timeLeftLine,
  unreadLines,
  webLink,
} from "./needsYouRows.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const chief = ThreadId.make("chief");
const words: MessageResolver = (message) => mSource(message);

const question = (overrides: Partial<QuestionInboxItem> = {}) =>
  ({
    id: "q1",
    raisedAt: "2026-12-26T11:00:00.000Z",
    threads: [],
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

  const two = (first: Result, firstPhase: string, second: Result, secondPhase: string) =>
    screenNotices(
      readQuestionInboxes([
        { environmentId: local, result: first },
        { environmentId: remote, result: second },
      ]),
      [
        { environmentId: local, label: "Laptop", phase: firstPhase, enabled: true },
        { environmentId: remote, label: "Devbox", phase: secondPhase, enabled: true },
      ],
      true,
    );

  it("claims that nothing waits while another environment is offline, not while one loads", () => {
    const empty = listed(inbox());
    expect(two(empty, "connected", nothingYet, "offline")).toMatchObject({
      problems: [{ label: "Devbox", problem: "offline" }],
      nothingWaiting: true,
    });
    expect(two(empty, "connected", nothingYet, "connected")).toMatchObject({
      problems: [],
      loading: false,
      nothingWaiting: false,
    });
  });

  it("names a connecting environment as offline once another has answered", () => {
    expect(two(listed(one), "connected", nothingYet, "connecting")).toMatchObject({
      problems: [{ label: "Devbox", problem: "offline" }],
      loading: false,
    });
  });

  it("lists offline environments before the ones that answered with a problem", () => {
    const found = two(listed(inbox({ status: "dp-missing" })), "connected", nothingYet, "offline");
    expect(found.problems.map(({ problem }) => problem)).toEqual(["offline", "dp-missing"]);
  });

  it("is loading until the environments are known, and skips a disabled one", () => {
    const view = readQuestionInboxes([]);
    const disabled = { environmentId: local, label: "Laptop", phase: "offline", enabled: false };
    expect(screenNotices(view, [], false).loading).toBe(true);
    expect(screenNotices(view, [disabled], true).problems).toEqual([]);
  });

  it("asks for an environment when none is saved or every one is turned off", () => {
    const view = readQuestionInboxes([]);
    const laptop = { environmentId: local, label: "Laptop", phase: "offline" };
    expect(screenNotices(view, [], true).noEnvironment).toBe(true);
    expect(screenNotices(view, [{ ...laptop, enabled: false }], true).noEnvironment).toBe(true);
    expect(screenNotices(view, [{ ...laptop, enabled: true }], true).noEnvironment).toBe(false);
    expect(screenNotices(view, [], false).noEnvironment).toBe(false);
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

  const held = { label: "Merge it", until: "2026-12-26T12:01:00.000Z" };
  it.each([
    ["a waiting question", { questions: [question()] }, 1],
    ["only a held answer", { questions: [question({ pending: held })] }, 0],
    ["only an expired question", { parked: [question()] }, 0],
    ["only older entries", { olderTotal: 2 }, 0],
    ["one waiting and one expired", { questions: [question()], parked: [question()] }, 1],
    ["one waiting and one held", { questions: [question(), question({ pending: held })] }, 1],
    ["something ready and nothing else", { ready: [ready()] }, null],
    ["only an overnight chat", { ready: [ready({ source: "night" })] }, null],
    ["an empty page", {}, null],
  ])("with %s, Needs you shows %o", (_name, list, label) => {
    const view = read(listed(inbox({ chiefThreadId: chief, ...list })));
    expect(needsYouLabel(view)).toBe(label);
    const anyLabel = label !== null || "ready" in list;
    expect(chiefRowShowsLabels(view, "local:chief")).toBe(anyLabel);
    expect(listShowsLabels(view, [])).toBe(anyLabel);
    const [entry] = view.inbox.ready;
    expect(readyLabel(view)).toBe(entry ? Number(entry.source === "report") : null);
  });

  it("keeps Chief's own Needs you status beside a label without a number", () => {
    const view = read(listed(inbox({ chiefThreadId: chief, parked: [question()] })));
    expect(chiefRowShowsLabels(view, "local:chief")).toBe(true);
    expect(chiefRowHidesStatus(view, "local:chief", "action")).toBe(false);
  });

  it("shows nothing on a Chief with nothing to count", () => {
    const view = read(listed(inbox({ chiefThreadId: chief })));
    expect(chiefRowShowsLabels(view, "local:chief")).toBe(false);
  });
});

describe("the page", () => {
  const quiet = { loading: false, nothingWaiting: false };
  const done = ready({ threadId: ThreadId.make("done"), doneAt: "2026-12-26T11:00:00.000Z" });

  it("shows its parts in the web page's order", () => {
    const view = read(
      listed(
        inbox({
          questions: [question()],
          parked: [question({ id: "q2" })],
          ready: [ready()],
          notCounted: { coordinator: 2, agents: 1 },
          lastRefusal: { detail: "dp: locked" } as QuestionInboxState["lastRefusal"],
        }),
      ),
    );
    expect(pageSections(view, quiet)).toEqual([
      "refusal",
      "questions",
      "parked",
      "ready",
      "not-counted",
    ]);
    expect(pageSections(read(nothingYet), { loading: true, nothingWaiting: false })).toEqual([
      "loading",
    ]);
  });

  it("says that nothing waits above what ran out of time", () => {
    const view = read(listed(inbox({ parked: [question()] })));
    expect(pageSections(view, { loading: false, nothingWaiting: true })).toEqual([
      "nothing",
      "parked",
    ]);
  });

  it("drops an entry from Ready to try as soon as it is done", () => {
    expect(
      openReady(read(listed(inbox({ ready: [done, ready()] })))).map((x) => x.threadId),
    ).toEqual(["work"]);
    expect(pageSections(read(listed(inbox({ ready: [done] }))), quiet)).toEqual([]);
    expect(pageSections(read(listed(inbox({ ready: [done], olderTotal: 1 }))), quiet)).toEqual([
      "ready",
    ]);
  });

  it("counts what is not counted in one line", () => {
    expect(notCountedLine({ coordinator: 2, agents: 1 }, words)).toBe(
      "Not counted: 2 with the coordinator, 1 between agents.",
    );
  });

  it("has a count for its title only after a list arrived", () => {
    expect(read(nothingYet).hasList).toBe(false);
    expect(read(olderServer).hasList).toBe(false);
    expect(read(listed(inbox())).hasList).toBe(true);
  });
});

describe("a question's row", () => {
  const now = Date.parse("2026-12-26T12:00:00.000Z");

  it.each([
    [1, "asked in 1 thread"],
    [3, "asked in 3 threads"],
  ])("says that %s asked", (count, line) => {
    expect(askedLine(count, words)).toBe(line);
  });

  it.each([
    ["2026-12-26T14:59:00.000Z", "ends in 2 h"],
    ["2026-12-26T13:00:00.000Z", "ends in 1 h"],
    ["2026-12-26T12:59:00.000Z", "ends in 59 min"],
    ["2026-12-26T12:00:30.000Z", null],
    ["2026-12-26T11:00:00.000Z", null],
    [null, null],
  ])("with an end at %s says %s", (endsAt, line) => {
    expect(timeLeftLine(endsAt, now, words)).toBe(line);
  });

  it("dates what the user said before", () => {
    expect(earlierLead("2026-12-20T12:00:00.000Z", "en-US", words)).toBe("You said on Dec 20:");
  });

  it("names a held answer and offers Undo while seconds remain", () => {
    expect(heldAnswer("Postgres", 7, words)).toEqual({
      line: "Answered “Postgres”",
      undo: "Undo (7 s)",
    });
    expect(heldAnswer("Postgres", 0, words)).toEqual({ line: "Answered “Postgres”", undo: null });
  });
});

describe("a press on a question's row", () => {
  const pending = { label: "Postgres", until: "2026-12-26T12:00:07.000Z" };
  const recording = { status: "recording", label: "Postgres", detail: null } as const;
  const failed = { status: "failed", label: "Postgres", detail: "dp: locked" } as const;
  const sent = (before: QuestionInboxItem, undoing = false): RowRequest => ({
    kind: "sent",
    undoing,
    before,
  });

  it("keeps the buttons disabled from an accepted answer until the list shows it", () => {
    const open = question();
    const answered = sent(open);
    expect(isRecording(answered, open)).toBe(true);
    expect(isRecording(answered, question())).toBe(true);
    expect(isRecording(answered, question({ progress: recording }))).toBe(true);
    expect(liveRequest(answered, question())).toBe(answered);
    expect(liveRequest(answered, question({ pending }))).toEqual(IDLE);
  });

  it("keeps them disabled when a retry was accepted but the old failure still shows", () => {
    const before = question({ progress: failed });
    // The list rebuilds its items whenever any environment changes.
    expect(isRecording(sent(before), { ...before })).toBe(true);
    expect(rowRefusal(sent(before), { ...before }, words)).toBeNull();
    const again = question({ progress: { ...failed, detail: "dp: still locked" } });
    expect(isRecording(sent(before), again)).toBe(false);
    expect(liveRequest(sent(before), again)).toEqual(IDLE);
    expect(liveRequest(sent(question()), before)).toEqual(IDLE);
    expect(rowRefusal(sent(before), again, words)?.text).toBe("dp: still locked");
  });

  it("keeps Undo disabled until the held answer changes, and never reads as recording", () => {
    const held = question({ pending });
    const undone = sent(held, true);
    expect(liveRequest(undone, { ...held })).toBe(undone);
    expect(liveRequest(undone, question())).toEqual(IDLE);
    expect(isRecording({ kind: "sending", undoing: true }, question())).toBe(false);
  });

  it("is recording while an answer is on its way, and not at rest", () => {
    expect(isRecording({ kind: "sending", undoing: false }, question())).toBe(true);
    expect(isRecording(IDLE, question())).toBe(false);
    expect(isRecording(IDLE, question({ progress: failed }))).toBe(false);
  });

  const refused = (
    error: unknown,
    undoing = false,
    before: QuestionInboxItem = question(undoing ? { pending } : {}),
  ): RowRequest => ({ kind: "refused", undoing, before, error });

  it("drops an old refusal once the list has moved past it", () => {
    const answer = refused(new Error("socket closed"));
    expect(liveRequest(answer, question())).toBe(answer);
    expect(liveRequest(answer, question({ pending }))).toEqual(IDLE);

    const undo = refused(new Error("socket closed"), true);
    // The server sends the same held answer again as a new object.
    expect(liveRequest(undo, question({ pending: { ...pending } }))).toBe(undo);
    expect(liveRequest(undo, question())).toEqual(IDLE);
  });

  it.each([
    [{ reason: "refused", detail: "dp: the question moved" }, "dp: the question moved"],
    [{ reason: "closed" }, "This question is already closed"],
    [{ reason: "too-late" }, "Too late to undo"],
    [{ reason: "dp-missing" }, "dispatch is not installed"],
    [{ reason: "not-recorded" }, "The answer wasn't recorded. Try again."],
    [{ reason: "failed" }, "The answer wasn't recorded. Try again."],
  ] as const)("says why %o was refused", (error, text) => {
    expect(rowRefusal(refused(new QuestionInboxError(error)), question(), words)).toEqual({
      text,
      threadId: null,
    });
  });

  it("says that an Undo failed in its own words", () => {
    expect(rowRefusal(refused(new Error("socket closed"), true), question(), words)?.text).toBe(
      "Couldn't undo. Try again.",
    );
  });

  it("opens the first thread when there is nowhere to answer", () => {
    const nowhere = refused(new QuestionInboxError({ reason: "nowhere-to-answer" }));
    const threads = [{ threadId: ThreadId.make("work"), title: "Work" }];
    expect(rowRefusal(nowhere, question({ threads }), words)).toEqual({
      text: "Open the thread to answer",
      threadId: "work",
    });
    expect(rowRefusal(nowhere, question(), words)?.threadId).toBeNull();
  });

  it("shows a failed recording until the next press", () => {
    const item = question({ progress: failed });
    expect(rowRefusal(IDLE, item, words)?.text).toBe("dp: locked");
    expect(rowRefusal(IDLE, question({ progress: { ...failed, detail: null } }), words)?.text).toBe(
      "The answer wasn't recorded. Try again.",
    );
    expect(rowRefusal({ kind: "sending", undoing: false }, item, words)).toBeNull();
  });
});

describe("a ready entry", () => {
  it("shows Settled until the user unsettles the thread", () => {
    const settled = ready({ settled: true });
    expect(showsSettled(settled, null)).toBe(true);
    expect(showsSettled(settled, { settledOverride: "settled" })).toBe(true);
    expect(showsSettled(settled, { settledOverride: "active" })).toBe(false);
    expect(showsSettled(ready({ settled: false }), null)).toBe(false);
  });

  it("has one plain line per pull request whose state could not be read", () => {
    const urls = ["https://example.test/repo/pull/1", "https://example.test/repo/pull/2"];
    expect(unreadLines(ready({ unreadPullRequests: urls }), words)).toEqual([
      "Couldn't read the state of https://example.test/repo/pull/1",
      "Couldn't read the state of https://example.test/repo/pull/2",
    ]);
    expect(unreadLines(ready(), words)).toEqual([]);
  });

  it("tells two older entries of one thread apart", () => {
    const first = { ...ready(), environmentId: local };
    const second = { ...first, reportedAt: "2026-12-20T10:00:00.000Z" };
    expect(readyKey(first)).not.toBe(readyKey(second));
    expect(readyKey(first)).not.toBe(readyKey({ ...first, environmentId: remote }));
  });

  it.each([
    [true, "1.2.0", "Installed: dispatch 1.2.0 on Devbox"],
    [false, null, "Says it's installed: dispatch on Devbox"],
  ])("words a copy with checked=%s", (checked, version, line) => {
    expect(installedLine({ place: "Devbox", item: "dispatch", version, checked }, words)).toBe(
      line,
    );
  });

  it("explains a failure with the server's words only", () => {
    expect(
      failureDetail(new QuestionInboxError({ reason: "refused", detail: "dp: locked" }), words),
    ).toBe("dp: locked");
    expect(failureDetail(new QuestionInboxError({ reason: "failed" }), words)).toBeUndefined();
    expect(failureDetail(new Error("socket closed"), words)).toBe("socket closed");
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

describe("the empty home screen", () => {
  it.each([
    [
      "the labels below the iOS bar, which the state under them need not clear",
      "ios",
      true,
      100,
      0,
    ],
    ["the state alone below the iOS bar", "ios", false, 100, 100],
    ["the labels right under the Android bar, which covers nothing", "android", true, 0, 100],
  ])("puts %s", (_name, os, showsLabels, labels, emptyState) => {
    expect(emptyHomeTops(os, 100, showsLabels)).toMatchObject(
      showsLabels ? { labels, emptyState } : { emptyState },
    );
  });
});

describe("quiet hours", () => {
  const night = {
    phoneQuietHoursEnabled: true,
    phoneQuietHoursFrom: "22:00",
    phoneQuietHoursTo: "07:00",
  };
  const late = { ...night, phoneQuietHoursEnabled: false, phoneQuietHoursTo: "09:00" };

  it.each([
    ["no server", [], null],
    ["one server", [night], { enabled: true, from: "22:00", to: "07:00" }],
    ["two that agree", [night, { ...night }], { enabled: true, from: "22:00", to: "07:00" }],
    ["two that differ", [night, late], { enabled: null, from: "22:00", to: null }],
  ])("reads %s", (_name, servers, shown) => {
    expect(sharedQuietHours(servers)).toEqual(shown);
  });

  it.each([
    ["one server", 1, "Europe/Berlin", "Europe/Berlin"],
    ["several servers", 2, null, "Each server's time zone"],
    ["a server that has not said its zone", 1, null, null],
  ])("names the clock of %s", (_name, serverCount, zone, clock) => {
    expect(quietHoursClock(serverCount, zone, words)).toBe(clock);
  });

  it.each([
    ["22:00", "22:00"],
    [" 6:30 ", "06:30"],
    ["23:59", "23:59"],
    ["24:00", null],
    ["07:60", null],
    ["7", null],
    ["", null],
  ])("takes %j as %j", (typed, time) => {
    expect(quietHoursTime(typed)).toBe(time);
  });
});
