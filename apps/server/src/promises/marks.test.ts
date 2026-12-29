import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { buildMark, finalGate, mergedMark, releasedMark } from "./marks.ts";
import { type LedgerGate, type ReleaseTags, UnreadableSource } from "./readers.ts";

const GATE_AT = "2026-12-20T10:00:00Z";
const MERGED_AT = "2026-12-21T10:00:00Z";
const HEAD = "a".repeat(40);
const OLDER = "b".repeat(40);

const gate = (overrides: Partial<LedgerGate> = {}): LedgerGate => ({
  at: GATE_AT,
  passed: true,
  commit: HEAD,
  wave: 2,
  of: 2,
  ...overrides,
});
const merged = { at: MERGED_AT, reason: "merged", by: "ledger" } as const;

describe("built", () => {
  it.each([
    {
      name: "the final gate passed on the branch's last commit",
      input: { gates: [gate({ wave: 1 }), gate()], branchCommit: HEAD, branchesFailed: false },
      mark: { state: "yes", at: GATE_AT },
    },
    {
      name: "the gate row holds the commit in short form",
      input: { gates: [gate({ commit: "aaaaaaaa" })], branchCommit: HEAD, branchesFailed: false },
      mark: { state: "yes", at: GATE_AT },
    },
    {
      name: "the branch is not known",
      input: { gates: [gate()], branchCommit: null, branchesFailed: false },
      mark: { state: "yes", at: GATE_AT, detail: `checks passed on ${HEAD}` },
    },
    {
      name: "the repository could not be read",
      input: { gates: [gate()], branchCommit: null, branchesFailed: true },
      mark: { state: "cannot-tell", at: GATE_AT, detail: "its repository could not be read" },
    },
    {
      name: "no gate ran",
      input: { gates: [], branchCommit: HEAD, branchesFailed: false },
      mark: { state: "no", detail: "no gate recorded" },
    },
    {
      name: "a later gate failed",
      input: {
        gates: [gate(), gate({ passed: false })],
        branchCommit: HEAD,
        branchesFailed: false,
      },
      mark: { state: "no", at: GATE_AT, detail: "the last gate did not pass" },
    },
    {
      name: "only an earlier step passed",
      input: { gates: [gate({ wave: 1 })], branchCommit: HEAD, branchesFailed: false },
      mark: { state: "no", at: GATE_AT, detail: "step 1 of 2 passed" },
    },
    {
      name: "the gate does not say which step it was for",
      input: { gates: [gate({ of: null })], branchCommit: HEAD, branchesFailed: false },
      mark: {
        state: "cannot-tell",
        at: GATE_AT,
        detail: "the last gate does not say which step it was for",
      },
    },
    {
      name: "the gate does not name its commit",
      input: { gates: [gate({ commit: null })], branchCommit: HEAD, branchesFailed: false },
      mark: {
        state: "cannot-tell",
        at: GATE_AT,
        detail: "the last gate does not name its commit",
      },
    },
  ])("says $mark.state when $name", ({ input, mark }) => {
    assert.deepStrictEqual<unknown>(buildMark(input), mark);
  });

  it("a pass for an older commit is not built", () => {
    assert.deepStrictEqual(
      buildMark({ gates: [gate({ commit: OLDER })], branchCommit: HEAD, branchesFailed: false }),
      { state: "no", at: GATE_AT, detail: "checks passed on an older commit" },
    );
  });

  it.each([
    { name: "a step was added after it", gates: [gate(), gate({ wave: 2, of: 3 })], commit: null },
    {
      name: "a later gate of the same step failed",
      gates: [gate({ commit: OLDER }), gate({ passed: false })],
      commit: OLDER,
    },
    { name: "none names its step", gates: [gate({ wave: null, of: null })], commit: null },
  ])("finds the final gate when $name", ({ gates, commit }) => {
    assert.strictEqual(finalGate(gates)?.commit ?? null, commit);
  });
});

describe("merged", () => {
  it.each([
    {
      name: "merged",
      input: { finished: merged, repoFound: false, branchesFailed: false },
      mark: { state: "yes", at: MERGED_AT, detail: "recorded in the ledger" },
    },
    {
      name: "dropped",
      input: {
        finished: { ...merged, reason: "dropped" as const },
        repoFound: true,
        branchesFailed: false,
      },
      mark: { state: "no" },
    },
    {
      name: "closed with its initiative",
      input: {
        finished: { ...merged, reason: "closed" as const },
        repoFound: true,
        branchesFailed: false,
      },
      mark: { state: "no" },
    },
    {
      name: "closed where its repository was not found",
      input: {
        finished: { ...merged, reason: "closed" as const },
        repoFound: false,
        branchesFailed: false,
      },
      mark: { state: "cannot-tell", detail: "its repository was not found here" },
    },
    {
      name: "unfinished where its repository could not be read",
      input: { finished: null, repoFound: true, branchesFailed: true },
      mark: { state: "cannot-tell", detail: "its repository could not be read" },
    },
  ])("says $mark.state for a piece that is $name", ({ input, mark }) => {
    assert.deepStrictEqual<unknown>(mergedMark(input), mark);
  });

  it("a merge does not prove built", () => {
    assert.strictEqual(
      mergedMark({ finished: merged, repoFound: true, branchesFailed: false }).state,
      "yes",
    );
    assert.deepStrictEqual(buildMark({ gates: [], branchCommit: HEAD, branchesFailed: false }), {
      state: "no",
      detail: "no gate recorded",
    });
  });
});

