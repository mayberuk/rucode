import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorPullRequest,
  CoordinatorStage,
  CoordinatorThreadRecord,
  CoordinatorWatchCondition,
  Fact,
} from "@t3tools/contracts/coordinator";
import type { LoginReading, PieceFacts, PromiseEntry } from "@t3tools/contracts/promises";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { coverageLine, listText, type ListInput } from "./listText.ts";
import type { LoginWork } from "./nowList.ts";

const local = (hour: number, minute: number, day = 26, second = 0) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day, hour, minute, second },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );
const at = local(18, 52);
const now = Date.parse(at);
const here = EnvironmentId.make("home");
const work = EnvironmentId.make("work");
const threadId = ThreadId.make("4");
const desk: PieceFacts = {
  part: "desk",
  title: "Desk",
  repo: "reviewdesk",
  repoFound: true,
  stage: 1,
  status: "open",
  dependsOn: ["layout"],
  planned: true,
  agreed: {
    at: local(16, 48),
    by: "person",
    text: "Only if " + "safe ".repeat(80),
    outOfDate: false,
  },
  startedAt: null,
  recorded: { at: local(16, 48), what: "approved" },
  ranAt: null,
  finished: null,
  request: null,
  marks: { built: { state: "no" }, merged: { state: "no" }, released: { state: "cannot-tell" } },
};
const layout = {
  ...desk,
  part: "layout",
  title: "One layout",
  dependsOn: [],
  recorded: { at: local(18, 30), what: "run" },
};
const review = {
  slug: "review",
  title: "Review desk",
  lastEventAt: at,
  paused: "no",
  closed: false,
  pieces: [desk, layout],
} as const;
const login = (
  environmentId: EnvironmentId,
  label: string,
  readAt: string,
  patch: Partial<LoginReading> = {},
): ListInput["logins"][number] => ({
  environmentId,
  label,
  linked: true,
  readable: true,
  tooOld: false,
  kept: {
    linkedSince: at,
    receivedAt: at,
    failedSince: {},
    requests: {},
    reading: {
      environmentId,
      label,
      readAt,
      version: "1.10.0",
      initiatives: [],
      closedEarlier: [],
      waits: [],
      chats: [],
      calls: [],
      ready: [],
      failed: [],
      readyLostBefore: null,
      leftOut: { chats: 0, calls: 0, ready: 0 },
      ...patch,
    },
  },
});
const input = (patch: Partial<LoginReading>): ListInput => ({
  now,
  since: Date.parse(local(9, 0)),
  entries: [],
  told: new Map(),
  work: [],
  cards: [],
  logins: [login(here, "home", at, patch)],
});
const fact = <A>(value: A | null, observedAt = at): Fact<A> => ({
  value,
  source: "rucode-events",
  observedAt,
  budgetSeconds: null,
});
const stage = (value: CoordinatorStage, observedAt: string, step: string | null = null) =>
  fact({ stage: value, step, stageSource: "coordinator" as const }, observedAt);
const merged = (time: string, number = 1): CoordinatorPullRequest => ({
  number,
  title: "Part",
  repository: "example.org/acme/app",
  state: "merged",
  mergedAt: time,
  checks: "passing",
  url: "https://example.org/acme/app/pull/" + number,
});
/** An overseen chat, at work unless the patch says since when it is idle. */
const job = (title: string, patch: Partial<CoordinatorThreadRecord> = {}) => {
  const id = ThreadId.make(title);
  return {
    threadId: id,
    projectId: ProjectId.make("project"),
    title,
    link: {
      threadId: id,
      overseerThreadId: ThreadId.make("coordinator"),
      reason: "dispatch-driver",
      createdAt: at,
      createdBy: "auto",
      releasedAt: null,
    },
    provider: fact(null),
    helpers: fact(null),
    status: fact(null),
    stage: stage("building", local(18, 0)),
    health: "ok",
    group: "on-track",
    waitingOn: fact(null),
    nextExpected: fact(null),
    spend: fact(null),
    run: fact(null),
    progress: fact([]),
    pullRequests: fact([]),
    stageClaim: null,
    hold: null,
    lastHeardAt: at,
    idleSince: null,
    ...patch,
  } satisfies CoordinatorThreadRecord;
};
const answered = (
  threads: ReadonlyArray<CoordinatorThreadRecord>,
  drivers: ReadonlyArray<CoordinatorWatchCondition> = [],
): LoginWork => ({
  environmentId: here,
  failedSince: null,
  snapshot: { threads, budgetWatch: { drivers, checks: [] } },
});
const lines = (list: ListInput, max = 12) =>
  listText(list, { lines: max }).lines.map(({ text }) => text);
