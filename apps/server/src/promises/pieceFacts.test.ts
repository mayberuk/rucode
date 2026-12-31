import type { PieceFacts } from "@t3tools/contracts/promises";
import { assert, describe, it } from "@effect/vitest";

import {
  feedByPiece,
  type PieceFactsInput,
  pieceFacts,
  type PieceRepository,
} from "./pieceFacts.ts";
import {
  type BranchFacts,
  type FeedRow,
  type LedgerRows,
  ledgerRows,
  type SyncedRequest,
} from "./readers.ts";

/** `10:30` on the day every case plays on. */
const at = (time: string) => `2026-12-20T${time}:00Z`;
const NOW = at("23:00");
const COMMIT = "a".repeat(40);
const OTHER = "b".repeat(40);

const lines = (...rows: ReadonlyArray<object>) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const ledgerOf = (...rows: ReadonlyArray<object>) => {
  const ledger = ledgerRows(lines(...rows));
  assert.isNotNull(ledger);
  return ledger!;
};
const created = { type: "initiative-created", at: at("08:00") };
const split = (
  time: string,
  ...parts: ReadonlyArray<string | { readonly id: string; readonly [field: string]: unknown }>
) => ({
  type: "split",
  at: at(time),
  parts: parts.map((part) => ({ wave: 1, ...(typeof part === "string" ? { id: part } : part) })),
});
const row = (type: string, time: string, part: string, fields: object = {}) => ({
  type,
  at: at(time),
  part,
  ...fields,
});
const begun = [created, split("08:10", "desk"), row("spec-emitted", "08:20", "desk")];

const part = (id: string, fields: object = {}) => ({
  id,
  title: `The ${id}`,
  repo: "app",
  zone: [],
  wave: 1,
  status: "specced",
  ...fields,
});

const joined = (
  ledger: LedgerRows,
  {
    repository,
    status = "specced",
    ...input
  }: Partial<PieceFactsInput> & {
    readonly repository?: Partial<PieceRepository>;
    readonly status?: string;
  } = {},
): PieceFacts => {
  const facts = pieceFacts({
    now: NOW,
    state: { parts: [part("desk", { status })], stages: null },
    ledger,
    ledgerModifiedAt: at("22:00"),
    feed: new Map(),
    repositories: new Map([["desk", { name: "app", found: true, branches: null, ...repository }]]),
    requests: [],
    ...input,
  });
  assert.lengthOf(facts, 1);
  return facts[0]!;
};

const branchesOf = (
  tips: ReadonlyArray<{ commit: string; time: string }>,
  held: Readonly<Record<string, { direct: boolean; time: string }>> = {},
): BranchFacts => ({
  tips: new Map([["desk", tips.map(({ commit, time }) => ({ commit, at: at(time) }))]]),
  held: new Map(
    Object.entries(held).map(([commit, { direct, time }]) => [
      commit,
      { commit, direct, at: at(time) },
    ]),
  ),
});

const request = (overrides: Partial<SyncedRequest> = {}): SyncedRequest => ({
  url: "https://github.com/org/app/pull/7",
  repository: "org/app",
  number: 7,
  state: "open",
  checks: "passing",
  head: null,
  headBranch: "desk",
  linkedAt: at("12:00"),
  pushedAt: null,
  mergedAt: null,
  syncedAt: at("22:30"),
  ...overrides,
});

const feedRow = (time: string, event: string, fields: Partial<FeedRow> = {}): FeedRow => ({
  at: at(time),
  what: event,
  event,
  run: null,
  initiative: null,
  part: null,
  passedGate: null,
  folder: null,
  ...fields,
});

