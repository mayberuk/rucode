import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  threadIssueKeysEqual,
  type ThreadIssueLink,
} from "@t3tools/contracts/issue";

import { isNoteIssueLink, type SentNote } from "~/lib/noteContext";
import type { NoteLinkTarget } from "../../notes/notesSearch.logic";

const NOTES_TRACKER = IssueTrackerKind.make("notes");

export function sentNoteLinkTarget({
  environmentId,
  note,
  links,
  knowsNoteEnvironment = false,
}: {
  environmentId: EnvironmentId;
  note: Pick<SentNote, "host" | "scope" | "key" | "environmentId" | "projectId">;
  links: ReadonlyArray<ThreadIssueLink>;
  /** Whether this client has the note's own machine; only asked about another machine's note. */
  knowsNoteEnvironment?: boolean;
}): NoteLinkTarget | undefined {
  const { host, scope, key, projectId } = note;
  // The thread's links are read on its own machine, where this key may name a different note.
  if (note.environmentId !== undefined && note.environmentId !== environmentId) {
    return knowsNoteEnvironment && projectId !== undefined
      ? { environmentId: note.environmentId, projectId, key }
      : undefined;
  }
  const identity = { tracker: NOTES_TRACKER, host, scope, key };
  // threadIssueKeysEqual folds case, but two note keys can differ only by case.
  const link = links.find(
    (link) =>
      isNoteIssueLink(link) &&
      link.key.trim() === key.trim() &&
      threadIssueKeysEqual(link, identity),
  );
  return link ? { environmentId, projectId: link.projectId, key } : undefined;
}

export function threadNoteLinkTarget(
  environmentId: EnvironmentId,
  link: ThreadIssueLink,
): NoteLinkTarget {
  return { environmentId, projectId: link.projectId, key: link.key };
}
