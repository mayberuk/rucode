import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Note } from "@t3tools/contracts/note";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

export type NoteButton = "start" | "close" | "openThread" | "stop" | "openBuilt" | "reopen";

/** An agent may name a commit instead, which has no page to open. */
const hasPage = (url: string) => /^https?:\/\//i.test(url) || parseThreadLinkHref(url) !== null;

export function noteButtons(
  note: Pick<Note, "status" | "filling" | "built" | "brokeAgain"> & Partial<Pick<Note, "picked">>,
): ReadonlyArray<NoteButton> {
  if (note.status === "picked-up") {
    // A hand-edited file can be in progress with no thread to open.
    const first = note.picked === null ? "close" : "openThread";
    return note.brokeAgain === null ? [first] : [first, "stop"];
  }
  if (note.status === "closed") {
    return note.built !== null && hasPage(note.built.url) ? ["openBuilt", "reopen"] : ["reopen"];
  }
  return note.filling ? [] : ["start", "close"];
}

const pad = (value: number) => String(value).padStart(2, "0");

export const toNoteDay = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

export function parseNoteDay(day: string): Date {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return new Date(year, month - 1, date);
}

export function daysAfter(from: Date, days: number): Date {
  return new Date(from.getFullYear(), from.getMonth(), from.getDate() + days);
}

export const nextMonday = (today: Date): string =>
  toNoteDay(daysAfter(today, (8 - today.getDay()) % 7 || 7));

/** Notes are not tied to a project, but an attachment is requested through one of its machine. */
export const noteProjectId = (
  projects: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
  environmentId: EnvironmentId,
): ProjectId | undefined => projects.find((project) => project.environmentId === environmentId)?.id;
