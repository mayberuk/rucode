import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type GrantAction,
  type GrantEntry,
  GrantEntryId,
  type GrantFacts,
  type GrantLimits,
  GrantRequest,
  GrantVerdict,
} from "@t3tools/contracts/coordinator";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { evaluateGrant, normalizePath } from "./grant.ts";

const id = (name: string) => GrantEntryId.make(`grant_${name}`);

const entry = (
  action: GrantAction,
  overrides: Partial<GrantEntry> = {},
  limits: GrantLimits = {},
): GrantEntry => ({
  id: id(action),
  section: "without-asking",
  action,
  label: action,
  words: "quoted words",
  saidOn: "2026-12-12",
  limits,
  enabled: true,
  updatedAt: "2026-12-12T09:00:00.000Z",
  retiredAt: null,
  usedToday: 0,
  ...overrides,
});

const stillYours = (action: GrantAction) => entry(action, { section: "still-yours" });

const ledger: ReadonlyArray<GrantEntry> = [
  entry(
    "merge",
    {},
    { repositories: ["github.com/mayberuk/cc-plugins", "github.com/mayberuk/rucode"] },
  ),
  entry("publish"),
  entry("answer-dispatch-decision"),
  entry("restart-rucode", {}, { requireIdle: "no-pending-wait-or-subagent" }),
  entry("start-driver"),
  entry("stop-process"),
  entry("raise-spend-ceiling", {}, { maxRaiseFraction: 0.25 }),
  entry("open-draft-pull-request", {}, { repositories: ["github.com/mayberuk/*"] }),
  entry("delete-own-creation"),
  stillYours("secrets"),
  stillYours("merge-outside-grant"),
  stillYours("post-in-your-name"),
  stillYours("make-public"),
  stillYours("spend-beyond-limit"),
  stillYours("edit-in-overseen-worktree"),
];

const idle: GrantFacts = {
  pendingWaits: 0,
  pendingSubagents: 0,
  runsMidStep: 0,
  ownCreation: true,
  overseenWorktrees: [],
};

const decide = (
  request: GrantRequest,
  facts: Partial<GrantFacts> = {},
  entries: ReadonlyArray<GrantEntry> = ledger,
) => evaluateGrant(request, entries, { ...idle, ...facts });

const allowed = (action: GrantAction) => ({ allowed: true, entryId: id(action) });

describe("evaluateGrant: merge and publish", () => {
  it("allows merging another repository named in the grant", () => {
    expect(
      decide({ action: "merge", repository: "github.com/mayberuk/cc-plugins", pullRequest: 7 }),
    ).toEqual(allowed("merge"));
  });

  it.each(["dispatch", "rucode"] as const)("allows publishing %s", (target) => {
    expect(decide({ action: "publish", target })).toEqual(allowed("publish"));
  });
});

