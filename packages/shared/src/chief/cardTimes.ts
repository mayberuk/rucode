import * as DateTime from "effect/DateTime";

type LaterChoice = { id: "hour" | "evening" | "tomorrow"; at: string };

function localHour(date: DateTime.Zoned, hour: number, days = 0): DateTime.Zoned {
  const { year, month, day } = DateTime.toParts(date);
  return DateTime.makeZonedUnsafe(
    { year, month, day: day + days, hour },
    { timeZone: date.zone, adjustForTimeZone: true },
  );
}

export function laterChoices(now: Date, timeZone: string): ReadonlyArray<LaterChoice> {
  const localNow = DateTime.makeZonedUnsafe(now, { timeZone });
  const choices: LaterChoice[] = [
    { id: "hour", at: DateTime.formatIso(DateTime.addDuration(localNow, "1 hour")) },
  ];
  if (DateTime.isLessThanOrEqualTo(localNow, localHour(localNow, 17))) {
    choices.push({ id: "evening", at: DateTime.formatIso(localHour(localNow, 18)) });
  }
  choices.push({ id: "tomorrow", at: DateTime.formatIso(localHour(localNow, 8, 1)) });
  return choices;
}

export function movedDeadline(input: {
  deadline: string;
  until: string;
  timeZone: string;
}): string {
  const until = DateTime.makeUnsafe(input.until);
  if (DateTime.isGreaterThan(DateTime.makeUnsafe(input.deadline), until)) return input.deadline;

  const localUntil = DateTime.makeZonedUnsafe(until, { timeZone: input.timeZone });
  const sameDayDeadline = localHour(localUntil, 23);
  return DateTime.formatIso(
    DateTime.isGreaterThan(sameDayDeadline, until) ? sameDayDeadline : localHour(localUntil, 23, 1),
  );
}
