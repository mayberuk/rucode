import { expect, it } from "vite-plus/test";

import { budgetState } from "@t3tools/shared/chief/budget";

it.each([
  {
    case: "below half spent despite a 29-point lead",
    spentUsd: 49,
    finishedShare: 0.2,
    faster: false,
  },
  { case: "half spent with a 24-point lead", spentUsd: 50, finishedShare: 0.26, faster: false },
  {
    case: "half spent with exactly a 25-point lead",
    spentUsd: 50,
    finishedShare: 0.25,
    faster: true,
  },
  {
    case: "above half spent with a 26-point lead",
    spentUsd: 51,
    finishedShare: 0.25,
    faster: true,
  },
  {
    case: "exactly 25 points between 58% and 33%",
    spentUsd: 58,
    finishedShare: 0.33,
    faster: true,
  },
])("checks the spending thresholds when $case", ({ spentUsd, finishedShare, faster }) => {
  expect(
    budgetState({ usedMinutes: 10, highMinutes: 40, spentUsd, highUsd: 100, finishedShare })
      .spendingFaster,
  ).toBe(faster);
});

it("returns the shares left in both bars and the work mark", () => {
  expect(
    budgetState({
      usedMinutes: 10,
      highMinutes: 40,
      spentUsd: 30,
      highUsd: 40,
      finishedShare: 0.5,
    }),
  ).toEqual({
    timeLeft: 0.75,
    moneyLeft: 0.25,
    workLeft: 0.5,
    overMinutes: 0,
    overUsd: 0,
    pastPlan: false,
    spendingFaster: true,
  });
});

it("does not mark a plan past its limits when usage reaches them exactly", () => {
  expect(
    budgetState({ usedMinutes: 40, highMinutes: 40, spentUsd: 80, highUsd: 80, finishedShare: 1 }),
  ).toEqual({
    timeLeft: 0,
    moneyLeft: 0,
    workLeft: 0,
    overMinutes: 0,
    overUsd: 0,
    pastPlan: false,
    spendingFaster: false,
  });
});

it.each([
  {
    case: "past the time limit with no dollar estimate",
    highMinutes: 40,
    highUsd: null,
    timeLeft: 0,
    moneyLeft: null,
    overMinutes: 1,
    overUsd: 0,
    pastPlan: true,
  },
  {
    case: "past the dollar limit with no time estimate",
    highMinutes: null,
    highUsd: 80,
    timeLeft: null,
    moneyLeft: 0,
    overMinutes: 0,
    overUsd: 1,
    pastPlan: true,
  },
  {
    case: "within the time limit with no dollar estimate",
    highMinutes: 82,
    highUsd: null,
    timeLeft: 0.5,
    moneyLeft: null,
    overMinutes: 0,
    overUsd: 0,
    pastPlan: false,
  },
  {
    case: "within the dollar limit with no time estimate",
    highMinutes: null,
    highUsd: 162,
    timeLeft: null,
    moneyLeft: 0.5,
    overMinutes: 0,
    overUsd: 0,
    pastPlan: false,
  },
  {
    case: "missing both estimates",
    highMinutes: null,
    highUsd: null,
    timeLeft: null,
    moneyLeft: null,
    overMinutes: 0,
    overUsd: 0,
    pastPlan: false,
  },
  {
    case: "missing both estimates before work starts",
    highMinutes: null,
    highUsd: null,
    usedMinutes: 0,
    spentUsd: 0,
    finishedShare: 0,
    workLeft: 1,
    timeLeft: null,
    moneyLeft: null,
    overMinutes: 0,
    overUsd: 0,
    pastPlan: false,
  },
])(
  "keeps missing bars and overruns independent when $case",
  ({
    case: _,
    highMinutes,
    highUsd,
    usedMinutes = 41,
    spentUsd = 81,
    finishedShare = 1,
    workLeft = 0,
    ...expected
  }) => {
    expect(budgetState({ usedMinutes, highMinutes, spentUsd, highUsd, finishedShare })).toEqual({
      ...expected,
      workLeft,
      spendingFaster: false,
    });
  },
);
