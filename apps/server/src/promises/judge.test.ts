import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  Decision,
  KeptReading,
  LoginReading,
  PieceFacts,
  PieceWaits,
  PromiseEntry,
  PromiseLink,
  WorkInitiative,
} from "@t3tools/contracts/promises";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { judge, nextListMessage, waitRefusal, type JudgeInput, type Quiet } from "./judge.ts";

const environmentId = "home" as EnvironmentId;
const setBy = "coordinator" as ThreadId;
const utc = (day: number, time: string) => `2026-12-${day}T${time}Z`;
const ms = (day: number, time: string) => Date.parse(utc(day, time));
const iso = (epochMillis: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMillis));
const local = (day: number, hour: number, minute = 0) =>
  DateTime.formatIso(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 12, day, hour, minute },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );
const approval = utc(26, "16:48:18");
const ref = (part: string) => ({ environmentId, initiative: "review-desk", part });

function agreedPiece(part: string, overrides: Partial<PieceFacts> = {}): PieceFacts {
  return {
    part,
    title: part[0]!.toUpperCase() + part.slice(1),
    repo: "sezzle/reviewdesk",
    repoFound: true,
    stage: 1,
    status: "specced",
    dependsOn: [],
    planned: true,
    agreed: { at: approval, by: null, text: null, outOfDate: false },
    startedAt: null,
    recorded: { at: approval, what: "approved" },
    ranAt: null,
    finished: null,
    request: null,
    marks: { built: { state: "no" }, merged: { state: "no" }, released: { state: "no" } },
    ...overrides,
  };
}

type Wait = PieceWaits["waits"][number];

function wait(setAt: string, until: string, overrides: Partial<Wait> = {}): Wait {
  return { reason: "your-answer", setAt, until, setBy, ...overrides };
}

function waits(part: string, first: Wait, ...rest: Wait[]): PieceWaits {
  return { part, initiative: "review-desk", firstSetAt: first.setAt, waits: [first, ...rest] };
}

function input(
  now: number,
  pieces: ReadonlyArray<PieceFacts>,
  options: {
    waits?: ReadonlyArray<PieceWaits>;
    failures?: KeptReading["failedSince"];
    failed?: LoginReading["failed"];
    receivedAt?: string;
    noReading?: boolean;
    linked?: boolean;
    readable?: boolean;
    tooOld?: boolean;
    paused?: WorkInitiative["paused"];
    lastEventAt?: string;
    entries?: JudgeInput["entries"];
    told?: JudgeInput["told"];
  } = {},
): JudgeInput {
  const readAt = options.receivedAt ?? iso(now);
  return {
    logins: [
      {
        environmentId,
        label: "Home",
        linked: options.linked ?? true,
        readable: options.readable ?? true,
        tooOld: options.tooOld ?? false,
        kept: {
          receivedAt: options.noReading ? null : readAt,
          linkedSince: approval,
          failedSince: options.failures ?? {},
          requests: {},
          reading: options.noReading
            ? null
            : {
                environmentId,
                label: "Home",
                readAt,
                version: "1",
                failed: options.failed ?? [],
                initiatives: [
                  {
                    slug: "review-desk",
                    title: "Review desk",
                    lastEventAt: options.lastEventAt ?? approval,
                    paused: options.paused ?? "no",
                    closed: false,
                    pieces,
                  },
                ],
                closedEarlier: [],
                waits: options.waits ?? [],
                chats: [],
                calls: [],
                ready: [],
                readyLostBefore: null,
                leftOut: { chats: 0, calls: 0, ready: 0 },
              },
        },
      },
    ],
    entries: options.entries ?? [],
    told: options.told ?? new Map(),
  };
}

function warningTimes(result: ReturnType<typeof judge>) {
  return result.upcoming.map(({ piece, source, nth, dueAt }) => ({
    item: piece?.part ?? source,
    nth,
    dueAt,
  }));
}

const pieceLink = (part: string, ask?: number): PromiseLink => ({
  environmentId,
  kind: "piece",
  id: `review-desk/${part}`,
  ...(ask === undefined ? {} : { ask }),
});
const initiativeLink: PromiseLink = { environmentId, kind: "initiative", id: "review-desk" };

function decision(what: Decision["what"], overrides: Partial<Decision> = {}): Decision {
  return { id: what, what, at: approval, links: [], messages: [], ...overrides };
}

function entry(
  id: string,
  links: ReadonlyArray<PromiseLink>,
  decisions: ReadonlyArray<Decision> = [],
  open = true,
  asks: PromiseEntry["asks"] = [],
): JudgeInput["entries"][number] {
  return {
    open,
    entry: { id, name: id, links, decisions, asks, messages: [], createdAt: approval },
  };
}

const marks: PieceFacts["marks"] = {
  built: { state: "yes" },
  merged: { state: "yes" },
  released: { state: "cannot-tell" },
};
const merged = { at: utc(26, "18:00:00"), reason: "merged", by: "ledger" } as const;
const desk = agreedPiece("desk");
const late = ms(26, "19:00:00");
const laterWait = waits("desk", wait(approval, utc(26, "23:00:00")));

