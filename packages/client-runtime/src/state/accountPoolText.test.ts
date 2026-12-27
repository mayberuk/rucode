import { describe, expect, it } from "@effect/vitest";
import type { AccountPoolSnapshot } from "@t3tools/contracts";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";

import type { AccountPoolMachine } from "./accountPools.ts";
import { accountLimitText, poolMachineText } from "./accountPoolText.ts";

const at = DateTime.makeUnsafe("2026-12-27T07:39:00Z");
const time = () => "7:39 AM";

describe("accountLimitText", () => {
  it.each([
    ["session", 0, "reached", at, "5-hour limit reached, back 7:39 AM"],
    ["weekly", 0, "reached", at, "Weekly limit reached, back 7:39 AM"],
    ["monthly", 0, "reached", null, "Monthly limit reached"],
    [null, 0, "reached", at, "Limit reached, back 7:39 AM"],
    ["weekly", 28, "kept", at, "The pool keeps the last 28% of the week, back 7:39 AM"],
    ["session", 4.6, "kept", null, "The pool keeps the last 5% of the 5 hours"],
    ["session", 33.2, "open", null, "5 hours: 33% left"],
    ["weekly", 77, "open", null, "Week: 77% left"],
  ] as const)("%s at %s, %s", (kind, leftPercent, state, backAt, text) => {
    expect(
      accountLimitText({ limit: { kind, leftPercent, state, resetsAt: at }, backAt }, time),
    ).toBe(text);
  });

  it("says when there is no reading", () => {
    expect(accountLimitText({ limit: null, backAt: null }, time)).toBe("No reading yet");
  });
});

describe("poolMachineText", () => {
  const inState = (state: AccountPoolSnapshot["state"]) =>
    ({ state, book: emptyPoolBook(), conversion: null }) as AccountPoolSnapshot;
  it.each<[AccountPoolMachine["snapshot"], string | null]>([
    ["offline", "Offline"],
    ["loading", "Loading…"],
    ["failed", "Could not load"],
    ["olderVersion", "Needs an update"],
    ["incompatible", "Needs an update"],
    [inState("converting"), "Moving into pools…"],
    [inState("undone"), "Not in pools"],
    [inState("notConverted"), "Not in pools"],
    [inState("ready"), null],
    [inState("readOnly"), null],
  ])("%o", (snapshot, text) => {
    expect(poolMachineText({ snapshot })).toBe(text);
  });
});
