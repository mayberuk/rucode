import { describe, expect, it } from "@effect/vitest";
import type { DispatchFixFaultKind } from "@t3tools/contracts/pluginCards";

import { fixFaultKind, type TaskReviews } from "./fixFault.ts";

/** Every way dispatch says a child ended: `Disposition…` in dp/internal/wave. */
const ENDS = [
  "settled",
  "exited-nonzero",
  "deadline",
  "stalled",
  "cancelled",
  "unpackageable",
  "spawn-failed",
  "empty-change-set",
  "change-set-unreadable",
  "adopted",
  "reaped",
  "incomplete",
  "max-turns",
  "dependency-failed",
  "aborted",
  "spend-capped",
] as const;
type End = (typeof ENDS)[number];

const WORK: Record<End, DispatchFixFaultKind> = {
  deadline: "work-timed-out",
  stalled: "work-cut-off",
  "exited-nonzero": "work-cut-off",
  cancelled: "work-cut-off",
  reaped: "work-cut-off",
  aborted: "work-cut-off",
  incomplete: "work-cut-off",
  "max-turns": "work-cut-off",
  "spawn-failed": "work-not-started",
  unpackageable: "work-not-started",
  "dependency-failed": "work-not-started",
  "spend-capped": "work-spend-limit",
  "empty-change-set": "work-no-changes",
  "change-set-unreadable": "unknown",
  settled: "unknown",
  adopted: "unknown",
};
const REVIEW: Record<End, "timed-out" | "cut-off" | "no-answer"> = {
  deadline: "timed-out",
  stalled: "cut-off",
  "exited-nonzero": "cut-off",
  cancelled: "cut-off",
  reaped: "cut-off",
  aborted: "cut-off",
  incomplete: "cut-off",
  "max-turns": "cut-off",
  "spawn-failed": "no-answer",
  unpackageable: "no-answer",
  "dependency-failed": "no-answer",
  // dispatch words this end differently, as the table of reasons below has it.
  "spend-capped": "no-answer",
  "empty-change-set": "no-answer",
  "change-set-unreadable": "no-answer",
  settled: "no-answer",
  adopted: "no-answer",
};
const JUDGES = [
  ["review", "review", "reviewer"],
  ["test-adversary", "test-review", "test adversary"],
] as const;

describe("a task that dispatch had nothing to fix in", () => {
  it.each(ENDS)("names how its agent ended: %s", (end) => {
    for (const state of ["FAIL", "BLOCKED", "NOT_RUN"])
      expect(
        fixFaultKind(`its executor ended ${state}: no result within 30m0s`, undefined, end),
      ).toBe(WORK[end]);
  });

  it("does not guess at an agent without a recorded end", () => {
    expect(fixFaultKind("its executor has no result", undefined, undefined)).toBe("unknown");
  });

  describe.each(JUDGES)("without an answer from the %s", (check, kind, who) => {
    it.each(ENDS)("names how it ended: %s", (end) => {
      const fault = `its ${check} has no answer: the ${who} settled as ${end}: no result within 30m0s`;
      expect(fixFaultKind(fault, undefined, "settled")).toBe(`${kind}-${REVIEW[end]}`);
    });

    it.each([
      [`the ${who} stopped at its spend cap: spent $2.00 of $2.00; not re-run`, "spend-limit"],
      ["it did not run", "no-answer"],
      [`the ${who} could not get a slot: busy`, "no-answer"],
      [`the ${who} could not start: no such file`, "no-answer"],
      [`the ${who} could not be recorded: disk full`, "no-answer"],
      [`the ${who}'s output could not be read as one answer: two results`, "no-answer"],
      [`the ${who}'s definition could not be read: no such file`, "no-answer"],
      ["the phase's diff could not be read: exit 128", "no-answer"],
      ["the phase settled as deadline, so there was no work to review", "no-answer"],
      ["the review carried no findings array, and an absent one is not an empty one", "no-answer"],
      ["words of a later dispatch", "no-answer"],
    ])("reads %s", (reason, end) => {
      expect(fixFaultKind(`its ${check} has no answer: ${reason}`, undefined, "settled")).toBe(
        `${kind}-${end}`,
      );
    });

    it("says it may not run again", () => {
      const fault = `its ${check} may not be asked again: capped: 3 of 3 reviews (review.maxReviewRounds); Total missing`;
      expect(fixFaultKind(fault, undefined, "settled")).toBe(`${kind}-round-limit`);
    });
  });
});

describe("a task with something to fix", () => {
  const reviews = (overrides: Partial<TaskReviews>): TaskReviews => ({
    findings: [],
    failures: [],
    ...overrides,
  });

  it.each([
    ["Total missing", "Total missing"],
    ["Total missing", "Total missing: The receipt has no total."],
    ["Total\nmissing", "Total missing: The receipt has no total."],
    ["é".repeat(120), "é".repeat(100)],
    ["x".repeat(190), `${"x".repeat(190)}: when it`],
  ])("knows a finding by its recorded title %#", (title, fault) => {
    expect(fixFaultKind(fault, reviews({ findings: ["Other", title] }), "settled")).toBe("finding");
  });

  it.each([
    ["no record", undefined],
    ["a record without findings", reviews({})],
    ["another finding", reviews({ findings: ["Total", "Total missing on page two", ""] })],
  ])("does not take the feed's word for it with %s", (_label, recorded) => {
    expect(fixFaultKind("Total missing: always", recorded, "settled")).toBe("unknown");
  });

  it.each([
    ["review", "review-failed"],
    ["test-adversary", "test-review-failed"],
    ["contract", "contract-failed"],
    ["ownership", "unknown"],
  ])("does not take a failed %s's own reason for a finding", (check, kind) => {
    const reason = "verdict FAIL, criteria C1 has no covering evidence";
    const recorded = reviews({ findings: ["Other"], failures: [{ check, reason }] });
    expect(fixFaultKind(reason, recorded, "settled")).toBe(kind);
  });

  it("does not take a gap that dispatch wrote itself for a finding", () => {
    const gap =
      "C1: credited unit for the total has no executed pass in a complete case-level report on a tree containing the phase's change";
    expect(fixFaultKind(gap, reviews({ findings: [gap] }), "settled")).toBe("test-review-failed");
  });

  it("gives dispatch's stand-in for a missing fault the general sentence", () => {
    expect(fixFaultKind("the review left an open finding", reviews({}), "settled")).toBe("unknown");
    expect(fixFaultKind("", reviews({ findings: [""] }), "settled")).toBe("unknown");
  });
});