describe("the ledger's rows", () => {
  it("leaves out a last line that is still being written", () => {
    const text = `${lines(...begun)}{"type":"merged","at":"${at("09:00")}","pa`;
    assert.deepStrictEqual(ledgerRows(text), ledgerOf(...begun));
  });

  it.each([
    { name: "cut in the middle", line: '{"type":"nod","at' },
    { name: "a list", line: "[1]" },
    { name: "a bare word", line: '"nod"' },
  ])("reads nothing from a ledger with a line that is $name", ({ line }) => {
    assert.isNull(ledgerRows(`${lines(created)}${line}\n${lines(...begun.slice(1))}`));
  });

  it("a note is not a recorded fact", () => {
    const ledger = ledgerOf(...begun, row("discovery", "15:00", "desk", { text: "Odd" }));
    const facts = joined(ledger);
    assert.deepStrictEqual(facts.recorded, { at: at("08:20"), what: "plan written" });
    assert.isNull(facts.startedAt);
    assert.strictEqual(ledger.lastAt, at("15:00"));
  });

  it("a renamed piece stays until it is marked dropped", () => {
    const renamed = split("10:00", "new-desk");
    const dropped = split("12:00", { id: "desk", status: "dropped" }, "new-desk");
    const read = (oldStatus: string, ...rows: ReadonlyArray<object>) =>
      pieceFacts({
        now: NOW,
        state: { parts: [part("desk", { status: oldStatus }), part("new-desk")], stages: null },
        ledger: ledgerOf(...begun, renamed, ...rows),
        ledgerModifiedAt: at("22:00"),
        feed: new Map(),
        repositories: new Map(),
        requests: [],
      });
    const before = read("specced");
    assert.deepStrictEqual(
      before.map(({ part }) => part),
      ["desk", "new-desk"],
    );
    assert.deepStrictEqual(before[0]?.recorded, { at: at("08:20"), what: "plan written" });
    assert.isNull(before[0]?.finished);
    const after = read("dropped", dropped);
    assert.deepStrictEqual(after[0]?.finished, {
      at: at("12:00"),
      reason: "dropped",
      by: "ledger",
    });
    assert.isNull(after[1]?.finished);
  });

  it("is closed until a later row opens it again", () => {
    const closed = [...begun, { type: "initiative-closed", at: at("10:00") }];
    assert.deepStrictEqual(ledgerOf(...closed).closed, { at: at("10:00") });
    const reopened = ledgerOf(...closed, { type: "initiative-reopened", at: at("11:00") });
    assert.isNull(reopened.closed);
    assert.deepStrictEqual(reopened.open, [
      { from: Date.parse(at("08:00")), to: Date.parse(at("10:00")) },
      { from: Date.parse(at("11:00")), to: Infinity },
    ]);
  });

  it.each([
    {
      text: "https://github.com/org/app/pull/12",
      named: { url: "https://github.com/org/app/pull/12" },
    },
    {
      text: "https://gitlab.example.com/org/app/-/merge_requests/12#note_3",
      named: { url: "https://gitlab.example.com/org/app/-/merge_requests/12" },
    },
    { text: "org/app#12", named: { repository: "org/app", number: 12 } },
    { text: "#12", named: { repository: null, number: 12 } },
    { text: "!12", named: { repository: null, number: 12 } },
    { text: 12, named: { repository: null, number: 12 } },
    { text: "12", named: { repository: null, number: 12 } },
    { text: "merged locally as 12ab", named: null },
    { text: " ", named: null },
  ])("finds the request in $text", ({ text, named }) => {
    const { pieces } = ledgerOf(row("mr-opened", "12:00", "desk", { mr: text }));
    assert.deepStrictEqual<unknown>(pieces.get("desk")?.request?.named ?? null, named);
  });
});

