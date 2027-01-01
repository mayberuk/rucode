import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard } from "@t3tools/contracts/chief";
import { describe, expect, it } from "vite-plus/test";

import { birdsEyeSections, type BirdsEyeWork } from "./birdsEye.logic";

const HOME = EnvironmentId.make("home");
const SHED = EnvironmentId.make("shed");
const NOW = "2026-01-10T12:00:00Z";
const SINCE = Date.parse("2026-01-10T09:00:00Z");

function card(
  id: string,
  askedAt: string,
  overrides: Partial<ChiefCard> = {},
  environmentId = HOME,
): ChiefCard {
  return {
    id,
    kind: "question",
    workspaceId: environmentId,
    short: id,
    text: id,
    refs: [{ environmentId, kind: "thread", id: `chat-${id}` }],
    askedAt,
    status: "open",
    laterUntil: null,
    otherwise: null,
    ...overrides,
  } as ChiefCard;
}

const day = (n: number) => `2026-01-0${n}T08:00:00Z`;
const cards = [
  card("c6", day(6)),
  card("c2", day(2), { checking: true }),
  card("c4", day(4), {}, SHED),
  card("c1", day(1)),
  card("c5", day(5)),
  card("c3", day(3)),
  card("draft", day(1), { kind: "message" }),
  card("answered", day(1), { status: "answered" }),
];

function work(
  key: string,
  place: BirdsEyeWork["place"],
  overrides: Partial<BirdsEyeWork> = {},
): BirdsEyeWork {
  return {
    key,
    title: key,
    place,
    environmentId: HOME,
    reportedBy: HOME,
    stage: "",
    pullRequest: "",
    expectedAt: null,
    heardAt: NOW,
    ...overrides,
  };
}

const input: Parameters<typeof birdsEyeSections>[0] = {
  chief: { environmentId: HOME, lostSince: null },
  lost: new Map(),
  connecting: new Set(),
  connected: new Set([HOME, SHED]),
  snapshot: { cards, comingUp: [], done: [], finished: [] },
  work: [
    work("undated", "moving"),
    work("later", "moving", { expectedAt: "2026-01-10T14:00:00Z" }),
    work("sooner", "moving", { expectedAt: "2026-01-10T13:00:00Z", environmentId: SHED }),
    work("stuck", "still", { heardAt: "2026-01-10T11:00:00Z" }),
    work("stuckLonger", "still", { heardAt: "2026-01-10T03:00:00Z", reportedBy: SHED }),
  ],
  workLoading: false,
  ready: [{ environmentId: SHED, threadId: ThreadId.make("tried") }],
  readyLoading: false,
  shown: [],
  now: NOW,
};

const summary = (view: ReturnType<typeof birdsEyeSections>) => ({
  offline: view.offline,
  waiting: view.waiting.lines.map(({ id }) => id),
  more: view.waiting.more,
  loading: view.waiting.loading,
  notMoving: view.notMoving.lines.map(({ key }) => key),
  running: view.running.lines.map(({ key }) => key),
  ready: view.done.ready.length,
});

