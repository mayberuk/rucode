import type { CoordinatorScope } from "@t3tools/contracts/coordinator";
import { describe, expect, it } from "vite-plus/test";

import { matchCoordinatorScope, pickCoordinatorForSubject } from "./index.ts";

const emptySubject = { repository: null, branch: null, title: null };
const personal = { patterns: ["github.com/mayberuk/*"], unmatched: false };
const work = { patterns: ["gitlab.sezzle.com/*", "MOBILE-*"], unmatched: false };
const catchAll = { patterns: [], unmatched: true } satisfies CoordinatorScope;

describe("matchCoordinatorScope", () => {
  it.each([
    ["github.com/mayberuk/rucode", "pattern"],
    ["GITHUB.COM/Mayberuk/RuCode", "pattern"],
    ["github.com/pingdotgg/t3code", null],
    ["gitlab.com/mayberuk/rucode", null],
    ["githubXcom/mayberuk/rucode", null],
    ["mirror.github.com/mayberuk/rucode", null],
    ["github.com/mayberuk/", null],
    ["github.com//rucode", null],
    ["https://github.com/mayberuk/rucode", null],
    ["", null],
    [null, null],
  ])("matches the repository identity %j against the owner glob", (repository, expected) => {
    expect(matchCoordinatorScope(personal, { ...emptySubject, repository })).toBe(expected);
  });

  it("matches a whole GitLab host, including nested repository paths", () => {
    expect(
      matchCoordinatorScope(work, {
        ...emptySubject,
        repository: "gitlab.sezzle.com/platform/mobile/checkout",
      }),
    ).toBe("pattern");
  });

  it("matches an uppercase literal repository glob against a lowercase identity", () => {
    expect(
      matchCoordinatorScope(
        { patterns: ["GITHUB.COM/MAYBERUK/RUCODE"], unmatched: false },
        {
          ...emptySubject,
          repository: "github.com/mayberuk/rucode",
        },
      ),
    ).toBe("pattern");
  });

  it.each([
    ["gitlab.sezzle.com/platform/checkout", "pattern"],
    ["sezzle.com/platform/checkout", null],
    [".sezzle.com/platform/checkout", null],
  ])("requires a host wildcard to consume at least one character in %j", (repository, expected) => {
    expect(
      matchCoordinatorScope(
        { patterns: ["*.sezzle.com/*"], unmatched: false },
        {
          ...emptySubject,
          repository,
        },
      ),
    ).toBe(expected);
  });

  it.each([
    ["github.com/mayberuk/rucode", "pattern"],
    ["github.com/mayberuk/t3-rucode", "pattern"],
    ["github.com/mayberuk/t3-rucode-ui", null],
  ])(
    "matches an anchored repository suffix with a zero-or-more wildcard in %j",
    (repository, expected) => {
      expect(
        matchCoordinatorScope(
          { patterns: ["github.com/mayberuk/*rucode"], unmatched: false },
          {
            ...emptySubject,
            repository,
          },
        ),
      ).toBe(expected);
    },
  );

  it.each([
    ["mobile-12712-fix", null, "pattern"],
    [null, "MOBILE-12709 crash", "pattern"],
    ["feature/unrelated", "(mobile-0)", "pattern"],
    ["fix/AUTOMOBILE-3", "AUTOMOBILE-3", null],
    ["feature_mobile-3", null, null],
    [null, "MOBILE-3D", null],
    ["mobile-", "MOBILE-abc", null],
    ["", "", null],
    [null, null, null],
  ])("matches ticket keys in branch %j or title %j", (branch, title, expected) => {
    expect(matchCoordinatorScope(work, { repository: null, branch, title })).toBe(expected);
  });

  it.each([
    ["feat/MOBILE-12-test", "pattern"],
    ["feat/MOBILE-123-and-MOBILE-12", "pattern"],
    ["feat/MOBILE-123-test", null],
  ])("matches a complete ticket key against a literal pattern in %j", (branch, expected) => {
    expect(
      matchCoordinatorScope(
        { patterns: ["MOBILE-12"], unmatched: false },
        {
          ...emptySubject,
          branch,
        },
      ),
    ).toBe(expected);
  });

  it("uses unmatched only after checking the scope's own patterns", () => {
    const scope = { ...personal, unmatched: true };
    expect(
      matchCoordinatorScope(scope, { ...emptySubject, repository: "github.com/mayberuk/rucode" }),
    ).toBe("pattern");
    expect(matchCoordinatorScope(scope, emptySubject)).toBe("unmatched");
  });
});

describe("pickCoordinatorForSubject", () => {
  const first = { key: "personal", scope: personal };
  const second = { key: "work", scope: work };
  const fallback = { key: "fallback", scope: catchAll };
  const subject = { ...emptySubject, repository: "github.com/mayberuk/rucode" };

  it.each([
    ["a preceding catch-all", [fallback, second, first], subject, "personal"],
    ["a following catch-all", [first, fallback], subject, "personal"],
    ["two pattern matches", [second, first], { ...subject, title: "MOBILE-1" }, "work"],
    ["two catch-alls", [fallback, { ...fallback, key: "later" }], emptySubject, "fallback"],
    ["no matches", [first, second], emptySubject, null],
    ["no candidates", [], subject, null],
    ["one fallback and one miss", [second, fallback], subject, "fallback"],
    ["duplicate matching candidate", [first, first, fallback], subject, "personal"],
  ] as const)("picks the right candidate with %s", (_description, candidates, input, expected) => {
    expect(pickCoordinatorForSubject(candidates, input)).toBe(expected);
  });
});