describe("agreed", () => {
  const nod = (time: string, fields: object = {}) => ({ type: "nod", at: at(time), ...fields });
  const agreedParts = (ledger: LedgerRows) =>
    pieceFacts({
      now: NOW,
      state: { parts: ["desk", "rail", "note"].map((id) => part(id)), stages: null },
      ledger,
      ledgerModifiedAt: at("22:00"),
      feed: new Map(),
      repositories: new Map(),
      requests: [],
    }).flatMap(({ part: id, agreed }) => (agreed === null ? [] : [{ part: id, ...agreed }]));

  it("an approval that names nobody covers the pieces planned by then", () => {
    const ledger = ledgerOf(
      created,
      split("08:10", "desk", "rail", "note"),
      row("spec-emitted", "08:20", "desk"),
      nod("09:00", { batch: "first" }),
      row("spec-emitted", "09:10", "rail"),
    );
    assert.deepStrictEqual(agreedParts(ledger), [
      { part: "desk", at: at("09:00"), by: null, text: "first", outOfDate: false },
    ]);
  });

  it("an approval of a stage covers what was in it when it was written, without the backlog", () => {
    const ledger = ledgerOf(
      created,
      split("08:10", "desk", { id: "rail", wave: 2 }, { id: "note", status: "backlog" }),
      nod("09:00", { stage: 1, actor: "person", summary: "Go on" }),
      split("09:10", { id: "rail", wave: 1 }, { id: "note", status: "planned" }),
    );
    assert.deepStrictEqual(agreedParts(ledger), [
      { part: "desk", at: at("09:00"), by: "person", text: "Go on", outOfDate: false },
    ]);
  });

  it("takes the newest approval, and says when a later split outgrew the stage's", () => {
    const ledger = ledgerOf(
      ...begun,
      nod("09:00", { stage: 1, actor: "person" }),
      nod("10:00", { stage: 1, actor: "coordinator" }),
    );
    const stage = (number: number, approvalOutOfDate: boolean) => ({
      number,
      state: "review",
      branches: [],
      plans: { written: 1, total: 1 },
      needsPerson: true,
      approval: null,
      approvalOutOfDate,
    });
    const agreedWith = (stages: ReadonlyArray<ReturnType<typeof stage>>) =>
      joined(ledger, { state: { parts: [part("desk")], stages } }).agreed;
    const agreed = { at: at("10:00"), by: "coordinator", text: null } as const;
    assert.deepStrictEqual(agreedWith([stage(1, true)]), { ...agreed, outOfDate: true });
    assert.deepStrictEqual(agreedWith([stage(1, false), stage(2, true)]), {
      ...agreed,
      outOfDate: false,
    });
  });

  it("an approval without a time counts by its place and is no recorded fact", () => {
    const facts = joined(ledgerOf(...begun, { type: "nod", batch: "first" }));
    assert.strictEqual(facts.agreed?.at, at("08:20"));
    assert.deepStrictEqual(facts.recorded, { at: at("08:20"), what: "plan written" });
  });
});

describe("the run feed's rows", () => {
  const holds = (...rows: ReadonlyArray<object>) => ledgerOf(...begun, ...rows);
  const inFolder = feedRow("12:00", "run-opened", { run: "r1", folder: "desk" });
  const counted = (rows: ReadonlyArray<FeedRow>, ledgers: Readonly<Record<string, LedgerRows>>) =>
    [...feedByPiece(rows, new Map(Object.entries(ledgers)), NOW)].flatMap(([slug, pieces]) =>
      [...pieces].map(([id, feed]) => ({ slug, part: id, ran: feed.ranAt, last: feed.last?.at })),
    );
  const forOne = [{ slug: "one", part: "desk", ran: at("12:00"), last: at("12:00") }];

  it("a row that fits two initiatives belongs to none", () => {
    assert.deepStrictEqual(counted([inFolder], { one: holds(), two: holds() }), []);
  });

  it.each([
    { name: "one initiative has the piece", ledgers: { one: holds() }, expected: forOne },
    {
      name: "the second was closed before the row",
      ledgers: { one: holds(), two: holds({ type: "initiative-closed", at: at("11:59") }) },
      expected: forOne,
    },
    {
      name: "the second was closed in the row's minute",
      ledgers: { one: holds(), two: holds({ type: "initiative-closed", at: at("12:00") }) },
      expected: forOne,
    },
    {
      name: "the second was closed only after the row",
      ledgers: { one: holds(), two: holds({ type: "initiative-closed", at: at("12:01") }) },
      expected: [],
    },
    {
      name: "the only one began after the row",
      ledgers: { one: ledgerOf({ ...created, at: at("12:01") }, split("12:02", "desk")) },
      expected: [],
    },
    { name: "nobody has it", ledgers: { one: ledgerOf(created) }, expected: [] },
  ])("counts a row that names no initiative by its folder: $name", ({ ledgers, expected }) => {
    assert.deepStrictEqual(counted([inFolder], ledgers as Record<string, LedgerRows>), expected);
  });

  it("follows the initiative its run named, over the folder", () => {
    const rows = [
      feedRow("11:00", "run-opened", { run: "r1", initiative: "two", part: "rail" }),
      feedRow("12:00", "gate-settled", { run: "r1", part: "rail", folder: "desk" }),
    ];
    assert.deepStrictEqual(counted(rows, { one: holds(), two: holds() }), [
      { slug: "two", part: "rail", ran: at("12:00"), last: at("12:00") },
    ]);
  });

  it("keeps the first start, the last run or gate and the last row apart", () => {
    const named = { run: "r1", initiative: "one", part: "desk" };
    const rows = [
      feedRow("10:00", "heartbeat", named),
      feedRow("13:00", "gate-settled", named),
      feedRow("11:00", "run-opened", named),
      feedRow("14:00", "run-settled", named),
      feedRow("23:01", "gate-opened", named),
    ];
    assert.deepStrictEqual(feedByPiece(rows, new Map(), NOW).get("one")?.get("desk"), {
      startedAt: at("11:00"),
      ranAt: at("13:00"),
      last: { at: at("14:00"), what: "run-settled" },
    });
  });
});

