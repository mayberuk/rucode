import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { KeptReading, LoginReading, PieceFacts } from "@t3tools/contracts/promises";
import { expect, it } from "vite-plus/test";
import { judge, nextListMessage, type JudgeInput } from "./judge.ts";
import { keepReading } from "./keepReading.ts";
import { listText } from "./listText.ts";

const environmentId = EnvironmentId.make("work");
const first = "2026-12-26T10:00:00.000Z";
const second = "2026-12-26T10:01:00.000Z";
const third = "2026-12-26T10:02:00.000Z";
const fourth = "2026-12-26T10:03:00.000Z";
const empty: KeptReading = {
  reading: null,
  receivedAt: null,
  linkedSince: first,
  failedSince: {},
  requests: {},
};
const desk: PieceFacts = {
  part: "desk",
  title: "Desk",
  repo: "org/desk",
  repoFound: true,
  stage: 1,
  status: "open",
  dependsOn: [],
  planned: true,
  agreed: null,
  startedAt: first,
  ranAt: first,
  recorded: { at: first, what: "run" },
  finished: null,
  request: null,
  marks: { built: { state: "yes" }, merged: { state: "no" }, released: { state: "cannot-tell" } },
};
const initiative = {
  slug: "review",
  title: "Review",
  closed: false,
  paused: "no",
  lastEventAt: first,
  pieces: [desk],
} as const;
const login: LoginReading = {
  environmentId,
  label: "Work",
  readAt: first,
  version: "1",
  failed: [],
  initiatives: [initiative],
  closedEarlier: [],
  waits: [],
  calls: [],
  chats: [{ threadId: ThreadId.make("a"), title: "Old", working: false, at: first }],
  ready: [],
  readyLostBefore: null,
  leftOut: { chats: 2, calls: 0, ready: 0 },
};
const read = (prev: KeptReading, readAt: string, patch: Partial<LoginReading> = {}) =>
  keepReading(prev, { environmentId, reading: { ...login, readAt, ...patch } }, Date.parse(readAt));
const prior = read(empty, first);

it("an answer from the wrong login is not a reading", () => {
  const reading = { ...login, environmentId: EnvironmentId.make("other"), readAt: second };
  const next = keepReading(prior, { environmentId, reading }, Date.parse(second));
  expect(next.reading).toEqual(login);
  expect(next.receivedAt).toBe(first);
  expect(next.failedSince.login).toEqual({ at: second, why: "another login answered" });
});

it("an answer whose read time stands still changes nothing for three minutes", () => {
  const recordedAt = "2026-12-26T08:01:30.000Z";
  const threadId = ThreadId.make("mcp:launch:" + "a".repeat(64));
  const reading: LoginReading = {
    ...login,
    initiatives: [
      {
        ...initiative,
        pieces: [
          {
            ...desk,
            startedAt: recordedAt,
            ranAt: recordedAt,
            recorded: { at: recordedAt, what: "run" },
          },
        ],
      },
    ],
    chats: [
      {
        threadId,
        title: "Sidebar",
        working: false,
        at: first,
        asks: { text: "Proceed?", askedAt: first },
      },
    ],
  };
  const answer = { environmentId, reading };
  const original = keepReading(empty, answer, Date.parse(first));
  const kept = keepReading(original, answer, Date.parse(second));
  expect(kept).toBe(original);
  expect(kept.failedSince).toEqual({});
  const input: JudgeInput = {
    logins: [{ environmentId, label: "Work", linked: true, readable: true, tooOld: false, kept }],
    entries: [],
    told: new Map(),
  };
  const now = Date.parse("2026-12-26T10:01:30.000Z");
  const noChats = { work: [], cards: [], since: 0 };
  const fresh = listText({ ...input, now, ...noChats }, { lines: 15 });
  expect(fresh.lines.find((line) => line.key.includes(threadId))?.text).toContain(
    'asks "Proceed?"',
  );
  expect(fresh.text).not.toContain("Can't tell");
  expect(nextListMessage(judge(input, now).upcoming, null, now)).toMatchObject({
    items: [{ piece: { environmentId, initiative: "review", part: "desk" }, dueAt: now }],
  });
  const staleAt = Date.parse(fourth);
  expect(keepReading(kept, answer, staleAt)).toBe(original);
  const stale = listText({ ...input, now: staleAt, ...noChats, view: "all" }, { lines: 15 });
  expect(stale.coverage).toContain("Can't tell: Work since");
  expect(stale.lines.find(({ text }) => text.startsWith("Review"))?.text).toContain(
    "Can't tell since",
  );
});

it("an answer with an older timestamp is not a reading", () => {
  const reading = { ...login, readAt: "2026-12-25T10:00:00Z" };
  const next = keepReading(
    prior,
    { environmentId, reading: { ...reading, chats: [] } },
    Date.parse(second),
  );
  expect(next).toBe(prior);
  expect(next.failedSince).toEqual({});
});