describe("judge", () => {
  it.each([
    {
      name: "can't tell takes precedence over a merge",
      piece: agreedPiece("desk", { finished: merged, marks }),
      options: { failures: { feed: { at: utc(26, "18:00:00"), why: "unreadable" } } },
      state: "cant-tell",
      phrase: "can't tell since",
    },
    {
      name: "finished takes precedence over a decision",
      piece: agreedPiece("desk", { repo: "rucode", finished: merged, marks }),
      options: { entries: [entry("ask", [], [decision("park", { piece: ref("desk") })])] },
      state: "finished",
      phrase: "built, merged, can't tell if released",
    },
    {
      name: "names the version that released a merged piece",
      piece: agreedPiece("desk", {
        repo: "rucode",
        finished: merged,
        marks: { ...marks, released: { state: "yes", detail: "v1.2.0" } },
      }),
      options: {},
      state: "finished",
      phrase: "built, merged, released in v1.2.0",
    },
    {
      name: "shows uncertainty for a previous reading with a negative release mark",
      piece: agreedPiece("desk", {
        repo: "rucode",
        finished: merged,
        marks: { ...marks, released: { state: "no" } },
      }),
      options: {},
      state: "finished",
      phrase: "built, merged, can't tell if released",
    },
    {
      name: "shows when releases for a merged piece are untracked",
      piece: agreedPiece("desk", { finished: merged, marks }),
      options: {},
      state: "finished",
      phrase: "built, merged, release not tracked, no pull request found",
    },
    {
      name: "a decision takes precedence over an out-of-date approval",
      piece: agreedPiece("desk", { agreed: { ...desk.agreed!, outOfDate: true } }),
      options: { entries: [entry("ask", [], [decision("park", { piece: ref("desk") })])] },
      state: "parked",
      phrase: "parked by you on",
    },

    {
      name: "no approval takes precedence over a wait",
      piece: agreedPiece("desk", { agreed: null, recorded: null }),
      options: { waits: [laterWait] },
      state: "not-agreed",
      phrase: "plan written, no yes recorded",
    },
    {
      name: "an unplanned piece still says no yes recorded",
      piece: agreedPiece("desk", { planned: false, agreed: null, recorded: null }),
      options: {},
      state: "not-agreed",
      phrase: 'Review desk, "Desk": no yes recorded.',
    },
    {
      name: "a wait takes precedence over a quiet dependency",
      piece: agreedPiece("desk", { dependsOn: ["layout"] }),
      options: { waits: [laterWait] },
      state: "held",
      phrase: "waiting for your answer",
    },
    {
      name: "a quiet dependency takes precedence over own quiet",
      piece: agreedPiece("desk", { dependsOn: ["layout"] }),
      options: {},
      state: "after",
      phrase: "after Layout",
    },

    {
      name: "a started piece with an out-of-date approval still moves",
      piece: agreedPiece("desk", {
        agreed: { ...desk.agreed!, outOfDate: true },
        startedAt: approval,
        recorded: { at: utc(26, "18:30:00"), what: "gate passed" },
      }),
      options: {},
      state: "moving",
      phrase: "gate passed",
      dueAt: ms(26, "20:30:00"),
    },
  ])("$name", ({ piece, options, state, phrase, dueAt }) => {
    const result = judge(input(late, [piece, agreedPiece("layout")], options), late);
    expect(result.pieces[0]?.state).toBe(state);
    expect(result.pieces[0]?.line.toLowerCase()).toContain(phrase.toLowerCase());
    expect(warningTimes(result).filter(({ item }) => item === "desk")).toEqual(
      dueAt === undefined ? [] : [{ item: "desk", nth: 1, dueAt }],
    );
  });

  it("an approval that is out of date warns nobody", () => {
    const stale = agreedPiece("desk", { agreed: { ...desk.agreed!, outOfDate: true } });
    for (const options of [{}, { waits: [laterWait] }]) {
      const result = judge(input(late, [stale], options), late);
      expect(result.pieces[0]?.state).toBe("needs-yes-again");
      expect(result.pieces[0]?.line).toContain("needs a yes again");
      expect(result.upcoming).toEqual([]);
    }
  });

  it("a started piece without a yes is judged like an agreed one", () => {
    const started = agreedPiece("desk", { agreed: null, startedAt: approval, recorded: null });
    const result = judge(input(late, [started]), late);
    expect(result.pieces[0]?.state).toBe("quiet");
    expect(result.pieces[0]?.line).toContain("started, no yes recorded");
    expect(warningTimes(result)).toEqual([{ item: "desk", nth: 1, dueAt: ms(26, "18:48:18") }]);
  });

  it.each([
    ["dropped", "dropped"],
    ["closed", "closed, no merge found"],
  ] as const)("shows the ledger's %s reason without merge marks", (reason, phrase) => {
    const piece = agreedPiece("desk", { finished: { ...merged, reason }, marks });
    const result = judge(input(late, [piece]), late);
    expect(result.pieces.map(({ state, line }) => [state, line])).toEqual([
      ["finished", `Review desk, "Desk": ${phrase}.`],
    ]);
    expect(result.upcoming).toEqual([]);
  });

  it("a piece that waits on one being worked on is told at two hours", () => {
    const key = JSON.stringify(["home", "review-desk", "desk", approval, null]);
    const extension = agreedPiece("extension", { stage: 2, dependsOn: ["desk", "layout"] });
    const firstDue = ms(26, "18:48:18");
    const secondDue = ms(26, "20:48:18");
    const cases = [
      [ms(26, "18:48:17"), [], "moving", 1, firstDue, false],
      [firstDue, [], "quiet", 1, firstDue, true],
      [ms(26, "20:48:17"), [firstDue], "quiet", 2, secondDue, false],
      [secondDue, [firstDue], "quiet", 2, secondDue, true],
      [ms(27, "20:48:18"), [firstDue, secondDue], "quiet", null, null, false],
    ] as const;

    for (const [now, told, state, nth, dueAt, due] of cases) {
      const layout = agreedPiece("layout", {
        startedAt: approval,
        recorded: { at: iso(now - 600_000), what: "gate passed" },
      });
      const result = judge(
        input(now, [agreedPiece("desk", { dependsOn: ["layout"] }), layout, extension], {
          told: new Map([[key, told]]),
          lastEventAt: layout.recorded!.at,
        }),
        now,
      );
      expect(result.pieces.map((piece) => piece.state)).toEqual([state, "moving", "after"]);
      expect(result.upcoming.filter(({ piece }) => piece?.part !== "layout")).toEqual(
        nth === null
          ? []
          : [
              expect.objectContaining({
                piece: ref("desk"),
                key,
                nth,
                quietSince: ms(26, "16:48:18"),
                dueAt,
              }),
            ],
      );
      const message = nextListMessage(result.upcoming, null, now);
      if (due)
        expect("items" in message && message.items.map(({ piece }) => piece)).toEqual([
          ref("desk"),
        ]);
      else expect("at" in message && message.at).toBe(dueAt ?? now + 6_600_000);
    }
  });

  it("work under another branch name is told as nothing recorded", () => {
    const now = Date.parse(local(26, 19));
    const lastRecorded = local(26, 16, 48);
    const result = judge(
      input(
        now,
        [
          agreedPiece("desk", {
            recorded: { at: lastRecorded, what: "approved" },
          }),
        ],
        { lastEventAt: local(26, 18, 59) },
      ),
      now,
    );
    expect(nextListMessage(result.upcoming, null, now)).toMatchObject({
      items: [{ piece: ref("desk"), dueAt: Date.parse(local(26, 18, 48)) }],
      text: expect.stringContaining("approved, nothing recorded since 16:48"),
    });
  });

  it.each([
    ["expires", {}, "23:00:00"],
    ["reaches its next check", { nextCheckAt: utc(26, "22:00:00") }, "22:00:00"],
    ["is ended early", { endedAt: utc(26, "21:00:00") }, "21:00:00"],
  ] satisfies ReadonlyArray<[string, Partial<Wait>, string]>)(
    "warns at once when the wait %s",
    (_, change, time) => {
      const recordedWait = wait(utc(26, "16:40:00"), utc(26, "23:00:00"), {
        reason: "our-piece",
        need: "The layout API contract",
        ...change,
      });
      const due = ms(26, time);
      const options = { waits: [waits("desk", recordedWait)] };
      const before = judge(input(due - 1_000, [desk], options), due - 1_000);
      expect(before.pieces[0]?.state).toBe("held");
      expect(before.pieces[0]?.line).toContain("The layout API contract");
      expect(nextListMessage(before.upcoming, null, due - 1_000)).toEqual({ at: due });
      const result = judge(input(due, [desk], options), due);
      expect(result.pieces[0]?.state).toBe("quiet");
      expect(result.upcoming).toEqual([
        expect.objectContaining({
          piece: ref("desk"),
          key: JSON.stringify(["home", "review-desk", "desk", approval, utc(26, time)]),
          quietSince: ms(26, "16:48:18"),
          nth: 1,
          dueAt: due,
        }),
      ]);
    },
  );

  it("counts two hours from the first actual warning, and resets on the next recorded fact", () => {
    const first = ms(26, "19:00:00");
    const now = ms(26, "20:48:18");
    const key = JSON.stringify(["home", "review-desk", "desk", approval, null]);
    const told = new Map([[key, [first]]]);
    expect(warningTimes(judge(input(now, [desk], { told }), now))).toEqual([
      { item: "desk", nth: 2, dueAt: ms(26, "21:00:00") },
    ]);
    const moved = agreedPiece("desk", {
      recorded: { at: utc(26, "20:30:00"), what: "gate passed" },
    });
    expect(warningTimes(judge(input(now, [moved], { told }), now))).toEqual([
      { item: "desk", nth: 1, dueAt: ms(26, "22:30:00") },
    ]);
  });

  it("keeps the original two hours when a replacing wait ends sooner", () => {
    const old = wait(utc(26, "16:40:00"), utc(26, "23:00:00"));
    const replacement = wait(utc(26, "17:20:00"), utc(26, "18:00:00"));
    const now = ms(26, "18:00:00");
    const result = judge(input(now, [desk], { waits: [waits("desk", old, replacement)] }), now);
    expect(result.pieces[0]?.state).toBe("moving");
    expect(result.upcoming).toEqual([
      expect.objectContaining({
        piece: ref("desk"),
        nth: 1,
        dueAt: ms(26, "18:48:18"),
        key: JSON.stringify(["home", "review-desk", "desk", approval, utc(26, "18:00:00")]),
      }),
    ]);
  });

  it("a piece that became free is told again", () => {
    const layoutFinished = utc(27, "23:26:18");
    const due = ms(28, "01:26:18");
    const layout = agreedPiece("layout", {
      stage: 0,
      finished: { ...merged, at: layoutFinished },
      marks,
    });
    const oldKey = JSON.stringify(["home", "review-desk", "desk", approval, null]);
    const newKey = JSON.stringify(["home", "review-desk", "desk", layoutFinished, null]);
    const told = new Map([[oldKey, [ms(26, "18:48:18"), ms(26, "20:48:18")]]]);
    const options = { told, lastEventAt: layoutFinished };
    for (const [now, state] of [
      [due - 1_000, "moving"],
      [due, "quiet"],
    ] as const) {
      const result = judge(input(now, [desk, layout], options), now);
      expect(result.pieces.map((piece) => piece.state)).toEqual([state, "finished"]);
      expect(result.upcoming).toEqual([
        expect.objectContaining({
          piece: ref("desk"),
          quietSince: ms(27, "23:26:18"),
          dueAt: due,
          nth: 1,
          key: newKey,
        }),
      ]);
    }

    told.set(newKey, [due]);
    const secondDue = ms(28, "03:26:18");
    const result = judge(input(secondDue, [desk, layout], options), secondDue);
    expect(nextListMessage(result.upcoming, due, secondDue)).toMatchObject({
      items: [{ piece: ref("desk"), nth: 2, dueAt: secondDue }],
    });
  });

  it.each([
    ["only one dependency finished", null, approval, approval, ms(26, "18:48:18")],
    [
      "both dependencies finished",
      utc(26, "18:40:00"),
      approval,
      utc(26, "18:40:00"),
      ms(26, "20:40:00"),
    ],
    [
      "recorded something later",
      utc(26, "18:40:00"),
      utc(26, "18:55:00"),
      utc(26, "18:55:00"),
      ms(26, "20:55:00"),
    ],
  ] as const)(
    "starts the quiet clock from the right fact when %s",
    (_, secondEnd, recordedAt, since, dueAt) => {
      const piece = agreedPiece("desk", {
        dependsOn: ["layout", "extension"],
        recorded: { at: recordedAt, what: "gate passed" },
      });
      const layout = agreedPiece("layout", { finished: { ...merged, at: utc(26, "18:30:00") } });
      const extension = agreedPiece("extension", {
        recorded: { at: utc(26, "18:35:00"), what: "gate passed" },
        finished: secondEnd === null ? null : { ...merged, at: secondEnd },
      });
      const result = judge(input(late, [piece, layout, extension]), late);
      expect(result.upcoming.filter(({ piece }) => piece?.part === "desk")).toEqual([
        expect.objectContaining({
          piece: ref("desk"),
          nth: 1,
          dueAt,
          quietSince: Date.parse(since),
          key: JSON.stringify(["home", "review-desk", "desk", since, null]),
        }),
      ]);
    },
  );

  it.each([
    [
      "a piece behind a held one is not told",
      {},
      { waits: [waits("layout", wait(approval, utc(26, "23:00:00")))] },
    ],
    ["shows after Layout when Layout is quiet", {}, {}],
    [
      "shows after Layout when Layout is parked",
      {},
      { entries: [entry("ask", [], [decision("park", { piece: ref("layout") })])] },
    ],
  ] satisfies ReadonlyArray<[string, Partial<PieceFacts>, Parameters<typeof input>[2]]>)(
    "%s",
    (_, facts, options) => {
      const result = judge(
        input(
          late,
          [
            agreedPiece("desk", { repo: "rucode", dependsOn: ["layout"] }),
            agreedPiece("layout", facts),
            agreedPiece("extension", { recorded: { at: utc(26, "18:59:00"), what: "run" } }),
          ],
          options,
        ),
        late,
      );
      expect(result.pieces[0]).toMatchObject({
        state: "after",
        line: 'Review desk, "Desk": after Layout.',
      });
      expect(result.upcoming.some(({ piece }) => piece?.part === "desk")).toBe(false);
    },
  );

  it("still warns about Desk when Layout can't be read, unless Layout is then parked", () => {
    const pieces = [
      agreedPiece("desk", { repo: "rucode", dependsOn: ["layout"] }),
      agreedPiece("layout"),
    ];
    const failures = { "branches:reviewdesk": { at: approval, why: "unreadable" } };
    const result = judge(input(late, pieces, { failures }), late);
    expect(result.pieces[0]).toMatchObject({ state: "quiet" });
    expect(warningTimes(result)).toContainEqual({
      item: "desk",
      nth: 1,
      dueAt: ms(26, "18:48:18"),
    });
    const park = decision("park", { piece: ref("layout"), at: utc(26, "18:00:00") });
    const parked = judge(
      input(late, pieces, { failures, entries: [entry("ask", [], [park])] }),
      late,
    );
    expect(parked.pieces[0]).toMatchObject({ state: "after" });
    expect(parked.upcoming.some(({ piece }) => piece?.part === "desk")).toBe(false);
  });

  it("shows after Layout when Layout is waiting for another unfinished piece", () => {
    const recorded = { at: utc(26, "18:59:00"), what: "run" };
    const result = judge(
      input(late, [
        agreedPiece("desk", { dependsOn: ["layout"] }),
        agreedPiece("layout", { dependsOn: ["extension"], recorded }),
        agreedPiece("extension", { recorded }),
      ]),
      late,
    );
    expect(result.pieces.map(({ state }) => state)).toEqual(["after", "moving", "moving"]);
    expect(result.pieces[0]?.line).toBe('Review desk, "Desk": after Layout.');
    expect(result.upcoming.some(({ piece }) => piece?.part === "desk")).toBe(false);
  });

  it("only the next piece of a chain is told", () => {
    const ids = [
      "desk",
      "layout",
      "extension",
      "docs",
      "tests",
      "review",
      "polish",
      "merge",
      "release",
      "install",
    ];
    const pieces = ids.map((id, index) =>
      agreedPiece(id, { dependsOn: ids.slice(Math.max(0, index - 1), index) }),
    );
    const result = judge(input(late, pieces), late);
    expect(warningTimes(result)).toEqual([{ item: "desk", nth: 1, dueAt: ms(26, "18:48:18") }]);
    expect(result.pieces.map(({ state }) => state)).toEqual([
      "quiet",
      ...Array<string>(9).fill("after"),
    ]);
    expect(result.pieces.at(-1)?.line).toBe('Review desk, "Install": after Release.');
  });

  it("shows dependency loops as after and names at most two pieces", () => {
    const result = judge(
      input(late, [
        agreedPiece("desk", { dependsOn: ["layout", "extension", "docs"] }),
        agreedPiece("layout", { dependsOn: ["desk"] }),
        agreedPiece("extension"),
        agreedPiece("docs"),
      ]),
      late,
    );
    expect(result.pieces.slice(0, 2).map(({ state, line }) => [state, line])).toEqual([
      ["after", 'Review desk, "Desk": after Layout, Extension and 1 more.'],
      ["after", 'Review desk, "Layout": after Desk.'],
    ]);
    expect(warningTimes(result)).toEqual([
      { item: "extension", nth: 1, dueAt: ms(26, "18:48:18") },
      { item: "docs", nth: 1, dueAt: ms(26, "18:48:18") },
    ]);
  });

  it("a repository that is not found is named in the line", () => {
    const result = judge(
      input(late, [agreedPiece("desk", { repoFound: false })], { paused: "yes" }),
      late,
    );
    expect(warningTimes(result)).toEqual([{ item: "desk", nth: 1, dueAt: ms(26, "18:48:18") }]);
    for (const line of [result.pieces[0]?.line, result.upcoming[0]?.line]) {
      expect(line?.toLowerCase()).toContain("paused in dispatch");
      expect(line?.toLowerCase()).toContain(
        "its repository was not found here, so commits are not seen",
      );
    }
  });

  it.each([
    ["login", ["desk", "layout"]],
    ["initiatives", ["desk", "layout"]],
    ["feed", ["desk", "layout"]],
    ["pull-requests", ["desk", "layout"]],
    ["waits", ["desk", "layout"]],
    ["initiative:review-desk", ["desk", "layout"]],
    ["initiative:elsewhere", []],
    ["branches:reviewdesk", ["desk"]],
    ["branches:sezzle/reviewdesk", ["desk"]],
    ["branches:elsewhere", []],
    ["calls", []],
    ["chats", []],
    ["ready", []],
    ["releases", []],
  ] as const)("only silences the pieces covered by a failing %s source", (source, silenced) => {
    const failed = utc(26, "18:30:00");
    const due = ms(26, "20:30:00");
    const pieces = [desk, agreedPiece("layout", { repo: "rucode" })];
    const options = { failures: { [source]: { at: failed, why: "unreadable" } } };
    const key = JSON.stringify(["home", source, failed]);
    const result = judge(input(due - 1_000, pieces, options), due - 1_000);
    expect(
      result.pieces.filter(({ state }) => state === "cant-tell").map(({ piece }) => piece.part),
    ).toEqual(silenced);
    expect(result.upcoming.map(({ piece, source }) => piece?.part ?? source)).toEqual([
      ...pieces.filter(({ part }) => !silenced.some((id) => id === part)).map(({ part }) => part),
      source,
    ]);
    expect(result.upcoming.find((item) => item.source === source)).toEqual(
      expect.objectContaining({
        key,
        source,
        nth: 1,
        quietSince: ms(26, "18:30:00"),
        dueAt: due,
      }),
    );
    const outage = result.upcoming.filter((item) => item.source === source);
    expect(nextListMessage(outage, null, due - 1_000)).toEqual({ at: due });
    expect(nextListMessage(outage, null, due)).toMatchObject({ items: outage });
    const afterTelling = judge(
      input(due, pieces, { ...options, told: new Map([[key, [due]]]) }),
      due,
    );
    expect(afterTelling.upcoming.filter((item) => item.source !== undefined)).toEqual([]);
  });

  it.each([
    [-1_000, false],
    [0, true],
  ] as const)(
    "marks the last state unreadable at three minutes (%i ms from the boundary)",
    (offset, showGap) => {
      const failedAt = local(26, 18, 48);
      const now = Date.parse(local(26, 18, 51)) + offset;
      const result = judge(
        input(now, [desk], {
          failures: { feed: { at: failedAt, why: "unreadable" } },
        }),
        now,
      );
      expect(result.pieces[0]?.line.toLowerCase().includes("can't tell since 18:48")).toBe(showGap);
      expect(warningTimes(result)).toEqual([
        { item: "feed", nth: 1, dueAt: Date.parse(local(26, 20, 48)) },
      ]);
    },
  );

  it("a source that never heals does not hide the next failure", () => {
    const source = "initiative:review-desk";
    const ledgerSince = utc(26, "17:00:00");
    const feedSince = utc(26, "19:00:00");
    const now = ms(26, "21:00:00");
    const failures = {
      [source]: { at: ledgerSince, why: "unreadable ledger" },
      feed: { at: feedSince, why: "unreadable feed" },
    };
    const told = new Map([
      [JSON.stringify(["home", source, ledgerSince]), [Date.parse(feedSince)]],
    ]);
    const result = judge(input(now, [desk], { failures, told }), now);
    expect(warningTimes(result)).toEqual([{ item: "feed", nth: 1, dueAt: now }]);
    expect(nextListMessage(result.upcoming, Date.parse(feedSince), now)).toMatchObject({
      items: [{ key: JSON.stringify(["home", "feed", feedSince]) }],
    });
  });

  it.each(["initiatives", "initiative:review-desk"])(
    "warns when %s is unreadable and the reading has no initiatives",
    (source) => {
      const failedAt = utc(26, "14:00:00");
      const dueAt = ms(26, "16:00:00");
      const failures = {
        [source]: { at: failedAt, why: "unreadable" },
        feed: { at: failedAt, why: "unreadable feed" },
      };
      const options = input(late, [], { failures });
      const login = options.logins[0]!;
      const kept = { ...login.kept, reading: { ...login.kept.reading!, initiatives: [] } };
      const result = judge({ ...options, logins: [{ ...login, kept }] }, late);
      expect(result.pieces).toEqual([]);
      expect(warningTimes(result)).toEqual([{ item: source, nth: 1, dueAt }]);
      expect(nextListMessage(result.upcoming, null, late)).toMatchObject({
        items: [{ source, key: JSON.stringify(["home", source, failedAt]) }],
      });
    },
  );

  it("warns about an unreadable pause from its first failure and still judges the pieces", () => {
    const source = "pause:review-desk";
    const failedAt = utc(26, "19:00:00");
    const dueAt = ms(26, "21:00:00");
    const why = "Could not read its dispatch grant.json";
    const options = {
      paused: "failed",
      failed: [{ source, why }],
      failures: { [source]: { at: failedAt, why } },
    } as const;
    const key = JSON.stringify(["home", source, failedAt]);

    for (const now of [dueAt - 1_000, dueAt, ms(27, "19:00:00")]) {
      const result = judge(input(now, [desk], options), now);
      expect(result.pieces[0]?.state).toBe("quiet");
      expect(result.pieces[0]?.line).toContain("Dispatch pause could not be read.");
      expect(warningTimes(result)).toEqual([
        { item: "desk", nth: 1, dueAt: ms(26, "18:48:18") },
        { item: source, nth: 1, dueAt },
      ]);
      const warnings = result.upcoming.filter((item) => item.source === source);
      expect(nextListMessage(warnings, null, now)).toMatchObject(
        now < dueAt ? { at: dueAt } : { items: [{ source, key, dueAt }] },
      );
    }

    const noPieces = judge(input(dueAt, [], options), dueAt);
    expect(warningTimes(noPieces)).toEqual([{ item: source, nth: 1, dueAt }]);
  });

  it("warns about a failed feed when only work started without a yes is unfinished", () => {
    const failedAt = utc(26, "17:00:00");
    const dueAt = ms(26, "19:00:00");
    const started = agreedPiece("desk", { agreed: null, startedAt: approval });
    const result = judge(
      input(dueAt, [started], { failures: { feed: { at: failedAt, why: "unreadable feed" } } }),
      dueAt,
    );
    expect(result.pieces[0]?.state).toBe("cant-tell");
    expect(warningTimes(result)).toEqual([{ item: "feed", nth: 1, dueAt }]);
    expect(nextListMessage(result.upcoming, null, dueAt)).toMatchObject({
      items: [{ key: JSON.stringify(["home", "feed", failedAt]) }],
    });
  });

  it("ages out a kept login reading at three minutes", () => {
    const receivedAt = utc(26, "19:00:00");
    const check = ms(26, "19:03:00");
    expect(
      judge(input(check - 1_000, [desk], { receivedAt }), check - 1_000).pieces[0]?.state,
    ).toBe("quiet");
    const stale = judge(input(check, [desk], { receivedAt }), check);
    expect(stale.pieces[0]?.state).toBe("cant-tell");
    expect(warningTimes(stale)).toEqual([{ item: "login", nth: 1, dueAt: ms(26, "21:03:00") }]);

    expect(judge(input(late, [desk], { linked: false }), late)).toEqual({
      pieces: [],
      upcoming: [],
    });
  });

  it("a login that was never read is told after two hours", () => {
    const due = ms(26, "18:48:18");
    const options = { noReading: true, readable: false };
    const before = judge(input(due - 1_000, [], options), due - 1_000);
    expect(nextListMessage(before.upcoming, null, due - 1_000)).toEqual({ at: due });
    const result = judge(input(due, [], options), due);
    expect(nextListMessage(result.upcoming, null, due)).toMatchObject({
      items: [{ source: "login", nth: 1, dueAt: due }],
    });
  });

  it("keeps identical piece names and outage clocks independent across logins", () => {
    const other = "work" as EnvironmentId;
    const now = ms(26, "21:00:00");
    const home = input(now, [desk], {
      failures: { login: { at: utc(26, "18:45:00"), why: "unreadable" } },
    }).logins[0]!;
    const away = { ...input(now, [desk]).logins[0]!, environmentId: other, label: "Work" };
    const result = judge({ logins: [home, away], entries: [], told: new Map() }, now);
    expect(
      result.pieces.map(({ piece, state, label }) => [piece.environmentId, state, label]),
    ).toEqual([
      ["home", "cant-tell", "Home"],
      ["work", "quiet", "Work"],
    ]);
    expect(result.upcoming.map(({ key, dueAt }) => [key, dueAt])).toEqual([
      [JSON.stringify(["work", "review-desk", "desk", approval, null]), ms(26, "18:48:18")],
      [JSON.stringify(["home", "login", utc(26, "18:45:00")]), ms(26, "20:45:00")],
    ]);
  });

  it("a sleeping login without agreed work tells nothing", () => {
    const finished = agreedPiece("desk", { finished: merged });
    const notAgreed = agreedPiece("layout", { agreed: null, recorded: null });
    const failure = { at: approval, why: "unreadable" };
    const options = { failures: { feed: failure, initiatives: failure } };
    expect(judge(input(late, [finished, notAgreed], options), late).upcoming).toEqual([]);
    const restored = judge(input(late, [desk]), late);
    expect(warningTimes(restored)).toEqual([{ item: "desk", nth: 1, dueAt: ms(26, "18:48:18") }]);
  });

  it.each([
    [-1_000, false],
    [0, true],
  ] as const)(
    "puts an unlinked initiative away after fourteen days (%i ms from the boundary)",
    (offset, old) => {
      const now = Date.parse("2027-01-09T16:48:18Z") + offset;
      const result = judge(input(now, [desk]), now);
      expect(result.pieces[0]?.old).toBe(old);
      expect(warningTimes(result)).toEqual(
        old ? [] : [{ item: "desk", nth: 1, dueAt: ms(26, "18:48:18") }],
      );
      const linked = judge(input(now, [desk], { entries: [entry("ask", [initiativeLink])] }), now);
      expect(warningTimes(linked)).toEqual([{ item: "desk", nth: 1, dueAt: ms(26, "18:48:18") }]);
    },
  );

  it("leaves out a future warning if the initiative will already be old", () => {
    const now = Date.parse("2027-01-09T16:48:17Z");
    const key = JSON.stringify(["home", "review-desk", "desk", approval, null]);
    const told = new Map([[key, [now]]]);
    const result = judge(input(now, [desk], { told }), now);
    expect(result.pieces[0]?.old).toBe(false);
    expect(result.upcoming).toEqual([]);
  });

  it("does not hide a piece wanted by another entry or hold one marked works", () => {
    const links = [pieceLink("desk", 1)];
    const asks = [{ n: 1, text: "Desk", remove: false }];
    const entries = [
      entry("first", links, [decision("drop", { ask: 1, links })], true, asks),
      entry("second", links, [decision("works", { ask: 1, links })], true, asks),
    ];
    const result = judge(input(late, [desk], { entries }), late);
    expect(result.pieces[0]?.state).toBe("quiet");
    expect(warningTimes(result)).toEqual([{ item: "desk", nth: 1, dueAt: ms(26, "18:48:18") }]);
    const closed = judge(
      input(late, [desk], { entries: [entries[0]!, entry("second", links, [], false, asks)] }),
      late,
    );
    expect(closed.pieces[0]?.state).toBe("dropped");
    expect(closed.upcoming).toEqual([]);
  });

  it("a remove ask neither wants a dropped piece nor keeps its old initiative active", () => {
    const links = [pieceLink("desk", 1)];
    const entries = [
      entry("first", links, [decision("drop", { ask: 1, links })], false),
      entry("remove", links, [], true, [{ n: 1, text: "Remove Desk", remove: true }]),
    ];
    const result = judge(input(late, [desk], { entries }), late);
    expect(result.pieces[0]?.state).toBe("dropped");
    expect(result.upcoming).toEqual([]);

    const old = Date.parse("2027-01-09T16:48:18Z");
    const aged = judge(input(old, [desk], { entries: entries.slice(1) }), old);
    expect(aged.pieces[0]?.old).toBe(true);
    expect(aged.upcoming).toEqual([]);
  });

  it("a parked piece does not park its neighbour", () => {
    const park = decision("park", { piece: ref("desk") });
    for (const promise of [
      entry("ask", [pieceLink("desk"), pieceLink("layout")], [park]),
      entry("ask", [pieceLink("extension")], [park], false),
    ]) {
      const result = judge(
        input(late, [desk, agreedPiece("layout")], { entries: [promise] }),
        late,
      );
      expect(result.pieces.map(({ state }) => state)).toEqual(["parked", "quiet"]);
      expect(warningTimes(result)).toEqual([{ item: "layout", nth: 1, dueAt: ms(26, "18:48:18") }]);
    }
  });

  it("a piece linked after the decision is not held by it", () => {
    const links = [
      {
        ...pieceLink("desk"),
        replacedBy: { kind: "piece", id: "review-desk/layout", at: approval },
      } as const,
      {
        ...pieceLink("layout"),
        replacedBy: { kind: "piece", id: "review-desk/extension", at: approval },
      } as const,
    ];
    const result = judge(
      input(late, [desk, agreedPiece("layout"), agreedPiece("extension")], {
        entries: [
          entry("changed", links, [decision("park", { links: [pieceLink("desk")] })]),
          entry("other", [initiativeLink], [decision("drop", { links: [initiativeLink] })]),
        ],
      }),
      late,
    );
    expect(result.pieces.map(({ state }) => state)).toEqual(["parked", "dropped", "quiet"]);
    expect(warningTimes(result)).toEqual([
      { item: "extension", nth: 1, dueAt: ms(26, "18:48:18") },
    ]);
  });

  it("stops link replacement at the first repeat", () => {
    const old = utc(10, "10:00:00");
    const links = [
      { ...pieceLink("desk"), replacedBy: { kind: "initiative", id: "other", at: old } } as const,
      {
        ...initiativeLink,
        id: "other",
        replacedBy: { kind: "piece", id: "review-desk/desk", at: old },
      } as const,
    ];
    const result = judge(
      input(late, [desk], { lastEventAt: old, entries: [entry("cycle", links)] }),
      late,
    );
    expect(warningTimes(result)).toEqual([{ item: "desk", nth: 1, dueAt: ms(26, "18:48:18") }]);
  });

  it("prefers a specific link over an initiative link for the same ask", () => {
    const exact = pieceLink("desk", 1);
    const whole = { ...initiativeLink, ask: 1 };
    const result = judge(
      input(late, [desk, agreedPiece("layout")], {
        entries: [
          entry(
            "ask",
            [whole, exact],
            [
              decision("park", { ask: 1, links: [whole], at: utc(26, "17:00:00") }),
              decision("drop", { ask: 1, links: [exact] }),
            ],
            true,
            [{ n: 1, text: "Review desk", remove: false }],
          ),
        ],
      }),
      late,
    );
    expect(result.pieces.map(({ state }) => state)).toEqual(["dropped", "parked"]);
    expect(result.upcoming).toEqual([]);
  });

  it("a quiet time from an earlier day carries its date", () => {
    const at = local(25, 23, 2);
    const now = Date.parse(local(26, 19, 7));
    const result = judge(
      input(now, [agreedPiece("desk", { recorded: { at, what: "approved" } })]),
      now,
    );
    expect(result.pieces[0]?.line).toBe(
      'Review desk, "Desk": approved, nothing recorded since Dec 25 at 23:02.',
    );
  });

  it("dropped work that still moves says so", () => {
    const at = local(26, 9, 10);
    const now = Date.parse(local(26, 10));
    const result = judge(
      input(now, [agreedPiece("desk", { recorded: { at, what: "gate" } })], {
        entries: [entry("ask", [], [decision("drop", { at: local(26, 8), piece: ref("desk") })])],
      }),
      now,
    );
    expect(result.pieces[0]?.line).toBe(
      'Review desk, "Desk": dropped, but still moving since 09:10.',
    );
    expect(result.upcoming).toEqual([]);
  });

  it.each([
    ["date", { until: utc(26, "21:00:00") }, "until-date"],
    ["park", { undone: { at: utc(26, "21:00:00"), messages: [] } }, "parked"],
  ] as const)("restarts the warning when a %s decision ends", (what, fields, state) => {
    const ended = utc(26, "21:00:00");
    const now = ms(26, "21:00:00");
    const options = {
      entries: [entry("ask", [], [decision(what, { ...fields, piece: ref("desk") })], false)],
      told: new Map([
        [
          JSON.stringify(["home", "review-desk", "desk", approval, null]),
          [ms(26, "18:48:18"), ms(26, "20:48:18")],
        ],
      ]),
    };
    expect(judge(input(now - 1_000, [desk], options), now - 1_000).pieces[0]?.state).toBe(state);
    const result = judge(input(now, [desk], options), now);
    expect(result.upcoming).toEqual([
      expect.objectContaining({
        piece: ref("desk"),
        nth: 1,
        dueAt: now,
        key: JSON.stringify(["home", "review-desk", "desk", approval, ended]),
      }),
    ]);
  });
});

