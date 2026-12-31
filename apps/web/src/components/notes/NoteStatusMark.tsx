import type { NoteStatus } from "@t3tools/contracts/note";
import { noteTab } from "@t3tools/shared/noteList";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";

/** Shape and colour only, so show the status word beside it or label its container. */
export function NoteStatusMark(props: { status: NoteStatus }) {
  return (
    <svg
      aria-hidden
      data-note-status={props.status}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn(
        "size-4 shrink-0",
        props.status === "open" && "text-muted-foreground",
        props.status === "picked-up" && "text-info",
        props.status === "closed" && "text-success",
      )}
    >
      <circle cx="8" cy="8" r="6.25" />
      {props.status === "picked-up" ? (
        <path d="M8 4.2a3.8 3.8 0 0 1 0 7.6Z" fill="currentColor" stroke="none" />
      ) : null}
      {props.status === "closed" ? <path d="m5.3 8.2 1.9 1.9 3.5-3.9" /> : null}
    </svg>
  );
}

export function useNoteStatusLabel(): (note: { status: NoteStatus; someday: boolean }) => string {
  const gt = useGT();
  return (note) => {
    if (noteTab(note) === "someday") return gt({ context: "note status" })`Someday`;
    if (note.status === "open") return gt({ context: "note status" })`Open`;
    if (note.status === "picked-up") return gt({ context: "note status" })`Picked up`;
    return gt({ context: "note status" })`Closed`;
  };
}