it.each([
  ["missing piece", [{ ...initiative, pieces: [] }]],
  ["missing initiative", []],
] as const)("keeps the whole open initiative on a %s until it closes", (_, initiatives) => {
  const next = read(prior, second, { initiatives });
  expect(next.reading?.initiatives).toEqual([initiative]);
  expect(next.failedSince["initiative:review"]?.at).toBe(second);
  const closed = read(next, third, {
    initiatives: [],
    closedEarlier: [{ slug: "review", at: third }],
  });
  expect(closed.reading?.initiatives).toEqual([]);
  expect(closed.failedSince).toEqual({});
  expect(
    read(next, third, { initiatives: [{ ...initiative, closed: true, pieces: [] }] }).reading
      ?.initiatives[0]?.pieces,
  ).toEqual([]);
});

it("remembers the first error per source and replaces recovered sources whole", () => {
  const failed = [
    { source: "chats", why: "busy" },
    { source: "branches:desk", why: "disk" },
  ];
  const next = read(prior, second, {
    failed,
    chats: [],
    leftOut: { chats: 0, calls: 0, ready: 0 },
    initiatives: [
      {
        ...initiative,
        pieces: [
          { ...desk, title: "Bad" },
          { ...desk, part: "other", repo: "other" },
        ],
      },
    ],
  });
  expect(next.reading?.initiatives[0]?.pieces).toEqual([
    desk,
    { ...desk, part: "other", repo: "other" },
  ]);
  expect(next.reading?.chats).toEqual(login.chats);
  expect(next.reading?.leftOut.chats).toBe(2);
  const again = read(next, third, {
    failed: [
      { source: "chats", why: "later" },
      { source: "initiatives", why: "folder" },
    ],
    initiatives: [],
  });
  expect(again.failedSince.chats).toEqual({ at: second, why: "busy" });
  expect(again.reading?.initiatives).toEqual(next.reading?.initiatives);
  const recovered = read(again, fourth, {
    chats: [],
    initiatives: [],
    closedEarlier: [{ slug: "review", at: third }],
  });
  expect(recovered.failedSince).toEqual({});
  expect(recovered.reading?.chats).toEqual([]);
});

const pieceRead = (kept: KeptReading, at: string, patch: Partial<PieceFacts>) =>
  read(kept, at, { initiatives: [{ ...initiative, pieces: [{ ...desk, ...patch }] }] });
const piece = (kept: KeptReading) => kept.reading?.initiatives[0]?.pieces[0];

it("holds the earliest merge and start through rotation until a strictly later run", () => {
  const merged = { at: second, reason: "merged", by: "branch" } as const;
  const a = pieceRead(prior, second, {
    finished: merged,
    ranAt: second,
    recorded: { at: second, what: "merge" },
  });
  const b = pieceRead(a, third, {
    startedAt: third,
    ranAt: null,
    recorded: null,
    finished: { ...merged, at: third, by: "ledger" },
  });
  expect(piece(b)).toMatchObject({
    startedAt: first,
    ranAt: second,
    recorded: { at: second, what: "merge" },
    finished: merged,
  });
  expect(piece(pieceRead(b, fourth, {}))?.finished).toEqual(merged);
  expect(piece(pieceRead(b, fourth, { ranAt: fourth, finished: merged }))?.finished).toBeNull();
});

it.each(["closed", "dropped"] as const)(
  "does not carry a %s finish into the next reading",
  (reason) => {
    const ended = pieceRead(prior, second, { finished: { at: second, reason, by: "ledger" } });
    expect(piece(ended)?.finished).toEqual({ at: second, reason, by: "ledger" });
    expect(piece(pieceRead(ended, third, {}))?.finished).toBeNull();
  },
);

it.each([{ checks: "passed" }, { state: "closed" }, { head: "sha" }])(
  "records $checks $state $head at sync, ignoring first sight and updatedAt alone",
  (change) => {
    const request = {
      url: "https://example.org/1",
      state: "open",
      checks: "pending",
      head: null,
      syncedAt: first,
      updatedAt: first,
    };
    const a = pieceRead(prior, second, { request });
    const comment = { ...request, syncedAt: second, updatedAt: second };
    const b = pieceRead(a, third, { request: comment });
    expect(piece(a)?.recorded).toEqual(desk.recorded);
    expect(piece(b)?.recorded).toEqual(desk.recorded);
    const c = pieceRead(b, fourth, { request: { ...comment, ...change, syncedAt: third } });
    expect(piece(c)?.recorded?.at).toBe(third);
    expect(c.requests).toEqual({
      [request.url]: { state: "open", checks: "pending", head: null, ...change, changedAt: third },
    });
  },
);