describe("finished", () => {
  const gate = (time: string, wave: number, of = 2) =>
    row("gate-pass", time, "desk", { revision: COMMIT, wave, of });
  const heldAt = (time: string) => ({ [COMMIT]: { direct: false, time } });

  it.each([
    {
      ledger: ledgerOf(...begun, row("merged", "15:00", "desk", { commit: COMMIT })),
      input: {},
      by: "ledger",
    },
    {
      ledger: ledgerOf(...begun),
      input: { requests: [request({ state: "merged", mergedAt: at("15:00") })] },
      by: "pull-request",
    },
    {
      ledger: ledgerOf(...begun, gate("13:00", 1), gate("14:00", 2)),
      input: {
        repository: { branches: { tips: new Map(), held: branchesOf([], heldAt("15:00")).held } },
      },
      by: "final-gate",
    },
    {
      ledger: ledgerOf(...begun),
      input: {
        repository: {
          branches: branchesOf([{ commit: COMMIT, time: "14:00" }], heldAt("15:00")),
        },
      },
      by: "branch",
    },
  ] as const)("finished by $by", ({ ledger, input, by }) => {
    const facts = joined(ledger, input);
    assert.deepStrictEqual(facts.finished, { at: at("15:00"), reason: "merged", by });
    assert.strictEqual(facts.marks.merged.state, "yes");
  });

  it("a later run reopens a piece whose final gate passed on the default branch", () => {
    const ledger = ledgerOf(...begun, gate("14:00", 2));
    const branches = branchesOf([], { [COMMIT]: { direct: true, time: "13:00" } });
    const repository = { branches };
    assert.deepStrictEqual(joined(ledger, { repository }).finished, {
      at: at("14:00"),
      reason: "merged",
      by: "final-gate",
    });
    assert.deepStrictEqual(
      joined(ledgerOf(...begun, gate("14:00", 2), row("merged", "14:30", "desk")), { repository })
        .finished,
      { at: at("14:30"), reason: "merged", by: "ledger" },
    );
    const feed = new Map([["desk", { startedAt: at("15:00"), ranAt: at("15:00"), last: null }]]);
    assert.isNull(joined(ledger, { repository, feed }).finished);
  });

  it("is not merged by a gate of an earlier step", () => {
    const branches = { tips: new Map(), held: branchesOf([], heldAt("15:00")).held };
    const facts = joined(ledgerOf(...begun, gate("14:00", 1)), { repository: { branches } });
    assert.isNull(facts.finished);
  });

  it("the earliest proof of a merge gives its time", () => {
    const ledger = ledgerOf(...begun, row("merged", "18:00", "desk"));
    const input = {
      requests: [request({ state: "merged", mergedAt: at("15:00") })],
    };
    const ranAt = (time: string) => ({
      ...input,
      feed: new Map([["desk", { startedAt: at("09:00"), ranAt: at(time), last: null }]]),
    });
    assert.strictEqual(joined(ledger, input).finished?.at, at("15:00"));
    assert.strictEqual(joined(ledger, ranAt("15:00")).finished?.at, at("15:00"));
    assert.deepStrictEqual(joined(ledger, ranAt("15:01")).finished, {
      at: at("18:00"),
      reason: "merged",
      by: "ledger",
    });
    assert.isNull(joined(ledger, ranAt("18:01")).finished);
  });

  it("does not count a merge later than the reading", () => {
    const ledger = ledgerOf(...begun, row("merged", "23:01", "desk"));
    const facts = joined(ledger);
    assert.isNull(facts.finished);
    assert.strictEqual(facts.recorded?.at, at("08:20"));
  });

  it("believes a ledger without any times that says merged", () => {
    const ledger = ledgerOf(
      { type: "split", parts: [{ id: "desk", wave: 1 }] },
      { type: "merged", part: "desk" },
    );
    assert.deepStrictEqual(joined(ledger, { status: "merged" }).finished, {
      at: at("22:00"),
      reason: "merged",
      by: "ledger",
    });
  });

  const dropped = split("16:00", { id: "desk", status: "dropped" });
  const closing = { type: "initiative-closed", at: at("17:00") };
  it("a closed or dropped piece is not merged", () => {
    for (const { rows, status, time, reason } of [
      { rows: [dropped], status: "dropped", time: "16:00", reason: "dropped" },
      { rows: [closing], status: "specced", time: "17:00", reason: "closed" },
      { rows: [dropped, closing], status: "dropped", time: "16:00", reason: "dropped" },
    ]) {
      const facts = joined(ledgerOf(...begun, ...rows), { status });
      assert.deepStrictEqual<unknown>(facts.finished, { at: at(time), reason, by: "ledger" });
      assert.strictEqual(facts.marks.merged.state, "no");
      assert.notStrictEqual(facts.marks.released.state, "yes");
    }
  });

  it("is merged when a proof of it stands beside the closing", () => {
    const facts = joined(ledgerOf(...begun, closing), {
      requests: [request({ state: "merged", mergedAt: at("15:00") })],
    });
    assert.deepStrictEqual(facts.finished, {
      at: at("15:00"),
      reason: "merged",
      by: "pull-request",
    });
  });
});