describe("nextListMessage", () => {
  it("what falls due within two hours goes in one message", () => {
    const parts = ["first", "second", "third", "fourth"];
    const pieces = ["08:00:00", "08:20:00", "08:30:00", "09:55:00"].map((time, index) =>
      agreedPiece(parts[index]!, { recorded: { at: utc(26, time), what: "approved" } }),
    );
    const first = ms(26, "10:00:00");
    const noon = ms(26, "12:00:00");
    const initial = judge(input(first, pieces), first);
    const initialMessage = nextListMessage(initial.upcoming, null, first);
    expect("items" in initialMessage && initialMessage.items.map(({ piece }) => piece)).toEqual([
      ref("first"),
    ]);

    const moved = pieces.map((piece) => {
      if (piece.part === "first") {
        return { ...piece, recorded: { at: utc(26, "10:10:00"), what: "run opened" } };
      }
      if (piece.part === "third") {
        return { ...piece, recorded: { at: utc(26, "11:58:00"), what: "gate passed" } };
      }
      return piece;
    });
    const firstKey = JSON.stringify(["home", "review-desk", "first", utc(26, "08:00:00"), null]);
    const told = new Map([[firstKey, [first]]]);
    const before = judge(input(noon - 1_000, moved, { told }), noon - 1_000);
    expect(nextListMessage(before.upcoming, first, noon - 1_000)).toEqual({ at: noon });

    const result = judge(input(noon, moved, { told }), noon);
    const message = nextListMessage(result.upcoming, first, noon);
    expect("items" in message && message.items.map(({ piece }) => piece)).toEqual([
      ref("second"),
      ref("fourth"),
    ]);
    const stillQuiet = judge(input(noon, [pieces[0]!, ...moved.slice(1)], { told }), noon);
    const withSecondWarning = nextListMessage(stillQuiet.upcoming, first, noon);
    expect(
      "items" in withSecondWarning && withSecondWarning.items.map(({ piece, nth }) => [piece, nth]),
    ).toEqual([
      [ref("second"), 1],
      [ref("fourth"), 1],
      [ref("first"), 2],
    ]);
    expect("text" in withSecondWarning && withSecondWarning.text).toContain(
      '- still Review desk, "First":',
    );
  });

  it("counts overflow without recording it as told and sends it next time", () => {
    const now = Date.parse(local(26, 10));
    const header = "From the list of promises, as of 10:00.";
    const first: Quiet = {
      key: "first",
      piece: ref("desk"),
      quietSince: now - 7_200_000,
      dueAt: now,
      nth: 1,
      line: "a".repeat(1_100),
    };
    const second: Quiet = {
      ...first,
      key: "second",
      piece: ref("layout"),
      line: "b".repeat(1_100),
    };
    expect(nextListMessage([first, second], null, now)).toEqual({
      items: [first],
      text: `${header}\n- ${first.line}\n1 more.`,
    });
    expect(nextListMessage([second], now, now + 7_199_000)).toEqual({ at: now + 7_200_000 });
    expect(nextListMessage([second], now, now + 7_200_000)).toEqual({
      items: [second],
      text: `From the list of promises, as of 12:00.\n- ${second.line}`,
    });
    const exact = { ...first, line: "a".repeat(2_000 - header.length - "\n- ".length) };
    expect(nextListMessage([exact], null, now)).toEqual({
      items: [exact],
      text: `${header}\n- ${exact.line}`,
    });
    const oversized = { ...exact, line: `${exact.line}aa` };
    expect(nextListMessage([oversized], null, now)).toEqual({
      items: [oversized],
      text: `${header}\n- ${exact.line.slice(1)}…`,
    });
    const shorter = { ...first, line: exact.line.slice(5) };
    const last = { ...second, line: "ok" };
    expect(nextListMessage([shorter, last], null, now)).toEqual({
      items: [shorter, last],
      text: `${header}\n- ${shorter.line}\n- ok`,
    });
    expect(nextListMessage([], now, now + 7_199_000)).toEqual({ at: null });
  });
});

