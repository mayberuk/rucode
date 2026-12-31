import type { RaiseCallParameters, EvidenceSource } from "@t3tools/contracts/coordinator";
import { describe, expect, it } from "vite-plus/test";

import { lintCallCard } from "./callCard.ts";

const repoSource: EvidenceSource = { kind: "repo", ref: "docs/design.md", label: "Design notes" };

const cleanCard = (): RaiseCallParameters => ({
  threadId: null,
  class: "direction",
  question: "Which branch should the coordinator rebase onto?",
  options: [
    { key: "main", label: "Rebase onto main" },
    { key: "keep", label: "Keep the current base" },
  ],
  recommended: "main",
  why: [
    { text: "Main already has the shared contracts.", source: repoSource },
    {
      text: "The base is two weeks behind.",
      source: { kind: "event", ref: "evt-9", label: "Feed" },
    },
  ],
  rejected: [{ option: "keep", text: "It leaves the contracts out of date." }],
  reverse: {
    reversible: true,
    how: "Reset the branch to its old head.",
    cost: "Five minutes",
    undoEstimate: "5 min",
  },
  evidence: [{ label: "Two weeks behind", tone: "info", source: repoSource }],
  evidenceNote: "none",
  comparison: [{ label: "Commits behind", value: 41, unit: "commits" }],
  dispatchDecision: null,
  grantRequest: null,
});

const lint = (changes: Partial<RaiseCallParameters>) =>
  lintCallCard({ ...cleanCard(), ...changes });
const text = (n: number) => "x".repeat(n);