describe("its branch", () => {
  const recordedWith = (branches: BranchFacts) =>
    joined(ledgerOf(...begun), { repository: { branches } }).recorded;
  const plan = { at: at("08:20"), what: "plan written" };

  it("a commit on the piece's branch is a recorded fact", () => {
    assert.deepStrictEqual(
      recordedWith(
        branchesOf([
          { commit: COMMIT, time: "14:00" },
          { commit: OTHER, time: "14:30" },
        ]),
      ),
      { at: at("14:30"), what: "commit on its branch" },
    );
  });

  const assertIgnoredBranch = (branches: BranchFacts) => {
    const facts = joined(ledgerOf(...begun), { repository: { branches } });
    assert.deepStrictEqual(facts.recorded, plan);
    assert.isNull(facts.finished);
    assert.strictEqual(facts.marks.merged.state, "no");
    // A counted branch would show here that its last commit is not the one the gate passed.
    const gate = row("gate-pass", "08:30", "desk", { revision: OTHER, wave: 1, of: 1 });
    const { built } = joined(ledgerOf(...begun, gate), { repository: { branches } }).marks;
    assert.deepStrictEqual(built, {
      state: "yes",
      at: at("08:30"),
      detail: `checks passed on ${OTHER}`,
    });
  };

  it("a branch without commits of its own is not merged", () => {
    assertIgnoredBranch(
      branchesOf([{ commit: COMMIT, time: "14:00" }], {
        [COMMIT]: { direct: true, time: "14:00" },
      }),
    );
  });

  it("does not count when it is as old as the initiative", () => {
    assertIgnoredBranch(branchesOf([{ commit: COMMIT, time: "08:00" }]));
  });

  it("a time after the reading is ignored", () => {
    assertIgnoredBranch(branchesOf([{ commit: COMMIT, time: "23:01" }]));
  });

  it("a gate for a commit that is not its last is not built", () => {
    const gate = row("gate-pass", "13:00", "desk", { revision: OTHER, wave: 1, of: 1 });
    const branches = branchesOf([{ commit: COMMIT, time: "14:00" }]);
    assert.deepStrictEqual(
      joined(ledgerOf(...begun, gate), { repository: { branches } }).marks.built,
      { state: "no", at: at("13:00"), detail: "checks passed on an older commit" },
    );
  });

  it("says when its repository was not found or could not be read", () => {
    const ledger = ledgerOf(...begun);
    const lost = joined(ledger, { repository: { found: false } });
    assert.isFalse(lost.repoFound);
    assert.deepStrictEqual(lost.marks.merged, {
      state: "cannot-tell",
      detail: "its repository was not found here",
    });
    assert.strictEqual(
      joined(ledger, { repository: { branches: "failed" } }).marks.merged.state,
      "cannot-tell",
    );
  });
});

