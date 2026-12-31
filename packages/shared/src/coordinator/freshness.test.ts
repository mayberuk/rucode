// oxlint-disable effecttsgo/global-date -- Tests build the Date values the pure rules take as their clock.
import type { Fact, SourceHealth } from "@t3tools/contracts/coordinator";
import { describe, expect, it } from "vite-plus/test";

import { readFact } from "./freshness.ts";

const observedAt = "2026-12-13T10:00:00.000Z";
const at = (secondsAfterObserved: number) =>
  new Date(Date.parse(observedAt) + secondsAfterObserved * 1000);

const fact = (overrides: Partial<Fact<string>> = {}): Fact<string> => ({
  value: "building",
  source: "dispatch-feed",
  observedAt,
  budgetSeconds: 180,
  ...overrides,
});

const health = (overrides: Partial<SourceHealth> = {}): SourceHealth => ({
  source: "dispatch-feed",
  state: "live",
  lastHeardAt: observedAt,
  budgetSeconds: 60,
  ...overrides,
});

describe("readFact", () => {
  it("returns the value and its observed time while inside the budget", () => {
    expect(readFact(fact(), [health()], at(59))).toEqual({
      kind: "known",
      value: "building",
      observedAt,
    });
  });

  it("is still known when now equals observedAt plus the budget", () => {
    expect(readFact(fact(), [], at(180))).toEqual({ kind: "known", value: "building", observedAt });
  });

  it("is unknown since observedAt one second past the budget, and never carries the value", () => {
    const reading = readFact(fact(), [], at(181));
    expect(reading).toEqual({ kind: "unknown", since: observedAt });
    expect(reading).not.toHaveProperty("value");
  });

  it("never expires a fact whose budget is null while its source is live", () => {
    const yearLater = new Date(Date.parse(observedAt) + 365 * 86_400_000);
    expect(
      readFact(
        fact({ budgetSeconds: null, source: "rucode-events" }),
        [health({ source: "rucode-events", lastHeardAt: yearLater.toISOString() })],
        yearLater,
      ),
    ).toEqual({ kind: "known", value: "building", observedAt });
  });

  it("is unknown since observedAt when the value is null, even when fresh", () => {
    expect(readFact(fact({ value: null }), [health()], at(1))).toEqual({
      kind: "unknown",
      since: observedAt,
    });
  });

  it.each(["silent", "failed"] as const)(
    "is unknown since the fact's observedAt when its source is %s",
    (state) => {
      expect(readFact(fact(), [health({ state })], at(1))).toEqual({
        kind: "unknown",
        since: observedAt,
      });
    },
  );

  it("is unknown when a live source was last heard past its own budget, known at the budget", () => {
    const stale = health({ lastHeardAt: observedAt, budgetSeconds: 60 });
    const sourceAtBudget = new Date(Date.parse(observedAt) + 60_000);
    const freshFact = fact({ budgetSeconds: null });
    expect(readFact(freshFact, [stale], sourceAtBudget).kind).toBe("known");
    expect(readFact(freshFact, [stale], new Date(sourceAtBudget.getTime() + 1000))).toEqual({
      kind: "unknown",
      since: observedAt,
    });
  });

  it("is unknown when a source never reported", () => {
    expect(readFact(fact(), [health({ lastHeardAt: null })], at(1))).toEqual({
      kind: "unknown",
      since: observedAt,
    });
  });

  it("judges a fact only by the health of its own source", () => {
    expect(
      readFact(fact(), [health({ source: "rucode-events", state: "failed" }), health()], at(1))
        .kind,
    ).toBe("known");
  });

  it("puts no constraint on a fact whose source has no health entry", () => {
    expect(readFact(fact({ source: "person" }), [health()], at(1)).kind).toBe("known");
  });

  it("is unknown when observedAt is not a time", () => {
    expect(readFact(fact({ observedAt: "garbage" }), [], at(1))).toEqual({
      kind: "unknown",
      since: "garbage",
    });
  });
});