describe("lintCallCard", () => {
  it("checks a supplied outside-grant reason for content and length", () => {
    expect(lint({ outsideGrantReason: "  " })).toEqual([
      { field: "outsideGrantReason", problem: "missing" },
    ]);
    expect(lint({ outsideGrantReason: text(281) })).toEqual([
      { field: "outsideGrantReason", problem: "too-long" },
    ]);
    expect(lint({ outsideGrantReason: text(280) })).toEqual([]);
  });

  it("passes a clean card", () => {
    expect(lintCallCard(cleanCard())).toEqual([]);
  });

  it("passes a clean card with the largest allowed counts and a chosen option", () => {
    const options = ["a", "b", "c", "d"].map((key) => ({ key, label: `Option ${key}` }));
    const why = [0, 1, 2].map((n) => ({ text: `Reason number ${n}.`, source: repoSource }));
    expect(lint({ options, recommended: "d", chosen: "a", why })).toEqual([]);
  });

  describe("bare ids", () => {
    it.each([
      ["a code token with two hyphens and a digit", "Merge 1235-foobar-woowoo now?"],
      ["a UUID", "Reuse 123e4567-e89b-12d3-a456-426614174000 for this?"],
      ["a 7-hex run", "Revert abc1234 first?"],
      ["a longer hex run in capitals", "Revert ABCDEF0123 first?"],
      ["a dp-run run id", "Restart r-20261212T120000Z-abc123 first?"],
      ["a short dp-run run id", "Restart r-1 first?"],
    ])("flags %s in the question", (_label, question) => {
      expect(lint({ question })).toEqual([{ field: "question", problem: "bare-id" }]);
    });

    it.each([
      ["a 6-hex run", "Revert abc123 first?"],
      ["a hyphenated word with no digit", "Use the state-of-the-art route?"],
      ["a token with one hyphen and a digit", "Start phase-2 now?"],
      ["a date", "Decide before 2026-12-13?"],
      ["a hex run inside a longer word", "Revert abc1234xyz first?"],
    ])("does not flag %s", (_label, question) => {
      expect(lint({ question })).toEqual([]);
    });

    it("names the field of each flagged text", () => {
      const card = cleanCard();
      expect(
        lint({
          options: [card.options[0]!, { key: "keep", label: "Keep 1235-foobar-woowoo" }],
          why: [card.why[0]!, { text: "See abc1234 for why.", source: repoSource }],
          rejected: [{ option: "keep", text: "r-20261212T120000Z-abc123 failed." }],
          reverse: { ...card.reverse, how: "Revert abc1234.", cost: "1235-foobar-woowoo" },
          evidence: [{ label: "abc1234", tone: "warn", source: repoSource }],
        }),
      ).toEqual([
        { field: "options[1].label", problem: "bare-id" },
        { field: "why[1].text", problem: "bare-id" },
        { field: "rejected[0].text", problem: "bare-id" },
        { field: "reverse.how", problem: "bare-id" },
        { field: "reverse.cost", problem: "bare-id" },
        { field: "evidence[0].label", problem: "bare-id" },
      ]);
    });

    it("leaves option keys and source refs alone, since they are not shown as text", () => {
      expect(
        lint({
          options: [
            { key: "use-v2-api", label: "Use the new API" },
            { key: "keep", label: "Keep the old one" },
          ],
          recommended: "use-v2-api",
          why: [
            {
              text: "It is faster.",
              source: { kind: "event", ref: "1235-foobar-woowoo", label: "Feed" },
            },
            { text: "It is simpler.", source: repoSource },
          ],
        }),
      ).toEqual([]);
    });
  });

  describe("commands addressed to the person", () => {
    it.each([
      ["a backtick span", "Run `dp wave gate` yourself?"],
      ["a fenced block", "Run this:\n```\ndp wave gate\n```"],
      ["a line starting with a shell prompt", "Run this:\n$ dp wave gate"],
      ["a prompt on the first line", "$ dp wave gate"],
      ["an indented prompt", "Run this:\n  $ dp wave gate"],
    ])("flags %s", (_label, question) => {
      const problems = lint({ question }).filter((issue) => issue.field === "question");
      expect(problems.map((issue) => issue.problem)).toContain("command-for-person");
    });

    it("flags a single-line backtick span as only a command", () => {
      expect(lint({ question: "Run `dp wave gate` yourself?" })).toEqual([
        { field: "question", problem: "command-for-person" },
      ]);
    });

    it.each([
      ["a lone backtick", "It`s fine to wait?"],
      ["a dollar sign inside a line", "It costs $ 5 a day, ok?"],
    ])("does not flag %s", (_label, question) => {
      expect(lint({ question })).toEqual([]);
    });

    it("names the field", () => {
      expect(lint({ reverse: { ...cleanCard().reverse, how: "Run `git reset --hard`." } })).toEqual(
        [{ field: "reverse.how", problem: "command-for-person" }],
      );
    });
  });

  describe("counts", () => {
    it("flags one why and four why, and accepts two and three", () => {
      const reason = { text: "Because.", source: repoSource };
      expect(lint({ why: [reason] })).toEqual([{ field: "why", problem: "count" }]);
      expect(lint({ why: [reason, reason, reason, reason] })).toEqual([
        { field: "why", problem: "count" },
      ]);
      expect(lint({ why: [reason, reason] })).toEqual([]);
      expect(lint({ why: [reason, reason, reason] })).toEqual([]);
    });

    it("flags zero rejected", () => {
      expect(lint({ rejected: [] })).toEqual([{ field: "rejected", problem: "count" }]);
    });

    it("flags one option and five options", () => {
      const option = (key: string) => ({ key, label: `Option ${key}` });
      expect(lint({ options: [option("main")] })).toEqual([{ field: "options", problem: "count" }]);
      expect(lint({ options: ["main", "b", "c", "d", "e"].map(option) })).toEqual([
        { field: "options", problem: "count" },
      ]);
    });
  });

  describe("recommended and chosen", () => {
    it("flags a recommended key that is not in the options", () => {
      expect(lint({ recommended: "rebase-everything" })).toEqual([
        { field: "recommended", problem: "unknown-option" },
      ]);
    });

    it("flags a chosen key that is not in the options, and accepts one that is", () => {
      expect(lint({ chosen: "nope" })).toEqual([{ field: "chosen", problem: "unknown-option" }]);
      expect(lint({ chosen: "keep" })).toEqual([]);
    });

    it("flags an empty recommended as missing", () => {
      expect(lint({ recommended: "" })).toEqual([{ field: "recommended", problem: "missing" }]);
    });
  });

  describe("missing text", () => {
    it("flags a blank question, option label, reason, rejection, how, cost and evidence label", () => {
      const card = cleanCard();
      expect(
        lint({
          question: "   ",
          options: [{ key: "main", label: "" }, card.options[1]!],
          why: [{ text: "", source: repoSource }, card.why[1]!],
          rejected: [{ option: "keep", text: " " }],
          reverse: { ...card.reverse, how: "", cost: "" },
          evidence: [{ label: "", tone: "info", source: repoSource }],
        }),
      ).toEqual([
        { field: "question", problem: "missing" },
        { field: "options[0].label", problem: "missing" },
        { field: "why[0].text", problem: "missing" },
        { field: "rejected[0].text", problem: "missing" },
        { field: "reverse.how", problem: "missing" },
        { field: "reverse.cost", problem: "missing" },
        { field: "evidence[0].label", problem: "missing" },
      ]);
    });

    it("flags a why whose source has no reference or no label", () => {
      const card = cleanCard();
      expect(
        lint({
          why: [
            { text: "No ref.", source: { kind: "repo", ref: "", label: "Notes" } },
            { text: "No label.", source: { kind: "repo", ref: "docs/a.md", label: "" } },
          ],
          evidence: card.evidence,
        }),
      ).toEqual([
        { field: "why[0].source.ref", problem: "missing" },
        { field: "why[1].source.label", problem: "missing" },
      ]);
    });

    it("accepts a null undo estimate and no comparison", () => {
      expect(
        lint({ reverse: { ...cleanCard().reverse, undoEstimate: null }, comparison: null }),
      ).toEqual([]);
    });
  });

  describe("length and lines", () => {
    const card = cleanCard();
    const cases: ReadonlyArray<
      readonly [string, number, (value: string) => Partial<RaiseCallParameters>]
    > = [
      ["question", 280, (value) => ({ question: value })],
      [
        "options[0].label",
        80,
        (value) => ({ options: [{ key: "main", label: value }, card.options[1]!] }),
      ],
      [
        "why[0].text",
        280,
        (value) => ({ why: [{ text: value, source: repoSource }, card.why[1]!] }),
      ],
      [
        "why[0].source.label",
        80,
        (value) => ({
          why: [{ text: "Fine.", source: { ...repoSource, label: value } }, card.why[1]!],
        }),
      ],
      ["rejected[0].text", 280, (value) => ({ rejected: [{ option: "keep", text: value }] })],
      ["reverse.how", 280, (value) => ({ reverse: { ...card.reverse, how: value } })],
      ["reverse.cost", 120, (value) => ({ reverse: { ...card.reverse, cost: value } })],
      [
        "reverse.undoEstimate",
        40,
        (value) => ({ reverse: { ...card.reverse, undoEstimate: value } }),
      ],
      [
        "evidence[0].label",
        60,
        (value) => ({ evidence: [{ label: value, tone: "info", source: repoSource }] }),
      ],
    ];

    it.each(cases)("accepts %s at %i characters and flags one more", (field, limit, withValue) => {
      expect(lint(withValue(text(limit)))).toEqual([]);
      expect(lint(withValue(text(limit + 1)))).toEqual([{ field, problem: "too-long" }]);
    });

    it("flags text that runs over more than one line", () => {
      expect(lint({ question: "First line.\nSecond line." })).toEqual([
        { field: "question", problem: "too-long" },
      ]);
    });
  });

  it("reports every problem a card has, each once per field", () => {
    expect(
      lint({
        question: `Merge 1235-foobar-woowoo with \`git merge\`? ${text(280)}`,
        recommended: "nope",
        rejected: [],
      }),
    ).toEqual([
      { field: "question", problem: "too-long" },
      { field: "question", problem: "bare-id" },
      { field: "question", problem: "command-for-person" },
      { field: "recommended", problem: "unknown-option" },
      { field: "rejected", problem: "count" },
    ]);
  });
});