const promise = (id: string, name: string, chats: ReadonlyArray<string>, open = true) => ({
  open,
  entry: {
    ...entry,
    id,
    name,
    decisions: [],
    links: chats.map((chat) => ({ kind: "thread" as const, environmentId: here, id: chat })),
  },
});
const message = { threadId, messageId: MessageId.make("m"), text: "One\ntwo ".repeat(90), at };
const entry: PromiseEntry = {
  id: "notes",
  name: "Notes in the sidebar",
  createdAt: at,
  messages: [message],
  asks: [{ n: 1, text: "ask ".repeat(120), remove: false }],
  links: [
    {
      kind: "thread",
      environmentId: here,
      id: "old",
      replacedBy: { kind: "thread", id: threadId, at },
    },
  ],
  decisions: [
    {
      id: "d",
      what: "park",
      links: [],
      at,
      messages: [{ ...message, text: "decision ".repeat(80) }],
    },
  ],
};

it.each([
  [local(18, 54), "18:54", ""],
  [local(18, 54, 26, 1), "18:54", " Work clock is 2m 1s ahead."],
  [local(18, 49), "18:49", " Work clock is 3m behind."],
] as const)("reports skew only beyond two minutes without shifting %s", (readAt, shown, extra) => {
  const base = input({ initiatives: [review] });
  const both = { ...base, logins: [...base.logins, login(work, "Work", readAt)] };
  expect(coverageLine(both)).toBe(`Read 18:52 (home) and ${shown} (Work).${extra}`);
});

it("an initiative's view gives the approval's own text", () => {
  const base = { ...input({ initiatives: [review] }), entries: [{ entry, open: true }] };
  const result = listText({ ...base, view: "entry", entryId: "notes" }, { lines: 15 });
  expect(result.entry).toEqual(entry);
  for (const text of [message.text, entry.asks[0]!.text, entry.decisions[0]!.messages[0]!.text])
    expect(result.text).toContain(text);
  expect(
    listText(
      { ...base, view: "initiative", environmentId: here, initiative: "review" },
      { lines: 15 },
    ).text,
  ).toContain(desk.agreed!.text!);
});

it("answers where everything stands, word for word", () => {
  const list: ListInput = {
    ...input({
      initiatives: [review],
      chats: [
        {
          threadId,
          title: "Notes",
          working: false,
          at,
          asks: { text: "Keep the old view?", askedAt: local(15, 2) },
        },
      ],
    }),
    entries: [promise("p1", "Faster checks", ["Checks"]), promise("p2", "Nobody's work", [])],
    work: [
      answered([
        job("Slack fixes", {
          hold: {
            until: local(20, 0),
            reason: "try the new message",
            waitsFor: "person",
            setBy: "coordinator",
          },
        }),
        job("Checks", {
          budget: {
            highMinutes: null,
            highUsd: null,
            activeMinutes: 0,
            spentUsd: 0,
            finishedShare: 0,
            finishBy: local(17, 0),
          },
          nextExpected: fact({ label: "Result", dueAt: local(19, 30), basis: "reported" }),
        }),
        job("Archive", {
          idleSince: local(12, 0),
          stage: stage("in-review", local(11, 0)),
          pullRequests: fact([merged(local(11, 59))]),
        }),
        job("Browser sign-in", {
          hold: {
            until: local(21, 0),
            reason: "one more design step or not",
            waitsFor: "chief",
            setBy: "coordinator",
          },
        }),
        job("Unlabelled", {
          hold: { until: local(22, 0), reason: "the count", setBy: "coordinator" },
        }),
        job("Dated", {
          hold: {
            until: local(22, 0),
            reason: "the count",
            waitsFor: "date",
            setBy: "coordinator",
          },
        }),
        job("Next week", {
          hold: { until: local(9, 0, 31), reason: "the new look", setBy: "coordinator" },
        }),
      ]),
    ],
  };
  expect(listText(list, { lines: 12 }).text).toBe(
    [
      "**Waits for you**",
      '1. Notes: asks "Keep the old view?" Asked 15:02.',
      "2. Slack fixes: waits for you: try the new message.",
      "",
      "**Running now**",
      "3. Faster checks: building, due 19:30, was 17:00.",
      "",
      "**Finished since 09:00**",
      "4. Archive: merged 11:59.",
      "",
      "**Not moving, and who has to act**",
      "5. Browser sign-in: waits for Chief: one more design step or not.",
      "6. Nobody's work: no chat is linked to it, so maybe nobody is on it. Chief has to check.",
      "",
      "**On hold on purpose: 3**",
      "Ending within 24 hours: Unlabelled. `all` gives the reasons.",
      "",
      "Read 18:52 (home). 1 agreed part in 1 plan has no recent record. `all` names them.",
    ].join("\n"),
  );
  expect(lines({ ...list, view: "all" }, 40).slice(6)).toEqual([
    "Unlabelled: on hold until 22:00: the count.",
    "Dated: on hold until 22:00: the count.",
    "Next week: on hold until Dec 31 09:00: the new look.",
    "Review desk: 0 of 2 parts done, last change 18:52. No recent record: Desk.",
  ]);
});