describe("evaluateGrant: repository scope", () => {
  const merge = (repository: string): GrantRequest => ({
    action: "merge",
    repository,
    pullRequest: 7,
  });
  const open = (repository: string): GrantRequest => ({
    action: "open-pull-request",
    repository,
    draft: true,
  });
  const outsideGrant = {
    allowed: false,
    reason: "outside-grant",
    entryId: null,
    needsCallCard: true,
  };

  it.each([
    "github.com/mayberuk/rucode",
    "mayberuk/rucode",
    "https://github.com/mayberuk/rucode",
    "https://github.com/mayberuk/rucode/",
    "https://github.com/mayberuk/rucode.git",
    "https://github.com/mayberuk/rucode.git/",
    "https://GitHub.COM/Mayberuk/RuCode.GIT",
  ])("allows a merge and a draft pull request for %s", (repository) => {
    expect(decide(merge(repository))).toEqual(allowed("merge"));
    expect(decide(open(repository))).toEqual(allowed("open-draft-pull-request"));
  });

  it.each([
    "gitlab.example.com/mayberuk/rucode",
    "evil.com/rucode",
    "github.com.evil.com/mayberuk/rucode",
    "https://evil.com/github.com/mayberuk/rucode",
    "gitHub.com@evil.com/mayberuk/rucode",
    "https://github.com@evil.com/mayberuk/rucode",
    "other-owner/rucode",
    "https://github.com/MayberuK-Other/RuCode.git/",
    "https://gitlab.example.com/mayberuk/rucode.git",
    "mayberuk/rucode/extra",
    "github.com/mayberuk/rucode/extra",
    "https://github.com/mayberuk/other/../rucode",
    "https://github.com/mayberuk//rucode",
    "https://github.com/mayberuk/rucode?ref=main",
    "http://github.com/mayberuk/rucode",
    "git@github.com:mayberuk/rucode.git",
    "ssh://git@github.com/mayberuk/rucode.git",
    "github.com/mayberuk/",
    "github.com/mayberuk/..",
    "github.com/mayberuk/rucode.git",
    "mayberuk/rucode.git",
    "https://github.com/mayberuk/rucode.git.git",
    "",
  ])(
    "refuses a merge and a draft pull request for %j with their repository scopes",
    (repository) => {
      expect(decide(merge(repository))).toEqual({
        ...outsideGrant,
        repositories: ["github.com/mayberuk/cc-plugins", "github.com/mayberuk/rucode"],
      });
      expect(decide(open(repository))).toEqual({
        ...outsideGrant,
        repositories: ["github.com/mayberuk/*"],
      });
    },
  );

  it.each(["github.com/mayberuk/rucode-fork", "https://github.com/mayberuk/RuCode-Fork.git"])(
    "does not treat %s as the granted repository",
    (repository) => {
      expect(decide(merge(repository))).toMatchObject(outsideGrant);
      expect(
        decide(open(repository), {}, [
          entry("open-draft-pull-request", {}, { repositories: ["github.com/mayberuk/rucode"] }),
        ]),
      ).toMatchObject(outsideGrant);
    },
  );

  const nestedRepository = "gitlab.com/group/sub/project";
  const nestedScope = { repositories: [nestedRepository] };

  it("allows a merge and a draft pull request explicitly scoped to a GitLab subgroup", () => {
    expect(decide(merge(nestedRepository), {}, [entry("merge", {}, nestedScope)])).toEqual(
      allowed("merge"),
    );
    expect(
      decide(open(nestedRepository), {}, [entry("open-draft-pull-request", {}, nestedScope)]),
    ).toEqual(allowed("open-draft-pull-request"));
  });

  it("allows an unrestricted merge in a GitLab subgroup and keeps the draft default scoped", () => {
    expect(decide(merge(nestedRepository), {}, [entry("merge")])).toEqual(allowed("merge"));
    expect(decide(open(nestedRepository), {}, [entry("open-draft-pull-request")])).toEqual({
      ...outsideGrant,
      repositories: ["github.com/mayberuk/*"],
    });
  });

  it.each([
    ["disabled", { enabled: false }],
    ["retired", { retiredAt: "2026-12-12T10:00:00.000Z" }],
  ] as const)("cites the %s GitLab subgroup entry", (_state, overrides) => {
    const refused = { allowed: false, reason: "disabled", needsCallCard: true };
    expect(decide(merge(nestedRepository), {}, [entry("merge", overrides, nestedScope)])).toEqual({
      ...refused,
      entryId: id("merge"),
    });
    expect(
      decide(open(nestedRepository), {}, [
        entry("open-draft-pull-request", overrides, nestedScope),
      ]),
    ).toEqual({ ...refused, entryId: id("open-draft-pull-request") });
  });

  it.each([
    "github.com/group/sub/project",
    "GitHub.COM/group/sub/project",
    "gitlab.com/group/../project",
    "gitlab.com/group/./project",
    "gitlab.com/group//project",
  ])("rejects %s even when an entry names it", (repository) => {
    const limits = { repositories: [repository] };
    expect(decide(merge(repository), {}, [entry("merge")])).toEqual(outsideGrant);
    expect(decide(open(repository), {}, [entry("open-draft-pull-request", {}, limits)])).toEqual({
      ...outsideGrant,
      ...limits,
    });
  });

  it("only reports repository patterns from enabled, unretired entries", () => {
    expect(
      decide(merge("other/repository"), {}, [
        entry("merge", {}, { repositories: ["github.com/first/repo"] }),
        entry("merge", { enabled: false }, { repositories: ["github.com/disabled/repo"] }),
        entry(
          "merge",
          { retiredAt: "2026-12-12T10:00:00.000Z" },
          { repositories: ["github.com/retired/repo"] },
        ),
        entry("merge", {}, { repositories: ["github.com/second/repo", "github.com/first/repo"] }),
      ]),
    ).toEqual({
      ...outsideGrant,
      repositories: ["github.com/first/repo", "github.com/second/repo"],
    });
  });

  it("decodes current and older refusals", () => {
    const decode = Schema.decodeUnknownSync(GrantVerdict);
    expect(decode(outsideGrant)).toEqual(outsideGrant);
    const refusal = { ...outsideGrant, repositories: ["github.com/mayberuk/rucode"] };
    expect(decode(refusal)).toEqual(refusal);
  });
});

