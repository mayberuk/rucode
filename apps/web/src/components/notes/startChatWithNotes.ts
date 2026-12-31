import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { NoteRow } from "@t3tools/contracts/note";
import { NOTES_TRACKER } from "~/components/issue/noteCapture.logic";
import { addComposerDraftNoteContexts } from "~/composerDraftStore";
import type { NewThreadHandler } from "~/hooks/useHandleNewThread";
import type { NoteChipRef } from "~/lib/noteContext";
import { noteProjectId } from "./noteTicket.logic";

type Project = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "archivedAt" | "repositoryIdentity"
>;
interface Entry {
  readonly environmentId: EnvironmentId;
  readonly row: Pick<NoteRow, "key" | "title" | "repository">;
}

export function noteChip(
  { environmentId, row }: Entry,
  projects: ReadonlyArray<Project>,
): NoteChipRef | null {
  const projectId = noteProjectId(projects, environmentId);
  return projectId === undefined
    ? null
    : {
        environmentId,
        projectId,
        tracker: NOTES_TRACKER,
        host: NOTES_TRACKER,
        scope: NOTES_TRACKER,
        key: row.key,
        title: row.title,
      };
}

export async function startChatWithNotes(
  notes: ReadonlyArray<Entry>,
  projects: ReadonlyArray<Project>,
  defaultProject: ScopedProjectRef | null,
  openDraft: NewThreadHandler,
  connected: ReadonlyArray<EnvironmentId>,
) {
  const live = projects.filter((project) => project.archivedAt == null);
  const chips = notes.map((note) => noteChip(note, live)).filter((chip) => chip !== null);
  if (!chips.length) return { status: "unavailable" } as const;
  const repository = notes[0]?.row.repository?.toLowerCase();
  const matches =
    repository && notes.every(({ row }) => row.repository?.toLowerCase() === repository)
      ? live.filter(({ environmentId, repositoryIdentity: repo }) => {
          if (!repo || !connected.includes(environmentId)) return false;
          const path =
            repo.displayName ??
            (repo.owner && repo.name ? repo.owner + "/" + repo.name : undefined);
          return path?.toLowerCase() === repository;
        })
      : [];
  const shared =
    matches.find(({ environmentId }) =>
      chips.some((chip) => chip.environmentId === environmentId),
    ) ?? matches[0];
  const destination = shared ? scopeProjectRef(shared.environmentId, shared.id) : defaultProject;
  if (!destination) return { status: "unavailable" } as const;
  const draft = await openDraft(destination);
  if (!draft) return { status: "failed" } as const;
  addComposerDraftNoteContexts(draft.draftId, chips);
  return { status: "opened", skipped: notes.length - chips.length } as const;
}