const asks = { kind: "coordinator" as const, label: "go or no-go", since: local(18, 0) };
const limit = {
  kind: "usage-limit" as const,
  label: "usage limit",
  since: local(18, 0),
  resetAt: local(18, 30),
};
const idleSince = local(18, 10);
it.each<[string, Partial<CoordinatorThreadRecord>, string]>([
  [
    "idle and waiting",
    { idleSince, waitingOn: fact(asks) },
    "waits for the coordinator: go or no-go.",
  ],
  ["at work again after it asked", { waitingOn: fact(asks) }, "building."],
  [
    "idle and paused by a step that names someone",
    { idleSince, stage: stage("paused", local(18, 0), "waits for an answer from Sam") },
    "paused: waits for an answer from Sam.",
  ],
  ["at work after a pause", { stage: stage("paused", local(18, 0)) }, "working again, was paused."],
  [
    "idle with everything merged",
    {
      idleSince,
      stage: stage("in-review", local(17, 0)),
      pullRequests: fact([merged(local(18, 5))]),
    },
    "merged 18:05.",
  ],
  [
    "held after a merge",
    {
      idleSince,
      pullRequests: fact([merged(local(18, 5))]),
      hold: {
        until: local(20, 0),
        reason: "go or no-go on part 2",
        waitsFor: "chief",
        setBy: "coordinator",
      },
    },
    "waits for Chief: go or no-go on part 2.",
  ],
  [
    "closed while its record of a request still says open",
    {
      settledAt: local(18, 6),
      pullRequests: fact([
        merged(local(18, 5)),
        { ...merged(at, 2), state: "open", mergedAt: null },
      ]),
    },
    "closed 18:06.",
  ],
  [
    "idle since before its hold ended",
    { idleSince, hold: { until: local(18, 50), reason: "the count", setBy: "coordinator" } },
    "its hold ended 18:50. The coordinator has to act.",
  ],
  ["at work again after a usage limit", { waitingOn: fact(limit) }, "building."],
  [
    "idle past the end of its usage limit",
    { idleSince, health: "failed", waitingOn: fact(limit) },
    "stopped by a usage limit that ended 18:30. The coordinator has to start it again.",
  ],
  [
    "idle once dispatch recorded its merged part",
    {
      idleSince,
      stage: fact({ stage: "done", step: null, stageSource: "dispatch" }, local(18, 6)),
      pullRequests: fact([merged(local(18, 5))]),
    },
    "merged 18:05.",
  ],
  [
    "idle after it merged one part and began the next",
    {
      idleSince,
      stage: stage("testing", local(18, 6)),
      pullRequests: fact([merged(local(18, 5))]),
    },
    "stopped without a word at 18:10. The coordinator has to look.",
  ],
  [
    "past both finish times",
    { nextExpected: fact({ label: "Result", dueAt: local(18, 30), basis: "reported" }) },
    "building, late, was due 18:30.",
  ],
])("a chat %s says so", (_, patch, said) => {
  const drivers: CoordinatorWatchCondition[] = [
    { kind: "nobody", subjectId: "Chat", projectId: ProjectId.make("p"), title: "", detail: "" },
  ];
  const list = {
    ...input({}),
    view: "all" as const,
    work: [answered([job("Chat", patch)], patch.idleSince ? drivers : [])],
  };
  expect(lines(list)).toEqual(["Chat: " + said]);
});

it("a merge ends a promise only when no other chat linked to it goes on", () => {
  const first = job("First try", {
    settledAt: local(18, 0),
    pullRequests: fact([merged(local(17, 59))]),
  });
  const list = (chats: string[], threads: ReadonlyArray<CoordinatorThreadRecord>) => ({
    ...input({}),
    entries: [promise("p", "Idle under 5%", chats)],
    work: [answered(threads)],
  });
  expect(lines(list(["First try"], [first]))).toEqual(["Idle under 5%: merged 17:59."]);
  expect(lines(list(["First try", "Second try"], [first, job("Second try")]))).toEqual([
    "Idle under 5%: building.",
    "First try: merged 17:59.",
  ]);
});

it("lists every promise of one chat, and holds the one that was parked", () => {
  const ids = ["Search", "Filters"];
  const parked = promise("parked", "Later", ["Asleep"]);
  const list: ListInput = {
    ...input({}),
    view: "all",
    entries: [
      ...ids.map((name) => promise(name, name, ["Sidebar", "Sidebar"])),
      { ...parked, entry: { ...parked.entry, decisions: entry.decisions } },
    ],
    work: [answered([job("Sidebar"), job("Asleep", { idleSince })])],
  };
  const { text, lines: shown, refs } = listText(list, { lines: 40 });
  expect(shown.map((line) => line.text)).toEqual([
    "Search: building.",
    "Filters: building.",
    "Later: parked by you 18:52.",
  ]);
  expect(refs?.map(({ entryId }) => entryId)).toEqual([...ids, "parked"]);
  expect(text).not.toContain("Not moving");
});