describe("evaluateGrant: dispatch decisions", () => {
  const answer = (personOnly: "secret" | "outside-grant" | null): GrantRequest => ({
    action: "answer-dispatch-decision",
    dir: "/repo/wt",
    decisionId: "d1",
    personOnly,
  });

  it("allows answering a decision that is not person-only", () => {
    expect(decide(answer(null))).toEqual(allowed("answer-dispatch-decision"));
  });

  it("requires an explicit personOnly value on the wire", () => {
    const decode = Schema.decodeUnknownSync(GrantRequest);
    expect(() =>
      decode({ action: "answer-dispatch-decision", dir: "/repo/wt", decisionId: "d1" }),
    ).toThrow("personOnly");
    expect(decode(answer(null))).toEqual(answer(null));
  });

  it.each([
    ["secret", "secrets"],
    ["outside-grant", "merge-outside-grant"],
  ] as const)("refuses a %s person-only decision with a call card", (personOnly, entryName) => {
    expect(decide(answer(personOnly))).toEqual({
      allowed: false,
      reason: "person-only",
      entryId: id(entryName),
      needsCallCard: true,
    });
  });

  it("refuses a person-only decision even when no entry mentions it", () => {
    expect(decide(answer("secret"), {}, [entry("answer-dispatch-decision")])).toEqual({
      allowed: false,
      reason: "person-only",
      entryId: null,
      needsCallCard: true,
    });
  });
});

describe("evaluateGrant: make-public", () => {
  it("is never allowed, with a call card", () => {
    expect(decide({ action: "make-public", target: "github.com/mayberuk/rucode" })).toEqual({
      allowed: false,
      reason: "still-yours",
      entryId: id("make-public"),
      needsCallCard: true,
    });
  });

  it("is refused even when an entry in the without-asking section names it", () => {
    expect(decide({ action: "make-public", target: "a page" }, {}, [entry("make-public")])).toEqual(
      { allowed: false, reason: "still-yours", entryId: null, needsCallCard: true },
    );
  });
});

