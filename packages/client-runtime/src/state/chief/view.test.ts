import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ChiefCard,
  type CoordinatorThreadRecord,
  type ReadyToTryItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ResolvedChief } from "./resolve.ts";
import {
  chiefRow,
  comingUp,
  finishedByDay,
  notMoving,
  openQuestions,
  underWay,
  type WorkspaceWork,
} from "./view.ts";

const NOW = "2026-12-28T12:00:00.000Z";
const env = EnvironmentId.make("devbox");

const chief: ResolvedChief = {
  environmentId: env,
  threadId: ThreadId.make("chief"),
  profile: {
    on: true,
    createdAt: "2026-12-01T09:00:00.000Z",
    maySettings: false,
    notify: "questions",
  },
  connected: true,
};

function card(id: string, overrides: Partial<ChiefCard> = {}): ChiefCard {
  return {
    id,
    kind: "question",
    workspaceId: "work",
    from: "Review Desk",
    short: `Short ${id}`,
    text: "Ship it?",
    why: "It is ready.",
    options: [
      { key: "yes", label: "Yes", means: [] },
      { key: "no", label: "No", means: [] },
    ],
    otherwise: null,
    askAgainAt: "2026-12-29T09:00:00.000Z",
    irreversible: false,
    refs: [],
    askedAt: "2026-12-28T09:00:00.000Z",
    status: "open",
    laterUntil: null,
    answer: null,
    always: null,
    draft: null,
    ...overrides,
  };
}

const ready: ReadyToTryItem = {
  threadId: ThreadId.make("ready"),
  threadTitle: "Notes",
  source: "report",
  failed: false,
  what: "Edit notes",
  how: null,
  link: null,
  installedOn: [],
  reportedAt: NOW,
  doneAt: null,
  agedOutAt: null,
  settled: false,
};

const unknown = {
  value: null,
  source: "rucode-events",
  observedAt: NOW,
  budgetSeconds: null,
} as const;