describe("its pull request", () => {
  const numbers = (ledger: LedgerRows, requests: ReadonlyArray<SyncedRequest>) =>
    joined(ledger, { requests }).request?.url ?? null;
  const url = (number: number) => `https://github.com/org/app/pull/${number}`;
  const numbered = (number: number, overrides: Partial<SyncedRequest> = {}) =>
    request({ number, url: url(number), ...overrides });

  it("is the one its ledger names, before one on its branch", () => {
    const requests = [numbered(8), numbered(7, { headBranch: "other" })];
    const naming = (mr: string) => ledgerOf(...begun, row("mr-opened", "12:00", "desk", { mr }));
    assert.strictEqual(numbers(naming(url(7)), requests), url(7));
    assert.strictEqual(numbers(naming("#7"), requests), url(7));
    assert.strictEqual(numbers(naming("org/app#7"), requests), url(7));
    assert.strictEqual(numbers(naming("else/app#7"), requests), url(8));
  });

  it.each([
    { name: "none is synced", requests: [], found: null },
    {
      name: "the newest link of several on its branch",
      requests: [
        numbered(7),
        numbered(9, { linkedAt: at("14:00") }),
        numbered(8, { linkedAt: at("13:00") }),
      ],
      found: url(9),
    },
    {
      name: "one of another repository",
      requests: [numbered(7, { repository: "org/site" })],
      found: null,
    },
    {
      name: "one of another branch",
      requests: [numbered(7, { headBranch: "desk-2" })],
      found: null,
    },
    {
      name: "one linked before the initiative began",
      requests: [numbered(7, { linkedAt: "2026-12-20T07:59:59Z" })],
      found: null,
    },
    {
      name: "one linked as the initiative began",
      requests: [numbered(7, { linkedAt: at("08:00") })],
      found: null,
    },
  ])("is found by its branch: $name", ({ requests, found }) => {
    assert.strictEqual(numbers(ledgerOf(...begun), requests), found);
  });

  it("is reported as named when no chat synced it", () => {
    const ledger = ledgerOf(...begun, row("mr-opened", "12:00", "desk", { mr: url(7) }));
    assert.deepStrictEqual(joined(ledger).request, {
      url: url(7),
      state: "unknown",
      checks: "unknown",
      head: null,
      syncedAt: at("12:00"),
    });
  });

  it.each([
    { name: "opened", fields: {}, recorded: { at: at("12:00"), what: "request opened" } },
    {
      name: "pushed to",
      fields: { pushedAt: at("13:00") },
      recorded: { at: at("13:00"), what: "request pushed to" },
    },
    {
      name: "merged",
      fields: { pushedAt: at("13:00"), mergedAt: at("14:00") },
      recorded: { at: at("14:00"), what: "request merged" },
    },
  ])("is a recorded fact when it was $name", ({ fields, recorded }) => {
    const facts = joined(ledgerOf(...begun), { requests: [request(fields)] });
    assert.deepStrictEqual(facts.recorded, recorded);
  });
});

it("joins every source into one piece", () => {
  const facts = joined(
    ledgerOf(...begun, row("gate-pass", "13:00", "desk", { revision: COMMIT, wave: 1, of: 1 })),
    {
      state: { parts: [part("desk", { dependsOn: ["rail"], wave: 3 })], stages: null },
      feed: new Map([
        [
          "desk",
          {
            startedAt: at("09:00"),
            ranAt: at("12:30"),
            last: { at: at("12:45"), what: "run ended" },
          },
        ],
      ]),
      repository: { branches: branchesOf([{ commit: COMMIT, time: "12:40" }]) },
      requests: [request()],
    },
  );
  assert.deepStrictEqual(facts, {
    part: "desk",
    title: "The desk",
    repo: "app",
    repoFound: true,
    stage: 3,
    status: "specced",
    dependsOn: ["rail"],
    planned: true,
    agreed: null,
    startedAt: at("09:00"),
    recorded: { at: at("13:00"), what: "gate passed" },
    ranAt: at("13:00"),
    finished: null,
    request: {
      url: "https://github.com/org/app/pull/7",
      state: "open",
      checks: "passing",
      head: null,
      syncedAt: at("22:30"),
    },
    marks: {
      built: { state: "yes", at: at("13:00") },
      merged: { state: "no" },
      released: { state: "cannot-tell", detail: "not asked" },
    },
  });
});
