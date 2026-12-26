import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { finishedInQuietHours, quietWindow } from "./quietHours.ts";

const CHICAGO = DateTime.zoneMakeNamedUnsafe("America/Chicago");
const NEVER = Number.POSITIVE_INFINITY;

const hours = (from: string, to: string, enabled = true) => ({
  phoneQuietHoursEnabled: enabled,
  phoneQuietHoursFrom: from,
  phoneQuietHoursTo: to,
});

// Chicago is UTC-5 in summer and UTC-6 in winter. In 2026 its clocks jump from 02:00 to 03:00 at
// 08:00Z on March 8, and fall back from 02:00 to 01:00 at 07:00Z on November 1.
describe("quietWindow", () => {
  it.each([
    [
      "the last moment before the start",
      "22:00",
      "07:00",
      "2026-09-05T02:59:59.999Z",
      false,
      "2026-09-05T03:00:00.000Z",
    ],
    [
      "the start itself",
      "22:00",
      "07:00",
      "2026-09-05T03:00:00.000Z",
      true,
      "2026-09-05T12:00:00.000Z",
    ],
    [
      "after midnight",
      "22:00",
      "07:00",
      "2026-09-05T05:30:00.000Z",
      true,
      "2026-09-05T12:00:00.000Z",
    ],
    [
      "the last moment before the end",
      "22:00",
      "07:00",
      "2026-09-05T11:59:59.999Z",
      true,
      "2026-09-05T12:00:00.000Z",
    ],
    [
      "the end itself",
      "22:00",
      "07:00",
      "2026-09-05T12:00:00.000Z",
      false,
      "2026-09-06T03:00:00.000Z",
    ],
    [
      "before a window inside one day",
      "13:00",
      "14:30",
      "2026-09-05T17:59:00.000Z",
      false,
      "2026-09-05T18:00:00.000Z",
    ],
    [
      "inside a window inside one day",
      "13:00",
      "14:30",
      "2026-09-05T19:29:00.000Z",
      true,
      "2026-09-05T19:30:00.000Z",
    ],
    [
      "after a window inside one day",
      "13:00",
      "14:30",
      "2026-09-05T19:30:00.000Z",
      false,
      "2026-09-06T18:00:00.000Z",
    ],
    [
      "the night the clock jumps ahead",
      "22:00",
      "07:00",
      "2026-03-08T04:00:00.000Z",
      true,
      "2026-03-08T12:00:00.000Z",
    ],
    [
      "before an end time the clock skips",
      "22:00",
      "02:30",
      "2026-03-08T07:59:59.999Z",
      true,
      "2026-03-08T08:00:00.000Z",
    ],
    [
      "the jump over the end time",
      "22:00",
      "02:30",
      "2026-03-08T08:00:00.000Z",
      false,
      "2026-03-09T03:00:00.000Z",
    ],
    [
      "the jump over the start time",
      "02:30",
      "05:00",
      "2026-03-08T08:00:00.000Z",
      true,
      "2026-03-08T10:00:00.000Z",
    ],
    [
      "a window the clock skips whole",
      "02:10",
      "02:40",
      "2026-03-08T08:00:00.000Z",
      false,
      "2026-03-09T07:10:00.000Z",
    ],
    [
      "the night the clock falls back",
      "22:00",
      "07:00",
      "2026-11-01T03:00:00.000Z",
      true,
      "2026-11-01T13:00:00.000Z",
    ],
    [
      "before the first of two end times",
      "22:00",
      "01:30",
      "2026-11-01T06:29:59.999Z",
      true,
      "2026-11-01T06:30:00.000Z",
    ],
    [
      "the hour that repeats after the end",
      "22:00",
      "01:30",
      "2026-11-01T07:15:00.000Z",
      false,
      "2026-11-02T04:00:00.000Z",
    ],
  ])("at %s", (_when, from, to, now, quiet, changesAt) => {
    assert.deepStrictEqual(quietWindow(hours(from, to), Date.parse(now), CHICAGO), {
      quiet,
      changesAtMs: Date.parse(changesAt),
    });
  });

  it.each([
    ["the start and end are equal", hours("22:00", "22:00")],
    ["quiet hours are off", hours("22:00", "07:00", false)],
  ])("is never quiet when %s", (_why, settings) => {
    assert.deepStrictEqual(quietWindow(settings, Date.parse("2026-09-05T03:00:00.000Z"), CHICAGO), {
      quiet: false,
      changesAtMs: NEVER,
    });
  });
});

describe("finishedInQuietHours", () => {
  it.each([
    ["more than 5 seconds before the start", "2026-09-05T02:59:54.999Z", true, false],
    ["5 seconds before the start", "2026-09-05T02:59:55.000Z", true, true],
    ["in the night", "2026-09-05T04:00:00.000Z", true, true],
    ["just before the end", "2026-09-05T11:59:59.999Z", true, true],
    ["at the end", "2026-09-05T12:00:00.000Z", true, false],
    ["in the night with quiet hours off", "2026-09-05T04:00:00.000Z", false, false],
  ])("for a run that ends %s", (_when, completedAt, enabled, expected) => {
    assert.strictEqual(
      finishedInQuietHours(hours("22:00", "07:00", enabled), Date.parse(completedAt), CHICAGO),
      expected,
    );
  });
});