describe("birdsEyeSections", () => {
  it.each([
    {
      name: "oldest five questions, soonest running and longest quiet first",
      change: {},
      expected: {
        offline: [],
        waiting: ["c1", "c2", "c3", "c4", "c5"],
        more: true,
        loading: false,
        notMoving: ["stuckLonger", "stuck"],
        running: ["sooner", "later", "undated"],
        ready: 1,
      },
    },
    {
      name: "shown lines keep their places when one leaves and the next goes to the end",
      change: {
        shown: ["c6", "c1", "c2", "c3", "c4"],
        snapshot: {
          ...input.snapshot!,
          cards: cards.filter(({ id }) => id !== "c2"),
        },
      },
      expected: {
        offline: [],
        waiting: ["c6", "c1", "c3", "c4", "c5"],
        more: false,
        loading: false,
        notMoving: ["stuckLonger", "stuck"],
        running: ["sooner", "later", "undated"],
        ready: 1,
      },
    },
    {
      name: "a lost login takes its questions, work and results with it",
      change: { lost: new Map([[SHED, SINCE]]) },
      expected: {
        offline: [{ environmentId: SHED, since: SINCE }],
        waiting: ["c1", "c2", "c3", "c5", "c6"],
        more: false,
        loading: false,
        notMoving: ["stuck"],
        running: ["later", "undated"],
        ready: 0,
      },
    },
    {
      name: "a login that is still connecting is left out without calling it offline",
      change: { connecting: new Set([SHED]) },
      expected: {
        offline: [],
        waiting: ["c1", "c2", "c3", "c5", "c6"],
        more: false,
        loading: false,
        notMoving: ["stuck"],
        running: ["later", "undated"],
        ready: 0,
      },
    },
    {
      name: "with Chief's server lost only its offline line is left",
      change: { chief: { environmentId: HOME, lostSince: SINCE } },
      expected: {
        offline: [{ environmentId: HOME, since: SINCE }],
        waiting: [],
        more: false,
        loading: false,
        notMoving: [],
        running: [],
        ready: 0,
      },
    },
    {
      name: "no cards is an empty list, not a loading one",
      change: { snapshot: { ...input.snapshot!, cards: [] }, work: [], ready: [] },
      expected: {
        offline: [],
        waiting: [],
        more: false,
        loading: false,
        notMoving: [],
        running: [],
        ready: 0,
      },
    },
    {
      name: "before the first snapshot the questions are loading",
      change: { snapshot: null, work: [], ready: [] },
      expected: {
        offline: [],
        waiting: [],
        more: false,
        loading: true,
        notMoving: [],
        running: [],
        ready: 0,
      },
    },
  ])("$name", ({ change, expected }) => {
    expect(summary(birdsEyeSections({ ...input, ...change }))).toEqual(expected);
  });

  it("keeps a question that is being checked in its place", () => {
    const { lines } = birdsEyeSections(input).waiting;
    expect(lines[1]).toMatchObject({ id: "c2", checking: true });
  });

  it("leaves out stuck work whose chat already waits for an answer", () => {
    const stuck = (id: string) =>
      work(scopedThreadKey(scopeThreadRef(HOME, ThreadId.make(id))), "still");
    const view = birdsEyeSections({
      ...input,
      snapshot: {
        ...input.snapshot!,
        cards: [card("asked", day(1)), card("closed", day(1), { status: "answered" })],
      },
      work: [stuck("chat-asked"), stuck("chat-closed")],
    });
    expect(view.notMoving.lines.map(({ key }) => key)).toEqual([stuck("chat-closed").key]);
  });

  it("hides only the chat a question's row shows, not every chat it refers to", () => {
    const stuck = (id: string) =>
      work(scopedThreadKey(scopeThreadRef(HOME, ThreadId.make(id))), "still");
    const both = card("asked", day(1), {
      refs: ["chat-asked", "chat-also"].map((id) => ({
        environmentId: HOME,
        kind: "thread" as const,
        id,
      })),
    });
    const view = birdsEyeSections({
      ...input,
      snapshot: { ...input.snapshot!, cards: [both] },
      work: [stuck("chat-asked"), stuck("chat-also")],
    });
    expect(view.notMoving.lines.map(({ key }) => key)).toEqual([stuck("chat-also").key]);
  });

  it("says which chat a row is only where two listed rows carry the same name", () => {
    const row = (key: string, title: string, place: BirdsEyeWork["place"], chatTitle: string) =>
      work(key, place, { title, chatTitle });
    const view = birdsEyeSections({
      ...input,
      work: [
        row("export", "Export invoices", "moving", "Invoice export"),
        row("tests", "Export invoices", "still", "Invoice tests"),
        row("sidebar", "Keep the sidebar still", "moving", "Sidebar rename"),
      ],
    });
    expect(
      [...view.running.lines, ...view.notMoving.lines].map(({ key, chatTitle }) => [
        key,
        chatTitle,
      ]),
    ).toEqual([
      ["export", "Invoice export"],
      ["sidebar", ""],
      ["tests", "Invoice tests"],
    ]);
  });
});
