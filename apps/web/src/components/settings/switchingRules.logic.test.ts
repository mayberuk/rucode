import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  editRules,
  idleRuleLabel,
  parseRuleValue,
  resendRules,
  resetRules,
  ruleRangeError,
  shownRuleValue,
  unconfirmedRules,
} from "./switchingRules.logic";

const defaults = DEFAULT_ACCOUNT_SWITCHING_SETTINGS;

describe("parseRuleValue", () => {
  it.each([
    ["moveAtFiveHourLeftPercent", 0, 0],
    ["moveAtFiveHourLeftPercent", 50, 50],
    ["moveAtFiveHourLeftPercent", 51, null],
    ["moveAtFiveHourLeftPercent", -1, null],
    ["moveAtFiveHourLeftPercent", 4.5, null],
    ["moveAtFiveHourLeftPercent", null, null],
    ["moveAtWeeklyLeftPercent", 0, 0],
    ["moveAtWeeklyLeftPercent", 50, 50],
    ["moveAtWeeklyLeftPercent", 51, null],
    ["moveAtWeeklyLeftPercent", -1, null],
    ["moveWhenIdleLeftPercent", 0, 0],
    ["moveWhenIdleLeftPercent", 50, 50],
    ["moveWhenIdleLeftPercent", 51, null],
    ["moveWhenIdleLeftPercent", -1, null],
    ["waitIfResetWithinMinutes", 0, 0],
    ["waitIfResetWithinMinutes", -1, null],
    ["waitIfResetWithinMinutes", 120, 120],
    ["waitIfResetWithinMinutes", 121, null],
    ["extraRoomPercent", 0, 0],
    ["extraRoomPercent", -1, null],
    ["extraRoomPercent", 100, 100],
    ["extraRoomPercent", 101, null],
    // The compaction size is typed in thousands of tokens.
    ["compactOverTokens", 50, 50_000],
    ["compactOverTokens", 1000, 1_000_000],
    ["compactOverTokens", 49, null],
    ["compactOverTokens", 1001, null],
  ] as const)("%s typed as %s stores %s", (field, typed, stored) => {
    expect(parseRuleValue(field, typed)).toBe(stored);
  });

  it("names the range in the units typed", () => {
    expect(ruleRangeError("moveAtFiveHourLeftPercent")).toBe("Enter a whole number from 0 to 50");
    expect(ruleRangeError("compactOverTokens")).toBe("Enter a number from 50 to 1000");
    expect(shownRuleValue("compactOverTokens", 200_000)).toBe(200);
  });
});

describe("saving rules", () => {
  it("sends the whole struct with earlier unconfirmed edits", () => {
    expect(editRules(defaults, { automatic: false }, { extraRoomPercent: 20 })).toEqual({
      send: { ...defaults, automatic: false, extraRoomPercent: 20 },
      pending: { automatic: false, extraRoomPercent: 20 },
    });
  });

  it("sends nothing when the value is unchanged", () => {
    expect(editRules(defaults, {}, { extraRoomPercent: 15 })).toEqual({ send: null, pending: {} });
  });

  it("drops an edit once the server reports it", () => {
    expect(
      unconfirmedRules(
        { ...defaults, automatic: false },
        { automatic: false, extraRoomPercent: 9 },
      ),
    ).toEqual({ extraRoomPercent: 9 });
  });

  it("sends a refused edit again over the rules as they are now", () => {
    const stored = { ...defaults, extraRoomPercent: 40 };
    expect(resendRules(stored, { automatic: false }, { moveAtFiveHourLeftPercent: 8 })).toEqual({
      send: { ...stored, automatic: false, moveAtFiveHourLeftPercent: 8 },
      pending: { automatic: false, moveAtFiveHourLeftPercent: 8 },
    });
    expect(resendRules(stored, {}, { extraRoomPercent: 40 }).send).toEqual(stored);
  });

  it("resets by sending every default, even when this machine already has them", () => {
    expect(resetRules(defaults)).toEqual({ send: defaults, pending: {} });
    expect(resetRules({ ...defaults, automatic: false })).toEqual({
      send: defaults,
      pending: { automatic: true },
    });
  });
});

describe("resetting a document with every rule changed", () => {
  const changed = {
    automatic: false,
    moveAtFiveHourLeftPercent: 7,
    moveAtWeeklyLeftPercent: 4,
    moveWhenIdleLeftPercent: 12,
    idleAfterMinutes: 90,
    waitIfResetWithinMinutes: 30,
    extraRoomPercent: 25,
    compactOverTokens: 350_000,
  };

  it("sends the full default document, idle time included", () => {
    expect(resetRules(changed).send).toEqual(defaults);
  });

  it("waits for the server to report each rule that differed", () => {
    expect(resetRules(changed).pending).toEqual({
      automatic: true,
      moveAtFiveHourLeftPercent: 5,
      moveAtWeeklyLeftPercent: 2,
      moveWhenIdleLeftPercent: 10,
      idleAfterMinutes: 60,
      waitIfResetWithinMinutes: 15,
      extraRoomPercent: 15,
      compactOverTokens: 200_000,
    });
  });
});

describe("rule labels", () => {
  it.each([
    [60, "Idle over 1 h"],
    [120, "Idle over 2 h"],
    [90, "Idle over 90 min"],
  ])("labels an idle time of %i minutes", (minutes, label) => {
    expect(idleRuleLabel(minutes)).toBe(label);
  });
});