describe("evaluateGrant: draft pull requests", () => {
  const open = (repository: string, draft: boolean): GrantRequest => ({
    action: "open-pull-request",
    repository,
    draft,
  });

  it("allows a draft pull request on a github.com/mayberuk repository", () => {
    expect(decide(open("github.com/mayberuk/rucode", true))).toEqual(
      allowed("open-draft-pull-request"),
    );
  });

  it("refuses a draft pull request on github.com/pingdotgg/t3code with a call card", () => {
    expect(decide(open("github.com/pingdotgg/t3code", true))).toEqual({
      allowed: false,
      reason: "outside-grant",
      entryId: null,
      needsCallCard: true,
      repositories: ["github.com/mayberuk/*"],
    });
  });

  it("refuses a pull request that is not a draft, even on a mayberuk repository", () => {
    expect(decide(open("github.com/mayberuk/rucode", false))).toEqual({
      allowed: false,
      reason: "outside-grant",
      entryId: null,
      needsCallCard: true,
    });
  });

  it("keeps to github.com/mayberuk when the entry names no repositories", () => {
    const bare = [entry("open-draft-pull-request")];
    expect(decide(open("github.com/mayberuk/x", true), {}, bare)).toEqual(
      allowed("open-draft-pull-request"),
    );
    expect(decide(open("github.com/pingdotgg/t3code", true), {}, bare)).toMatchObject({
      allowed: false,
      needsCallCard: true,
      repositories: ["github.com/mayberuk/*"],
    });
  });

  it("follows the repositories the entry lists", () => {
    const narrow = [
      entry("open-draft-pull-request", {}, { repositories: ["github.com/mayberuk/rucode"] }),
    ];
    expect(decide(open("github.com/mayberuk/other", true), {}, narrow)).toMatchObject({
      allowed: false,
    });
  });
});

describe("evaluateGrant: spend ceiling", () => {
  const raise = (currentUsd: number, newUsd: number): GrantRequest => ({
    action: "raise-spend-ceiling",
    run: ThreadId.make("driver-1"),
    currentUsd,
    newUsd,
  });

  it.each([
    [100, 125],
    [100, 100],
    [100, 90],
    [3, 3.75],
  ])("allows a raise from %d to %d (at most a quarter)", (current, next) => {
    expect(decide(raise(current, next))).toEqual(allowed("raise-spend-ceiling"));
  });

  it("refuses a 26% raise as over the limit, with a call card", () => {
    expect(decide(raise(100, 126))).toEqual({
      allowed: false,
      reason: "limit-exceeded",
      entryId: id("raise-spend-ceiling"),
      needsCallCard: true,
      agreedUsd: 100,
    });
  });

  it.each([
    { earlier: [100], from: 110, to: 125, agreed: null },
    { earlier: [100], from: 110, to: 126, agreed: 100 },
    { earlier: [100, 110], from: 120, to: 126, agreed: 100 },
    // Somebody agreed 200 after the first raise, so raises are measured from there.
    { earlier: [100], from: 200, to: 250, agreed: null },
    { earlier: [100, 200], from: 220, to: 251, agreed: 200 },
    // Somebody lowered it to 40, so the old limit no longer allows more.
    { earlier: [100], from: 40, to: 51, agreed: 40 },
  ])("counts raises from $earlier together: $from to $to", ({ earlier, from, to, agreed }) => {
    expect(decide(raise(from, to), { raisedFromUsd: earlier })).toEqual(
      agreed === null
        ? allowed("raise-spend-ceiling")
        : {
            allowed: false,
            reason: "limit-exceeded",
            entryId: id("raise-spend-ceiling"),
            needsCallCard: true,
            agreedUsd: agreed,
          },
    );
  });

  it("allows a raise that float arithmetic would put a hair over the limit", () => {
    const fifth = [entry("raise-spend-ceiling", {}, { maxRaiseFraction: 0.2 })];
    expect(decide(raise(3, 3.6), {}, fifth)).toEqual(allowed("raise-spend-ceiling"));
  });

  it("allows no raise when the entry names no fraction", () => {
    const bare = [entry("raise-spend-ceiling")];
    expect(decide(raise(100, 100), {}, bare)).toEqual(allowed("raise-spend-ceiling"));
    expect(decide(raise(100, 101), {}, bare)).toMatchObject({
      allowed: false,
      reason: "limit-exceeded",
    });
  });
});

