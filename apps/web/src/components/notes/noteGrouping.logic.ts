export function noteDayKey(createdAt: string, timeZone?: string): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(Date.parse(createdAt)).padStart(10, "0");
}
