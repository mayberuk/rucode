import { describe, expect, it } from "vite-plus/test";

import { allSteps, plainWorkName, workPlace } from "./chiefPanel.logic";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

describe("workPlace", () => {
  it.each([
    { health: "ok" as const, stage: null, hours: 2, place: "moving" },
    { health: "stale" as const, stage: null, hours: 0.5, place: "moving" },
    { health: "stale" as const, stage: null, hours: 2, place: "still" },
    { health: "ok" as const, stage: "blocked" as const, hours: 0, place: "still" },
    { health: "ok" as const, stage: null, hours: 8 * 24, place: null },
  ])("lists $health work heard $hours hours ago as $place", ({ health, stage, hours, place }) => {
    expect(workPlace({ health, stage, heardAt: ago(hours) }, NOW)).toBe(place);
  });
});

describe("plainWorkName", () => {
  it.each([
    ["Backend driver: export totals", "Export totals"],
    ["Coordinator: review page (part 2)", "Review page"],
    ["search filters: plan", "Search filters"],
  ])("reads %s as %s", (title, name) => {
    expect(plainWorkName(title)).toBe(name);
  });
});

describe("allSteps", () => {
  const how = "Open the board. Then press Send.";

  it("offers the whole report only when an older one says more than its first sentence", () => {
    expect(allSteps({ how })).toBe(how);
    expect(allSteps({ how: "Open the board." })).toBeNull();
    expect(allSteps({ how, firstStep: "Open the board" })).toBeNull();
  });
});
