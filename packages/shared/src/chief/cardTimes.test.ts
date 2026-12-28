// oxlint-disable effecttsgo/global-date -- Fixed instants cover calendar boundaries without reading the clock.
import { expect, it } from "vite-plus/test";

import { laterChoices, movedDeadline } from "@t3tools/shared/chief/cardTimes";

const timeZone = "America/New_York";

it("includes 6 PM at exactly 5 PM local and advances the local calendar into tomorrow", () => {
  expect(laterChoices(new Date("2026-12-31T22:00:00.000Z"), timeZone)).toEqual([
    { id: "hour", at: "2026-12-31T23:00:00.000Z" },
    { id: "evening", at: "2026-12-31T23:00:00.000Z" },
    { id: "tomorrow", at: "2027-01-01T13:00:00.000Z" },
  ]);
});

it("uses the supplied time zone for the later choices", () => {
  expect(laterChoices(new Date("2027-01-01T22:30:00.000Z"), "America/Chicago")).toEqual([
    { id: "hour", at: "2027-01-01T23:30:00.000Z" },
    { id: "evening", at: "2027-01-02T00:00:00.000Z" },
    { id: "tomorrow", at: "2027-01-02T14:00:00.000Z" },
  ]);
});

it("omits this evening just after 5 PM local", () => {
  expect(laterChoices(new Date("2027-01-01T22:00:00.001Z"), timeZone)).toEqual([
    { id: "hour", at: "2027-01-01T23:00:00.001Z" },
    { id: "tomorrow", at: "2027-01-02T13:00:00.000Z" },
  ]);
});

it("uses the local date when an hour from now crosses midnight", () => {
  expect(laterChoices(new Date("2027-01-01T04:30:00.000Z"), timeZone)).toEqual([
    { id: "hour", at: "2027-01-01T05:30:00.000Z" },
    { id: "tomorrow", at: "2027-01-01T13:00:00.000Z" },
  ]);
});

it("keeps tomorrow at 8 AM local when the clock moves forward overnight", () => {
  expect(laterChoices(new Date("2026-03-07T21:30:00.000Z"), timeZone)).toEqual([
    { id: "hour", at: "2026-03-07T22:30:00.000Z" },
    { id: "evening", at: "2026-03-07T23:00:00.000Z" },
    { id: "tomorrow", at: "2026-03-08T12:00:00.000Z" },
  ]);
});

it("gives one elapsed hour even when the clock jumps during that hour", () => {
  expect(laterChoices(new Date("2026-03-08T06:30:00.000Z"), timeZone)).toEqual([
    { id: "hour", at: "2026-03-08T07:30:00.000Z" },
    { id: "evening", at: "2026-03-08T22:00:00.000Z" },
    { id: "tomorrow", at: "2026-03-09T12:00:00.000Z" },
  ]);
});

it("keeps a later deadline verbatim even when its offset changes the order of the strings", () => {
  const deadline = "2026-03-08T21:00:00-04:00";
  const until = "2026-03-09T00:30:00Z";
  expect(movedDeadline({ deadline, until, timeZone })).toBe(deadline);
});

it.each([
  {
    case: "before the return",
    deadline: "2026-03-08T00:15:00-05:00",
    until: "2026-03-08T05:30:00Z",
    timeZone,
    expected: "2026-03-09T03:00:00.000Z",
  },
  {
    case: "at the return",
    deadline: "2026-03-08T20:30:00-04:00",
    until: "2026-03-09T00:30:00Z",
    timeZone,
    expected: "2026-03-09T03:00:00.000Z",
  },
  {
    case: "a local day before the return",
    deadline: "2026-03-08T00:15:00-06:00",
    until: "2026-03-10T03:30:00Z",
    timeZone: "America/Chicago",
    expected: "2026-03-10T04:00:00.000Z",
  },
])("moves a deadline $case to 11 PM on the local return day", ({ case: _, expected, ...input }) => {
  expect(movedDeadline(input)).toBe(expected);
});