it("cuts finished work first and never what waits for someone", () => {
  const many = (name: string, count: number, patch: Partial<CoordinatorThreadRecord>) =>
    Array.from({ length: count }, (_, n) => job(name + n, patch));
  const threads = [
    ...many("Waits ", 4, { waitingOn: fact({ ...asks, kind: "person" }) }),
    ...many("Runs ", 5, {}),
    ...many("Merged ", 7, { idleSince, pullRequests: fact([merged(local(18, 5))]) }),
    ...many("Stuck ", 4, { idleSince, waitingOn: fact(asks) }),
  ];
  const {
    text,
    lines: shown,
    leftOut,
  } = listText({ ...input({}), work: [answered(threads)] }, { lines: 12 });
  expect(
    ["Waits", "Runs", "Merged", "Stuck"].map(
      (name) => shown.filter((line) => line.text.startsWith(name)).length,
    ),
  ).toEqual([4, 4, 0, 4]);
  expect(leftOut).toBe(8);
  expect(text).toContain("**Running now (1 more not shown)**");
  expect(text).toContain(
    "**Finished since 09:00: 7**\nLatest: Merged 0; Merged 1; Merged 2. `all` lists them.",
  );
});

it("says when a login's coordinator stopped answering, and keeps its last answer", () => {
  const list: ListInput = {
    ...input({}),
    work: [{ ...answered([job("Checks")]), failedSince: local(18, 30) }],
  };
  const { text } = listText(list, { lines: 12 });
  expect(text).toContain("1. Checks: building. Can't tell since 18:30.");
  expect(text).toContain("Can't tell: home coordinator since 18:30.");
});

it("leaves the finished work of a closed promise out", () => {
  const ready = { name: "Sidebar", reportedAt: at, doneAt: null, places: [] };
  const base = input({ ready: [{ ...ready, threadId }] });
  expect(lines(base)).toEqual(["Sidebar: ready to try since 18:52."]);
  expect(lines({ ...base, entries: [promise("p", "Sidebar", [threadId], false)] })).toEqual([]);
});

it("counts a plan that two logins hold once, from its newer copy", () => {
  const stale = { ...review, lastEventAt: local(9, 0), pieces: [desk, { ...desk, part: "more" }] };
  const base = input({ initiatives: [review] });
  const both = {
    ...base,
    logins: [login(work, "work", at, { initiatives: [stale] }), ...base.logins],
  };
  expect(listText(both, { lines: 12 }).text).toContain("1 agreed part in 1 plan has");
  expect(lines({ ...both, view: "all" })).toHaveLength(1);
});

it("the count of lines left out is right with a hundred chats", () => {
  const base = input({
    chats: Array.from({ length: 100 }, (_, n) => ({
      threadId: ThreadId.make("chat" + n),
      working: true,
      title: "界".repeat(300),
      at,
    })),
    leftOut: { chats: 4, ready: 1, calls: 0 },
  });
  const page = listText({ ...base, view: "all" }, { lines: 15 });
  expect(page.leftOut).toBe(85);
  expect(page.text).toContain("4 chats");
  expect(page.text).toContain("1 ready");
  const second = listText({ ...base, view: "all", page: 2 }, { lines: 15 });
  expect(new Set([...page.lines, ...second.lines].map((l) => l.key)).size).toBe(30);
  const turn = listText(base, { lines: 12, bytes: 3000 });
  expect(Buffer.byteLength(turn.text)).toBeLessThanOrEqual(3000);
  expect(turn.lines.length).toBeGreaterThan(2);
  expect(turn.leftOut + turn.lines.length).toBe(100);
  expect(turn.text).toContain(`${turn.leftOut} more`);
});

it("ends with the numbers of the running chats no request is linked to", () => {
  const list: ListInput = {
    ...input({}),
    view: "now",
    entries: [promise("search", "Faster search", ["Linked"])],
    work: [answered([job("Linked"), job("Alone")])],
  };
  const all = listText({ ...list, unlinkedSaid: new Set() }, { lines: 12 });
  const number = all.lines.findIndex(({ text }) => text.startsWith("Alone:")) + 1;
  expect(number).toBeGreaterThan(0);
  expect(all.text.split("\n").at(-1)).toBe(`Not linked to an open request: ${number}.`);
  expect(
    listText({ ...list, unlinkedSaid: new Set(all.unlinked) }, { lines: 12 }).text,
  ).not.toContain("Not linked");
});
