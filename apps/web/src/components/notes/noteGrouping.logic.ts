import { isAgentNote, noteTab, type NoteTab } from "@t3tools/shared/noteList";
import type { NoteRow } from "@t3tools/contracts/note";
import { toNoteDay } from "./noteTicket.logic";

export function noteDayKey(createdAt: string, timeZone?: string): string {
  if (timeZone === undefined) return toNoteDay(new Date(createdAt));
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(Date.parse(createdAt)).padStart(10, "0");
}

export const NOTE_LISTS = ["yours", "agents", "someday", "closed"] as const;
export type NoteListName = (typeof NOTE_LISTS)[number];

export function noteListName(row: NoteRow): NoteListName {
  const tab = noteTab(row);
  return tab === "open" ? (isAgentNote(row) ? "agents" : "yours") : tab;
}

export function noteDate(row: NoteRow) {
  return row.status === "closed" ? (row.closedAt ?? row.created) : row.created;
}

export function noteRecency(at: string, now: Date, firstDay: string) {
  const hours = Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / 3_600_000));
  return hours < 24 ? "hours" : noteDayKey(at) >= firstDay ? "weekday" : "date";
}

export function firstRecentNoteDay(now: Date) {
  const date = new Date(now);
  date.setDate(date.getDate() - 6);
  return noteDayKey(date.toISOString());
}

export function noteDateWithYear(at: Date, now: Date) {
  const cutoff = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate());
  return at < cutoff;
}

export function bulkNoteTab(rows: ReadonlyArray<NoteRow>): NoteTab | null {
  const tabs = new Set(rows.map(noteTab));
  return tabs.size <= 1 ? (tabs.values().next().value ?? "open") : null;
}
