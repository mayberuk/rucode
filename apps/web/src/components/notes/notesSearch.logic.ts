import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import type { NoteTab } from "@t3tools/shared/noteList";

import type { NoteChipRef } from "~/lib/noteContext";

export interface NotesSearch {
  readonly tab: NoteTab | undefined;
  /** Absent means the user's own notes. */
  readonly by: "agents" | "all" | undefined;
  readonly repository: string | undefined;
  readonly five: true | undefined;
  readonly environmentId: EnvironmentId | undefined;
  readonly projectId: ProjectId | undefined;
  readonly key: string | undefined;
}

export type NoteLinkTarget = Pick<NoteChipRef, "environmentId" | "projectId" | "key">;

const TABS: ReadonlyArray<NoteTab> = ["open", "closed", "someday"];

const bounded = (value: unknown): string | undefined => {
  const text = typeof value === "number" ? String(value) : value;
  const trimmed = typeof text === "string" ? text.trim() : "";
  return trimmed ? trimmed.slice(0, splitsSurrogatePair(trimmed, 200) ? 199 : 200) : undefined;
};

// Own keys overwrite the parent's raw search, including params that fail validation.
export function notesSearchFromUrl(raw: Record<string, unknown>): NotesSearch {
  return {
    tab: TABS.find((tab) => tab === raw.tab),
    by: raw.by === "agents" || raw.by === "all" ? raw.by : undefined,
    repository: bounded(raw.repository),
    five: raw.five === true || raw.five === 1 ? true : undefined,
    environmentId: bounded(raw.environmentId) as EnvironmentId | undefined,
    projectId: bounded(raw.projectId) as ProjectId | undefined,
    key: bounded(raw.key),
  };
}

export function noteLinkOptions({
  environmentId,
  projectId,
  key,
}: Pick<NoteLinkTarget, "environmentId" | "key"> & Pick<NotesSearch, "projectId">): {
  readonly to: "/notes";
  readonly search: NotesSearch;
} {
  return {
    to: "/notes",
    search: {
      tab: undefined,
      by: undefined,
      repository: undefined,
      five: undefined,
      environmentId,
      projectId,
      key,
    },
  };
}

/** A note's key names it within its environment; the project in the URL is only where a link came from. */
export function openNoteOf({
  environmentId,
  key,
}: NotesSearch): Pick<NoteLinkTarget, "environmentId" | "key"> | null {
  return environmentId === undefined || key === undefined ? null : { environmentId, key };
}