describe("waitRefusal", () => {
  const first = Date.parse(local(26, 10));
  const piece = { part: "desk-backend", title: "The Desk Backend" };
  const need = "The layout API contract";
  const nameMissing = "Name what is missing from that piece, or build ahead on its own branch.";
  const hour = 3_600_000;

  it("new words never make a wait longer", () => {
    const cases: ReadonlyArray<[Wait["reason"], number, Partial<Wait>]> = [
      ["our-piece", 8, { need }],
      ["your-answer", 24, {}],
      ["usage-limit", 24, {}],
      ["machine-slot", 24, {}],
      ["other-person", 336, { person: "Layout owner", nextCheckAt: local(27, 10) }],
    ];
    for (const [reason, hours, fields] of cases) {
      const setAt = local(26, 17);
      const limit = first + hours * hour;
      for (const offset of [-1_000, 0]) {
        expect(
          waitRefusal(wait(setAt, iso(limit + offset), { reason, ...fields }), first, piece),
        ).toBeNull();
      }
      const reply = waitRefusal(
        wait(setAt, iso(limit + 1_000), { reason, ...fields }),
        first,
        piece,
      );
      const time = { 8: "Dec 26 at 18:00", 24: "Dec 27 at 10:00", 336: "Jan 9 at 10:00" }[hours];
      expect(reply).toBe(
        `This wait can last until ${time} at the latest, counted from the first wait since something was recorded.`,
      );
    }
  });

  it.each([
    undefined,
    "short thing",
    "MERGE",
    "merged",
    "done",
    "desk-backend",
    " the desk backend ",
  ])("refuses an our-piece wait with need %s", (text) => {
    expect(
      waitRefusal(
        wait(local(26, 10), local(26, 18), {
          reason: "our-piece",
          ...(text === undefined ? {} : { need: text }),
        }),
        first,
        piece,
      ),
    ).toBe(nameMissing);
  });

  it("accepts a 12-character explanation and rejects an excessive wait even with bad words", () => {
    expect(
      waitRefusal(
        wait(local(26, 10), local(26, 18), {
          reason: "our-piece",
          need: "Layout code!",
        }),
        first,
        piece,
      ),
    ).toBeNull();
    expect(
      waitRefusal(
        wait(local(26, 10), local(26, 19), {
          reason: "our-piece",
          need: "merge",
        }),
        first,
        piece,
      ),
    ).toBe(
      "This wait can last until Dec 26 at 18:00 at the latest, counted from the first wait since something was recorded.",
    );
  });

  it.each([
    {},
    { person: " " },
    { person: "Layout owner" },
    { nextCheckAt: local(27, 10) },
    { person: "Layout owner", nextCheckAt: local(27, 10, 1) },
    { person: "Layout owner", nextCheckAt: local(26, 9, 59) },
    { person: "Layout owner", nextCheckAt: "unknown" },
  ])("requires a named person and a check within the next 24 hours (%j)", (fields) => {
    expect(
      waitRefusal(
        wait(local(26, 10), local(30, 10), {
          reason: "other-person",
          ...fields,
        }),
        first,
        piece,
      ),
    ).toBe("Name the person and set a next check within 24 hours.");
  });

  it.each([
    [-1_000, null],
    [0, null],
    [1_000, "Name the person and set a next check within 24 hours."],
  ] as const)("checks the next check at the 24-hour boundary (%i ms)", (offset, expected) => {
    const nextCheckAt = iso(Date.parse(local(27, 10)) + offset);
    expect(
      waitRefusal(
        wait(local(26, 10), local(30, 10), {
          reason: "other-person",
          person: "Layout owner",
          nextCheckAt,
        }),
        first,
        piece,
      ),
    ).toBe(expected);
  });

  it("names the wait limit down to the second when the first wait started mid-minute", () => {
    expect(
      waitRefusal(
        wait(local(26, 17), local(26, 19), {
          reason: "our-piece",
          need,
        }),
        first + 17_000,
        piece,
      ),
    ).toBe(
      "This wait can last until Dec 26 at 18:00:17 at the latest, counted from the first wait since something was recorded.",
    );
  });

  it("refuses a wait that tries to park the piece", () => {
    expect(
      waitRefusal(
        wait(local(26, 10), local(26, 11), {
          reason: "parked" as Wait["reason"],
        }),
        first,
        piece,
      ),
    ).toBe("Only the person can park a piece.");
  });

  it("refuses a wait with an unreadable end time", () => {
    expect(waitRefusal(wait(local(26, 10), "unknown"), first, piece)).toBe(
      "Give a valid end time for this wait.",
    );
  });
});
