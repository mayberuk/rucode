import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type LoginReading,
  type PieceFacts,
  type PromiseEntry,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { judge, nextListMessage } from "./judge.ts";
import { coverageLine, listText, type ListInput } from "./listText.ts";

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
  entries: [],
  told: new Map(),
  logins: [login(here, "biruk", at, patch)],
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

it("shows the list of promises word for word, including what did not fit", () => {
  const base = input({
    initiatives: [
      review,
      ...Array.from({ length: 31 }, (_, n) => ({
        ...review,
        slug: "old" + n,
        lastEventAt: local(18, 52, 10),
      })),
    ],
    chats: [
      {
        threadId,
        title: "Notes 4",
        working: false,
        at,
        asks: { text: "Keep the old view?", askedAt: local(15, 2) },
      },
      ...Array.from({ length: 9 }, (_, n) => ({
        threadId: ThreadId.make("idle" + n),
        title: "Other",
        working: false,
        at,
      })),
    ],
    ready: [
      {
        threadId: ThreadId.make("ready"),
        name: "Quiet Chief",
        reportedAt: at,
        doneAt: null,
        places: [
          { place: "biruk", item: "chief", ok: true },
          { place: "work", item: "chief", ok: false },
        ],
      },
    ],
  });
  const laptop = login(EnvironmentId.make("laptop"), "laptop", at);
  const result = listText(
    {
      ...base,
      entries: [{ entry, open: true }],
      logins: [
        ...base.logins,
        login(work, "work", local(18, 51)),
        {
          ...laptop,
          readable: false,
          kept: {
            ...laptop.kept,
            reading: null,
            receivedAt: null,
            linkedSince: local(14, 10),
            failedSince: { login: { at: local(14, 10), why: "" } },
          },
        },
      ],
    },
    { lines: 3 },
  );
  expect(result.text).toBe(
    [
      '1. Review desk, "Desk": approved, nothing recorded since 16:48. It waits on "One layout".',
      '2. Notes in the sidebar: waits for you. "Keep the old view?" (chat "Notes 4"), asked 15:02.',
      "3. Quiet Chief: installed on biruk, not on work. You have not tried it.",
      "",
      "Read 18:52 (biruk) and 18:51 (work). Can't tell: laptop since 14:10. 9 more, 31 old.",
    ].join("\n"),
  );
  expect(result.leftOut).toBe(9);
});

it.each([
  [local(18, 54), "18:54", ""],
  [local(18, 54, 26, 1), "18:54", " Work clock is 2m 1s ahead."],
  [local(18, 49), "18:49", " Work clock is 3m behind."],
] as const)("reports skew only beyond two minutes without shifting %s", (readAt, shown, extra) => {
  const base = input({ initiatives: [review] });
  const merged = { ...base, logins: [...base.logins, login(work, "Work", readAt)] };
  expect(coverageLine(merged)).toBe(`Read 18:52 (biruk) and ${shown} (Work).${extra}`);
  expect(listText(merged, { lines: 15 }).text).toContain("nothing recorded since 16:48");
});

