import { describe, expect, it } from "vite-plus/test";

import { driverName } from "./driverName.ts";

describe("driverName", () => {
  it.each([
    ["Driver: Fix idle builds", "Fix idle builds"],
    ["RC-271: Fix idle builds", "Fix idle builds"],
    ["Round 4 — Fix idle builds", "Fix idle builds"],
    ["[Sparrow]: Round #4. Fix idle builds", "Fix idle builds"],
    ["(Working) Driver: Fix idle builds (Wave 2) · 2026-12-27", "Fix idle builds"],
    [
      "Repair the Android accessibility scanner before launch",
      "Repair the Android accessibility scanner…",
    ],
    [
      "Repair all Android accessibility scanner defects",
      "Repair all Android accessibility scanner…",
    ],
    [
      "Driver: ReconcileVeryLongIdentifierWithNoWordBreaksAtAll",
      "ReconcileVeryLongIdentifierWithNoWordBre…",
    ],
    ["Round 2", "Round 2"],
    ["Fix idle builds", "Fix idle builds"],
  ])("shortens %s to %s", (title, expected) => {
    expect(driverName({ title })).toBe(expected);
  });

  it("keeps the person's label verbatim", () => {
    const label = "Round 3 — What I want to call my long running driver";
    expect(driverName({ title: "Driver: Fix idle builds", label })).toBe(label);
  });
});