describe("evaluateGrant: restart", () => {
  const restart: GrantRequest = { action: "restart-rucode" };

  it("allows a restart when nothing is pending", () => {
    expect(decide(restart)).toEqual(allowed("restart-rucode"));
  });

  it.each([
    ["one pending wait", { pendingWaits: 1 }],
    ["one pending subagent", { pendingSubagents: 1 }],
  ])("refuses a restart with %s, without a call card", (_label, facts) => {
    expect(decide(restart, facts)).toEqual({
      allowed: false,
      reason: "not-idle",
      entryId: id("restart-rucode"),
      needsCallCard: false,
    });
  });

  it("under no-run-mid-step, refuses a run mid-step and allows pending waits", () => {
    const midStep = [entry("restart-rucode", {}, { requireIdle: "no-run-mid-step" })];
    expect(decide(restart, { runsMidStep: 1 }, midStep)).toMatchObject({
      allowed: false,
      reason: "not-idle",
    });
    expect(decide(restart, { pendingWaits: 2 }, midStep)).toEqual(allowed("restart-rucode"));
  });

  it("asks nothing of idleness once the entry names no requirement", () => {
    const relaxed = [entry("restart-rucode")];
    expect(decide(restart, { pendingWaits: 3, runsMidStep: 2 }, relaxed)).toEqual(
      allowed("restart-rucode"),
    );
  });
});

describe("evaluateGrant: restart of a named environment", () => {
  const named: GrantRequest = {
    action: "restart-rucode",
    environmentId: EnvironmentId.make("environment-other"),
  };
  const busyHere = { pendingWaits: 2, pendingSubagents: 1 };
  const notIdle = {
    allowed: false,
    reason: "not-idle",
    entryId: id("restart-rucode"),
    needsCallCard: false,
  };

  it("judges an idle other environment, whatever runs here", () => {
    expect(decide(named, { ...busyHere, namedEnvironment: "idle" })).toEqual(
      allowed("restart-rucode"),
    );
  });

  it.each([
    ["not known idle", { namedEnvironment: "not-idle" as const }],
    ["without any fact about it", {}],
  ])("refuses a named environment %s, though nothing runs here", (_label, facts) => {
    expect(decide(named, facts)).toEqual(notIdle);
    expect(decide(named, facts, [entry("restart-rucode")])).toEqual(notIdle);
  });

  it("treats the coordinator's own environment as naming none", () => {
    expect(decide(named, { namedEnvironment: "self" })).toEqual(allowed("restart-rucode"));
    expect(decide(named, { ...busyHere, namedEnvironment: "self" })).toEqual(notIdle);
  });

  it("judges another environment by its own report under either idle rule", () => {
    const midStep = [entry("restart-rucode", {}, { requireIdle: "no-run-mid-step" })];
    expect(decide(named, { runsMidStep: 1, namedEnvironment: "idle" }, midStep)).toEqual(
      allowed("restart-rucode"),
    );
    expect(decide(named, { namedEnvironment: "not-idle" }, midStep)).toEqual(notIdle);
  });

  it("keeps the entry's other conditions", () => {
    const off = [entry("restart-rucode", { enabled: false })];
    expect(decide(named, { namedEnvironment: "idle" }, off)).toMatchObject({
      allowed: false,
      reason: "disabled",
    });
    expect(decide(named, { namedEnvironment: "idle" }, [])).toMatchObject({
      allowed: false,
      reason: "outside-grant",
    });
  });
});

describe("evaluateGrant: drivers and processes", () => {
  it("allows starting a driver from an approved brief and refuses an unapproved one", () => {
    expect(decide({ action: "start-driver", briefPath: "/b.md", briefApproved: true })).toEqual(
      allowed("start-driver"),
    );
    expect(decide({ action: "start-driver", briefPath: "/b.md", briefApproved: false })).toEqual({
      allowed: false,
      reason: "brief-not-approved",
      entryId: id("start-driver"),
      needsCallCard: true,
    });
  });

  it.each(["runaway", "test-job"] as const)("allows stopping a %s", (kind) => {
    expect(decide({ action: "stop-process", pid: 4242, kind })).toEqual(allowed("stop-process"));
  });
});