it("keeps identities and comparison facts through a new run and sync but notices changed checks", () => {
  const line = (what: string, recordedAt: string, checks: string, title: string) =>
    listText(
      input({
        initiatives: [
          {
            ...review,
            title,
            pieces: [
              {
                ...layout,
                recorded: { at: recordedAt, what },
                request: {
                  url: "https://example.org/pull/1",
                  state: "open",
                  checks,
                  head: null,
                  syncedAt: recordedAt,
                },
              },
            ],
          },
        ],
      }),
      { lines: 15 },
    ).lines[0]!;
  const a = line("run", local(18, 1), "waiting", "A");
  const b = line("gate", at, "waiting", "B");
  expect(a.key).toEqual(b.key);
  expect(a.text).toContain("18:01");
  expect(a.text).toContain("as of 18:01");
  expect(b.text).toContain("18:52");
  expect(b.facts).toEqual(a.facts);
  expect(line("gate", at, "passed", "B").facts).not.toEqual(b.facts);
  expect(b.facts).not.toContain(at);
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

it("installs by release version on each login and respects a works decision", () => {
  const released = {
    ...layout,
    repo: "rucode",
    finished: { reason: "merged", at, by: "ledger" },
    marks: { ...layout.marks, released: { state: "yes", detail: "v1.10.0" } },
  } as const;
  const base = input({ initiatives: [{ ...review, pieces: [released] }] });
  const links = [{ kind: "piece", environmentId: here, id: "review/layout" }] as const;
  const output = listText(
    {
      ...base,
      logins: [...base.logins, login(work, "work", at, { version: "1.9.0" })],
      entries: [
        {
          open: false,
          entry: {
            ...entry,
            links,
            decisions: [{ what: "works", links, id: "ok", messages: [message], at }],
          },
        },
      ],
      view: "all",
    },
    { lines: 15 },
  );
  expect(output.lines.map(({ text }) => text)).toEqual([
    "Notes in the sidebar: installed on biruk, not on work. You have tried it.",
  ]);
});

it("keeps the question and grouped lines when a source stops answering", () => {
  const finished = Array.from({ length: 14 }, (_, index): PieceFacts => ({
    ...layout,
    part: `merged-${index}`,
    finished: { reason: "merged", at, by: "ledger" },
  }));
  const base = input({
    initiatives: [{ ...review, pieces: [layout, ...finished] }],
    chats: [
      { threadId, title: "Sidebar", working: false, at, asks: { text: "Proceed?", askedAt: at } },
    ],
  });
  const healthy = listText(base, { lines: 15 });
  expect(healthy.lines).toHaveLength(2);
  expect(healthy.lines[0]?.text).toContain("waits for you");
  const [localLogin] = base.logins;
  const failed: ListInput = {
    ...base,
    logins: [
      {
        ...localLogin!,
        readable: false,
        kept: { ...localLogin!.kept, failedSince: { login: { at, why: "unreachable" } } },
      },
    ],
  };
  const grace = listText({ ...failed, now: now + 60_000 }, { lines: 15 });
  expect(grace.lines.map(({ key, text }) => [key, text])).toEqual(
    healthy.lines.map(({ key, text }) => [key, text]),
  );
  const outage = listText({ ...failed, now: now + 180_000 }, { lines: 15 });
  expect(outage.leftOut).toBe(0);
  expect(outage.lines.map(({ key, text }) => [key, text])).toEqual(
    healthy.lines.map(({ key, text }) => [key, text + " Can't tell since 18:52."]),
  );
});

const longThreadId = ThreadId.make("mcp:launch:" + "0123456789abcdef".repeat(4));
const longDesk: PieceFacts = {
  ...desk,
  part: "answer-questions-and-approvals-from-the-sidebar",
  title: "Answer questions and approvals from the sidebar",
  repo: "rucode",
  dependsOn: [],
};
const asking = {
  threadId: longThreadId,
  title: "Sidebar questions and approvals",
  working: false,
  at,
  asks: { text: "Which colour should the badge be?", askedAt: local(18, 50) },
};
const longDeskLine =
  'Review desk, "Answer questions and approv…": approved, nothing recorded since 16:48.';
const askingLine =
  'Sidebar questions and approvals: waits for you. "Which colour should the badge be?"' +
  ' (chat "Sidebar questions and a…"), asked 18:50.';
const warned = (base: ListInput) => nextListMessage(judge(base, now).upcoming, null, now);
const deskWarning = {
  items: [{ piece: { part: longDesk.part }, nth: 1, dueAt: Date.parse(local(18, 48)) }],
};

it("keeps a quiet warning and a question when the repository it depends on can't be read", () => {
  const dependency: PieceFacts = {
    ...layout,
    part: "keep-one-layout-for-every-review-screen",
    title: "Keep one layout for every review screen",
    recorded: { at: local(16, 50), what: "run" },
  };
  const healthy = input({
    initiatives: [
      { ...review, pieces: [{ ...longDesk, dependsOn: [dependency.part] }, dependency] },
    ],
    chats: [asking],
  });
  const [only] = healthy.logins;
  const failed: ListInput = {
    ...healthy,
    logins: [
      {
        ...only!,
        kept: {
          ...only!.kept,
          failedSince: { "branches:reviewdesk": { at: local(18, 30), why: "timeout" } },
        },
      },
    ],
  };
  expect(listText(failed, { lines: 15 }).lines.map(({ text }) => text)).toEqual([
    longDeskLine + ' It waits on "Keep one layout for every review sc…".',
    askingLine,
  ]);
  expect(warned(failed)).toMatchObject(deskWarning);
});

it.each([
  ["works", [longDeskLine, askingLine]],
  ["drop", [askingLine]],
] as const)("after %s closes a promise, lists what still needs you", (what, expected) => {
  const links = [
    { kind: "thread", environmentId: here, id: longThreadId },
    { kind: "initiative", environmentId: here, id: "review" },
  ] as const;
  const base: ListInput = {
    ...input({ initiatives: [{ ...review, pieces: [longDesk] }], chats: [asking] }),
    entries: [
      {
        open: false,
        entry: {
          ...entry,
          links,
          decisions: [{ what, links, id: what, messages: [message], at }],
        },
      },
    ],
  };
  expect(listText(base, { lines: 15 }).lines.map(({ text }) => text)).toEqual(expected);
  // A drop holds the work it names, so only "works" leaves a warning to show.
  if (what === "works") expect(warned(base)).toMatchObject(deskWarning);
  else expect(judge(base, now).upcoming).toEqual([]);
});

it("keeps work linked to a closed promise out of the current list", () => {
  const base = input({
    initiatives: [
      {
        ...review,
        pieces: [{ ...layout, finished: { reason: "merged", at, by: "ledger" } }],
      },
      { ...review, slug: "empty", pieces: [] },
    ],
    ready: [{ threadId, name: "Sidebar", reportedAt: at, doneAt: null, places: [] }],
  });
  const links = [
    ...entry.links,
    { kind: "initiative", environmentId: here, id: "review" },
    { kind: "initiative", environmentId: here, id: "empty" },
  ] as const;
  const closed: ListInput = {
    ...base,
    entries: [
      {
        open: false,
        entry: {
          ...entry,
          links,
          decisions: [{ what: "works", links, id: "ok", messages: [message], at }],
        },
      },
    ],
  };
  expect(listText(closed, { lines: 15 }).lines).toEqual([]);
  expect(listText({ ...closed, view: "all" }, { lines: 15 }).lines.map(({ text }) => text)).toEqual(
    ["Notes in the sidebar: ready to try. You have tried it."],
  );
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
  const page = listText(base, { lines: 15 });
  expect(page.lines).toHaveLength(15);
  expect(page.leftOut).toBe(85);
  expect(page.text).toContain("4 chats");
  expect(page.text).toContain("1 ready");
  for (const text of page.text.split("\n").slice(0, -1))
    expect(text.length).toBeLessThanOrEqual(160);
  const second = listText({ ...base, view: "all", page: 2 }, { lines: 15 });
  expect(new Set([...page.lines, ...second.lines].map((l) => l.key)).size).toBe(30);
  expect(second.leftOut).toBe(85);
  const turn = listText(base, { lines: 29, bytes: 3000 });
  expect(Buffer.byteLength(turn.text)).toBeLessThanOrEqual(3000);
  expect(turn.lines.length).toBeGreaterThan(4);
  expect(turn.leftOut + turn.lines.length).toBe(100);
  expect(turn.text).toContain(`${turn.leftOut} more`);
});

it("keeps a piece's key as it turns quiet and orders separate warnings oldest first", () => {
  const lines = (pieces: PieceFacts[]) =>
    listText(input({ initiatives: [{ ...review, pieces }] }), { lines: 15 }).lines;
  const moving = { ...desk, recorded: { at: local(18, 31), what: "gate passed" } };
  expect(lines([{ ...desk, dependsOn: [] }])[0]?.key).toEqual(
    lines([{ ...moving, dependsOn: [] }])[0]?.key,
  );
  const earlier = { ...layout, recorded: { at: local(15, 1), what: "run" } };
  const independent = { ...desk, dependsOn: [] };
  expect(lines([independent, earlier]).map((l) => l.text)).toEqual([
    'Review desk, "One layout": approved, nothing recorded since 15:01.',
    'Review desk, "Desk": approved, nothing recorded since 16:48.',
  ]);
  expect(lines([independent, earlier]).map((l) => l.key)).toEqual(
    lines([earlier, independent]).map((l) => l.key),
  );
});

it("keeps a piece's and a question's key when their count changes", () => {
  const keys = (patch: Partial<LoginReading>) =>
    new Map(listText(input(patch), { lines: 15 }).lines.map((l) => [l.text, l.key]));
  const independent = { ...desk, dependsOn: [] };
  const earlier = { ...layout, recorded: { at: local(15, 1), what: "run" } };
  const one = keys({ initiatives: [{ ...review, pieces: [independent] }] });
  const two = keys({ initiatives: [{ ...review, pieces: [independent, earlier] }] });
  for (const [text, key] of one) expect(two.get(text)).toBe(key);

  const chat = (id: string) => ({
    threadId: ThreadId.make(id),
    working: false,
    title: id,
    at,
    asks: { text: "Keep " + id + "?", askedAt: at },
  });
  const asked = (ids: string[]) => ({
    ...input({ chats: ids.map(chat) }),
    entries: [
      {
        open: true,
        entry: {
          ...entry,
          decisions: [],
          links: ids.map((id) => ({ kind: "thread" as const, environmentId: here, id })),
        },
      },
    ],
  });
  const [first] = listText(asked(["a"]), { lines: 15 }).lines;
  expect(listText(asked(["a", "b"]), { lines: 15 }).lines[0]?.key).toBe(first!.key);

  const busy = {
    ...asked(["a"]),
    logins: input({
      initiatives: [{ ...review, pieces: [independent] }],
      chats: [{ threadId: ThreadId.make("a"), working: true, title: "a", at }],
    }).logins,
    entries: [
      {
        open: true,
        entry: {
          ...entry,
          decisions: [],
          links: [
            { kind: "thread" as const, environmentId: here, id: "a" },
            { kind: "initiative" as const, environmentId: here, id: "review" },
          ],
        },
      },
    ],
  };
  const quiet = listText(busy, { lines: 15 }).lines[0]!;
  const moving = { ...independent, recorded: { at: local(18, 31), what: "gate passed" } };
  const resumed = listText(
    {
      ...busy,
      logins: input({
        initiatives: [
          { ...review, pieces: [{ ...moving, finished: { at, reason: "merged", by: "ledger" } }] },
        ],
        chats: [{ threadId: ThreadId.make("a"), working: true, title: "a", at }],
      }).logins,
    },
    { lines: 15 },
  ).lines[0]!;
  expect(resumed.text).toMatch(/: working\.$/u);
  expect(resumed.key).toBe(quiet.key);
});

it("shows coordinator questions and keeps the chat and time when a question is long", () => {
  const result = listText(
    input({
      calls: [
        {
          id: "call",
          threadId,
          title: "Design",
          question: "Which? ".repeat(200),
          askedAt: local(12, 0),
        },
      ],
    }),
    { lines: 15 },
  );
  expect(result.lines[0]?.text).toMatch(
    /^Design: waits for you\. "Which\?.*…" \(chat "Design"\), asked 12:00\.$/u,
  );
  expect(result.text.split("\n")[0]!.length).toBeLessThanOrEqual(160);
});

it("reports lost trial evidence until an item is marked done", () => {
  const ready = { threadId, name: "Sidebar", reportedAt: local(16, 0), places: [] };
  const status = (doneAt: string | null) =>
    listText(input({ readyLostBefore: local(17, 0), ready: [{ ...ready, doneAt }] }), { lines: 15 })
      .lines[0]?.text;
  expect(status(null)).toBe("Sidebar: ready to try. Can't tell if you tried it.");
  expect(status(at)).toBe("Sidebar: ready to try. You have tried it.");
});