describe("released", () => {
  const tags = (fetchedAt: string | null): ReleaseTags => ({
    tags: [
      { name: "v1.9.0", at: "2026-12-19T00:00:00Z" },
      { name: "v1.10.0", at: "2026-12-22T00:00:00Z" },
      { name: "v1.11.0", at: "2026-12-23T00:00:00Z" },
    ],
    version: "three",
    fetchedAt,
  });
  const neverAsked = (commit: string) => Effect.die(`asked for ${commit}`);
  const holding = (names: Readonly<Record<string, ReadonlyArray<string>>>) => (commit: string) =>
    commit in names ? Effect.succeed(new Set(names[commit])) : neverAsked(commit);
  const AFTER = "2026-12-21T10:00:01Z";

  it.effect.each([
    { name: "one commit is in two", held: { [HEAD]: ["v1.11.0", "v1.10.0"] }, first: "v1.10.0" },
    {
      name: "the commits are in different ones",
      held: { [HEAD]: ["v1.11.0"], [OLDER]: ["v1.10.0", "v1.11.0"] },
      first: "v1.10.0",
    },
  ])("names the first version when $name", ({ held, first }) =>
    Effect.gen(function* () {
      const mark = yield* releasedMark({
        repository: "mayberuk/rucode",
        mergedAt: MERGED_AT,
        commits: Object.keys(held),
        tags: tags(null),
        tagsWith: holding(held),
      });
      assert.deepStrictEqual(mark, { state: "yes", at: "2026-12-22T00:00:00Z", detail: first });
    }),
  );

  it.effect("says no when the tags were fetched after the merge and none holds it", () =>
    Effect.gen(function* () {
      const mark = yield* releasedMark({
        repository: "rucode",
        mergedAt: MERGED_AT,
        commits: [HEAD],
        tags: tags(AFTER),
        tagsWith: holding({ [HEAD]: [] }),
      });
      assert.deepStrictEqual(mark, { state: "no" });
    }),
  );

  it.effect.each([
    { name: "before the merge", fetchedAt: "2026-12-21T09:59:59Z" },
    { name: "in the same moment", fetchedAt: MERGED_AT },
    { name: "at a time nobody recorded", fetchedAt: null },
  ])("old tags never say not released: fetched $name", ({ fetchedAt }) =>
    Effect.gen(function* () {
      const mark = yield* releasedMark({
        repository: "rucode",
        mergedAt: MERGED_AT,
        commits: [HEAD],
        tags: tags(fetchedAt),
        tagsWith: holding({ [HEAD]: [] }),
      });
      assert.deepStrictEqual(mark, {
        state: "cannot-tell",
        detail: "the release tags were last fetched before the merge",
      });
    }),
  );

  it.effect.each([
    { name: "another repository", change: { repository: "reviewdesk" }, detail: "not tracked" },
    {
      name: "someone else's repository of that name",
      change: { repository: "else/rucode" },
      detail: "not tracked",
    },
    { name: "a piece without a repository", change: { repository: null }, detail: "not tracked" },
    { name: "a piece that is not merged", change: { mergedAt: null }, detail: "not merged" },
    {
      name: "tags that could not be read",
      change: { tags: null },
      detail: "the release tags could not be read",
    },
    {
      name: "no commit in the default branch",
      change: { commits: [] },
      detail: "none of its commits is in the default branch as last fetched",
    },
  ])("released and installed are never read from merged: $name", ({ change, detail }) =>
    Effect.gen(function* () {
      const mark = yield* releasedMark({
        repository: "rucode",
        mergedAt: MERGED_AT,
        commits: [HEAD],
        tags: tags(AFTER),
        tagsWith: neverAsked,
        ...change,
      });
      assert.deepStrictEqual(mark, { state: "cannot-tell", detail });
    }),
  );

  it.effect("can't tell when git does not say which tags hold the commit", () =>
    Effect.gen(function* () {
      const mark = yield* releasedMark({
        repository: "rucode",
        mergedAt: MERGED_AT,
        commits: [HEAD],
        tags: tags(AFTER),
        tagsWith: () =>
          Effect.fail(new UnreadableSource({ what: "rucode", problem: "git failed" })),
      });
      assert.deepStrictEqual(mark, {
        state: "cannot-tell",
        detail: "the release tags could not be read",
      });
    }),
  );
});
