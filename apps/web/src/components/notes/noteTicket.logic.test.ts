import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NoteStatus } from "@t3tools/contracts/note";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { describe, expect, it } from "vite-plus/test";

import {
  nextMonday,
  noteButtons,
  noteProjectId,
  parseNoteDay,
  toNoteDay,
} from "./noteTicket.logic";

describe("nextMonday", () => {
  it.each([
    ["a Friday", new Date(2026, 11, 25), "2026-12-28"],
    ["a Sunday", new Date(2026, 11, 27), "2026-12-28"],
    ["a Monday, which waits a week", new Date(2026, 11, 28), "2027-01-04"],
    ["a Tuesday late in the evening", new Date(2026, 11, 29, 23, 59), "2027-01-04"],
  ])("is the next Monday after %s", (_name, today, monday) => {
    expect(nextMonday(today)).toBe(monday);
  });
});

describe("note days", () => {
  it("round trips a day in the local time zone", () => {
    expect(toNoteDay(new Date(2027, 0, 4, 23, 30))).toBe("2027-01-04");
    expect(parseNoteDay("2027-01-04")).toEqual(new Date(2027, 0, 4));
  });
});

const built = { url: "https://example.test/97", label: "#97" };
const brokeAgain = { key: "repeat", at: "2026-12-24T10:00:00.000Z" };

describe("noteButtons", () => {
  it.each<{
    name: string;
    status: NoteStatus;
    filling?: boolean;
    built?: typeof built;
    brokeAgain?: typeof brokeAgain;
    buttons: ReadonlyArray<string>;
  }>([
    { name: "Open", status: "open", buttons: ["start", "close"] },
    { name: "Open and still filling", status: "open", filling: true, buttons: [] },
    { name: "Picked up", status: "picked-up", buttons: ["openThread"] },
    {
      name: "Picked up because it broke again",
      status: "picked-up",
      brokeAgain,
      buttons: ["openThread", "stop"],
    },
    { name: "Closed with nothing built", status: "closed", buttons: ["reopen"] },
    {
      name: "Closed with something built",
      status: "closed",
      built,
      buttons: ["openBuilt", "reopen"],
    },
    {
      name: "Closed by settling its thread",
      status: "closed",
      built: {
        url: formatThreadLink({
          environmentId: EnvironmentId.make("env"),
          threadId: ThreadId.make("thread-1"),
        }).slice(1, -1),
        label: "Widget work",
      },
      buttons: ["openBuilt", "reopen"],
    },
    {
      name: "Closed by a commit",
      status: "closed",
      built: { url: "4f2a9c1", label: "4f2a9c1" },
      buttons: ["reopen"],
    },
  ])("offers the buttons of a note that is $name", (row) => {
    expect(
      noteButtons({
        status: row.status,
        filling: row.filling ?? false,
        built: row.built ?? null,
        brokeAgain: row.brokeAgain ?? null,
      }),
    ).toEqual(row.buttons);
  });
});

describe("noteProjectId", () => {
  const projects = [
    { environmentId: EnvironmentId.make("other"), id: ProjectId.make("elsewhere") },
    { environmentId: EnvironmentId.make("env"), id: ProjectId.make("first") },
    { environmentId: EnvironmentId.make("env"), id: ProjectId.make("second") },
  ];

  it("is a project of the note's own machine, or none", () => {
    expect(noteProjectId(projects, EnvironmentId.make("env"))).toBe("first");
    expect(noteProjectId(projects, EnvironmentId.make("offline"))).toBeUndefined();
  });
});