describe("evaluateGrant: delete", () => {
  const remove: GrantRequest = { action: "delete", target: { kind: "branch", path: "feat/x" } };

  it("allows deleting a creation of the coordinator's own", () => {
    expect(decide(remove, { ownCreation: true })).toEqual(allowed("delete-own-creation"));
  });

  it("refuses deleting something that is not in the creations ledger, with a call card", () => {
    expect(decide(remove, { ownCreation: false })).toEqual({
      allowed: false,
      reason: "not-own-creation",
      entryId: id("delete-own-creation"),
      needsCallCard: true,
    });
  });
});

describe("evaluateGrant: editing files", () => {
  const edit = (path: string): GrantRequest => ({ action: "edit-files", path });
  const refusedAsOwners = {
    allowed: false,
    reason: "still-yours",
    entryId: id("edit-in-overseen-worktree"),
    needsCallCard: false,
  };

  it.each([
    ["a file inside", "/wt/a/src/x.ts", "/wt/a"],
    ["the root of", "/wt/a", "/wt/a"],
    ["a file inside, whose root has a trailing slash,", "/wt/a/x.ts", "/wt/a/"],
    ["a file inside, reached through a parent step,", "/other/../wt/a/x.ts", "/wt/a"],
    ["a file inside, with Windows separators,", "\\wt\\a\\x.ts", "/wt/a"],
  ])("refuses editing %s an overseen worktree, without a call card", (_label, path, root) => {
    expect(decide(edit(path), { overseenWorktrees: [root] })).toEqual(refusedAsOwners);
  });

  it.each([
    ["a sibling whose name starts the same", "/wt/ab/x.ts"],
    ["a file that steps out through a parent", "/wt/a/../b/x.ts"],
    ["an unrelated file", "/home/me/notes.md"],
  ])("does not treat %s as inside, and refuses it as outside the grant", (_label, path) => {
    expect(decide(edit(path), { overseenWorktrees: ["/wt/a"] })).toEqual({
      allowed: false,
      reason: "outside-grant",
      entryId: null,
      needsCallCard: true,
    });
  });
});

describe("evaluateGrant: entry state", () => {
  const stop: GrantRequest = { action: "stop-process", pid: 1, kind: "runaway" };

  it("refuses with disabled, citing the entry, when it is switched off", () => {
    expect(decide(stop, {}, [entry("stop-process", { enabled: false })])).toEqual({
      allowed: false,
      reason: "disabled",
      entryId: id("stop-process"),
      needsCallCard: true,
    });
  });

  it("refuses with disabled when the entry is retired", () => {
    expect(
      decide(stop, {}, [entry("stop-process", { retiredAt: "2026-12-12T10:00:00.000Z" })]),
    ).toMatchObject({ allowed: false, reason: "disabled", entryId: id("stop-process") });
  });

  it("uses the enabled entry when another for the same action is disabled", () => {
    const live = entry("stop-process", { id: GrantEntryId.make("grant_live") });
    expect(decide(stop, {}, [entry("stop-process", { enabled: false }), live])).toEqual({
      allowed: true,
      entryId: live.id,
    });
  });

  it("refuses as outside the grant when no entry covers the action", () => {
    expect(decide(stop, {}, [])).toEqual({
      allowed: false,
      reason: "outside-grant",
      entryId: null,
      needsCallCard: true,
    });
  });

  it("refuses as still-yours when the person moved the action's entry to that section", () => {
    expect(decide(stop, {}, [stillYours("stop-process")])).toEqual({
      allowed: false,
      reason: "still-yours",
      entryId: id("stop-process"),
      needsCallCard: true,
    });
  });
});

describe("normalizePath", () => {
  it("resolves dot segments and doubled or backslash separators without climbing above the root", () => {
    expect(normalizePath("/tmp//a/./b/../c/")).toBe("/tmp/a/c");
    expect(normalizePath("\\tmp\\a")).toBe("/tmp/a");
    expect(normalizePath("/../../etc")).toBe("/etc");
    expect(normalizePath("")).toBe("/");
    expect(normalizePath("..")).toBe("/");
  });
});