function driver(
  id: string,
  overrides: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord {
  return {
    threadId: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    title: `Driver: ${id}`,
    link: {
      threadId: ThreadId.make(id),
      overseerThreadId: ThreadId.make("coordinator"),
      reason: "dispatch-driver",
      createdAt: "2026-12-28T10:00:00.000Z",
      createdBy: "auto",
      releasedAt: null,
    },
    provider: unknown,
    helpers: unknown,
    status: unknown,
    stage: unknown,
    health: "ok",
    group: "on-track",
    waitingOn: unknown,
    nextExpected: unknown,
    spend: unknown,
    run: unknown,
    progress: unknown,
    pullRequests: unknown,
    stageClaim: null,
    hold: null,
    lastHeardAt: NOW,
    ...overrides,
  };
}

const stopped = (id: string, lastHeardAt: string) =>
  driver(id, {
    status: {
      value: { threadStatus: "idle", update: null, needs: "nothing" },
      source: "status-tool",
      observedAt: lastHeardAt,
      budgetSeconds: null,
    },
    lastHeardAt,
  });

const workspace = (
  workspaceId: string,
  threads: ReadonlyArray<CoordinatorThreadRecord>,
): WorkspaceWork => ({ workspaceId, environmentId: env, snapshot: { threads } });

const row = (input: Partial<Parameters<typeof chiefRow>[0]>) =>
  chiefRow({ chief, cards: [], ready: [], underWay: [], now: NOW, ...input });

describe("chiefRow", () => {
  it("shows one question's short line and no number", () => {
    expect(row({ cards: [card("a")], ready: [ready] })).toEqual({
      line: "question",
      text: "Short a",
      count: null,
    });
  });

  it("numbers more than one question", () => {
    expect(row({ cards: [card("a"), card("b")] }).count).toBe(2);
  });

  it("shows the offline line with the last known values", () => {
    expect(row({ chief: { ...chief, connected: false }, cards: [card("a"), card("b")] })).toEqual({
      line: "offline",
      text: "Short a",
      count: 2,
    });
  });

  it("shows ready work before under way when there are no questions", () => {
    expect(row({ ready: [ready, { ...ready, doneAt: NOW }], underWay: [{ items: [{}] }] })).toEqual(
      { line: "ready", text: "1", count: null },
    );
  });

  it("shows how much is under way when nothing else matches", () => {
    expect(row({ underWay: [{ items: [{}, {}] }, { items: [{}] }] })).toEqual({
      line: "under-way",
      text: "3",
      count: null,
    });
  });

  it("says set up before there is a Chief and off when it is switched off", () => {
    expect(row({ chief: null }).line).toBe("set-up");
    expect(row({ chief: { ...chief, profile: { ...chief.profile, on: false } } }).line).toBe("off");
  });
});

describe("openQuestions", () => {
  it("orders by the automatic answer, then age, and leaves out hidden and overtaken cards", () => {
    const at = (time: string) => ({ optionKey: "yes", at: time });
    const result = openQuestions(
      [
        card("undated-new", { askedAt: "2026-12-28T10:00:00.000Z" }),
        card("undated-old", { askedAt: "2026-12-28T08:00:00.000Z" }),
        card("tonight", { otherwise: at("2026-12-28T23:00:00.000Z") }),
        card("soon", { otherwise: at("2026-12-28T13:00:00.000Z") }),
        card("hidden", { status: "hidden" }),
        card("overtaken", { status: "overtaken" }),
        card("put-off", { status: "later", laterUntil: "2026-12-29T08:00:00.000Z" }),
      ],
      NOW,
    );
    expect(result.current.map((item) => item.id)).toEqual([
      "soon",
      "tonight",
      "undated-old",
      "undated-new",
    ]);
    expect(result.later.map((item) => item.id)).toEqual(["put-off"]);
  });
});

describe("notMoving and underWay", () => {
  it.each([
    { name: "after the last activity", lastHeardAt: "2026-12-28T11:50:00.000Z", hold: null },
    {
      name: "after a hold expires",
      lastHeardAt: "2026-12-28T11:30:00.000Z",
      hold: { until: "2026-12-28T11:50:00.000Z", reason: "Wait for the release", setBy: "person" },
    },
  ] as const)(
    "moves work nobody has been on for ten minutes $name to not moving",
    ({ lastHeardAt, hold }) => {
      const input = {
        workspaces: [workspace("work", [{ ...stopped("Fix sync", lastHeardAt), hold }])],
        now: NOW,
      };
      expect(notMoving(input)).toEqual([
        {
          key: "devbox:Fix sync",
          workspaceId: "work",
          name: "Fix sync",
          reason: "nobody",
          since: "2026-12-28T11:50:00.000Z",
        },
      ]);
      expect(underWay(input)).toEqual([]);
    },
  );

  it.each([
    { lastHeardAt: "2026-12-28T11:50:00.001Z", hold: null },
    {
      lastHeardAt: "2026-12-28T11:30:00.000Z",
      hold: {
        until: "2026-12-28T11:51:00.000Z",
        reason: "Wait for the release",
        setBy: "person",
      },
    },
  ] satisfies ReadonlyArray<{ lastHeardAt: string; hold: CoordinatorThreadRecord["hold"] }>)(
    "keeps work under way before it has been able to start for ten minutes ($lastHeardAt)",
    ({ lastHeardAt, hold }) => {
      const input = {
        workspaces: [workspace("work", [{ ...stopped("Fix sync", lastHeardAt), hold }])],
        now: NOW,
      };
      expect(notMoving(input)).toEqual([]);
      expect(underWay(input)).toEqual([
        {
          workspaceId: "work",
          items: [
            {
              key: "devbox:Fix sync",
              environmentId: "devbox",
              threadId: "Fix sync",
              name: "Fix sync",
              progress: { kind: "running", minutes: 120 },
              troubled: false,
            },
          ],
        },
      ]);
    },
  );

  it.each([
    {
      name: "before thirty minutes",
      states: ["open"],
      now: "2026-12-28T11:59:59.999Z",
      stalled: false,
    },
    { name: "at thirty minutes", states: ["open"], now: NOW, stalled: true },
    { name: "no pull request", states: [], now: NOW, stalled: true },
    { name: "a closed pull request", states: ["closed"], now: NOW, stalled: true },
    { name: "a merged replacement", states: ["closed", "merged"], now: NOW, stalled: false },
    { name: "a remaining open pull request", states: ["merged", "open"], now: NOW, stalled: true },
  ] as const)("checks an unmerged part with $name", ({ states, now, stalled }) => {
    const since = "2026-12-28T11:30:00.000Z";
    const readyToMerge = driver("Fix sync", {
      stage: {
        ...unknown,
        value: { stage: "ready-to-merge", step: null, stageSource: "dispatch" },
        source: "dispatch-feed",
        observedAt: since,
      },
      pullRequests: {
        ...unknown,
        value: states.map((state, index) => ({
          number: index + 1,
          title: "Fix sync",
          repository: "owner/rucode",
          state,
          checks: "passing",
          url: `https://example.com/pull/${index + 1}`,
        })),
      },
    });
    expect(notMoving({ workspaces: [workspace("work", [readyToMerge])], now })).toEqual(
      stalled
        ? [
            {
              key: "devbox:Fix sync",
              workspaceId: "work",
              name: "Fix sync",
              reason: "unmerged",
              since,
            },
          ]
        : [],
    );
  });

  it("leaves out finished work even when a linked server still reports it", () => {
    const own = workspace("work", [driver("Live"), driver("Also done", { settledAt: NOW })]);
    const peer: WorkspaceWork = {
      workspaceId: "personal",
      environmentId: EnvironmentId.make("laptop"),
      snapshot: {
        threads: [],
        remoteThreads: [
          {
            environmentId: env,
            environmentLabel: "Devbox",
            threadId: ThreadId.make("Also done"),
            title: "Also done",
            stage: "building",
            waitingOn: null,
            question: null,
            pullRequests: [],
            spendUsd: null,
            reportedAt: "2026-12-28T11:50:00.000Z",
          },
        ],
      },
    };
    expect(underWay({ workspaces: [peer, own], now: NOW })).toEqual([
      {
        workspaceId: "work",
        items: [
          {
            key: "devbox:Live",
            environmentId: "devbox",
            threadId: "Live",
            name: "Live",
            progress: { kind: "running", minutes: 120 },
            troubled: false,
          },
        ],
      },
    ]);
  });

  it("shows the overrun past the plan first, and a running time without an estimate", () => {
    const over = driver("Over", {
      budget: {
        highMinutes: 60,
        highUsd: 10,
        activeMinutes: 90,
        spentUsd: 4,
        finishedShare: 0.5,
      },
      lastHeardAt: "2026-12-28T11:00:00.000Z",
    });
    const items = underWay({
      workspaces: [workspace("work", [driver("Unplanned"), over])],
      now: NOW,
    })[0]?.items;
    expect(items?.map((item) => item.name)).toEqual(["Over", "Unplanned"]);
    expect(items?.[0]?.progress).toEqual({
      kind: "bar",
      timeLeft: 0,
      moneyLeft: 0.6,
      workLeft: 0.5,
      overMinutes: 30,
      overUsd: 0,
      pastPlan: true,
      spendingFaster: false,
    });
    expect(items?.[1]?.progress).toEqual({ kind: "running", minutes: 120 });
  });
});

describe("comingUp", () => {
  const entry = (id: string, at: string) =>
    ({ id, at, title: id, kind: "reminder", cardId: null, workspaceId: null }) as const;

  it("drops due and past reminders and merges put-off cards in time order", () => {
    const next = entry("next", "2026-12-28T12:00:00.001Z");
    const scheduled = {
      id: "scheduled",
      at: "2026-12-29T09:00:00.000Z",
      title: "Scheduled question",
      kind: "question",
      cardId: "already-listed",
      workspaceId: "work",
    } as const;
    expect(
      comingUp({
        comingUp: [scheduled, entry("passed", "2026-12-28T11:00:00.000Z"), next, entry("due", NOW)],
        cards: [
          card("already-listed", { status: "later", laterUntil: "2026-12-29T09:00:00.000Z" }),
          card("put-off", { status: "later", laterUntil: "2026-12-28T18:00:00.000Z" }),
        ],
        now: NOW,
      }),
    ).toEqual([
      next,
      {
        id: "put-off",
        at: "2026-12-28T18:00:00.000Z",
        title: "Short put-off",
        kind: "question",
        cardId: "put-off",
        workspaceId: "work",
      },
      scheduled,
    ]);
  });
});

describe("finishedByDay", () => {
  it("groups by the day in the person's time zone", () => {
    const finished = (id: string, at: string) => ({
      id,
      at,
      title: id,
      environmentId: env,
      threadId: ThreadId.make(id),
    });
    const result = finishedByDay({
      finished: Object.freeze([
        finished("late", "2026-12-28T03:00:00.000Z"),
        finished("early", "2026-12-27T15:00:00.000Z"),
        finished("today", "2026-12-28T15:00:00.000Z"),
      ]),
      timeZone: "America/New_York",
    });
    expect(result.map(({ day, items }) => [day, items.map((item) => item.id)])).toEqual([
      ["2026-12-27", ["early", "late"]],
      ["2026-12-28", ["today"]],
    ]);
  });
});
