/**
 * The notes tracker over a folder of Markdown files. Needs no credential, only the platform
 * FileSystem and Path, and the folder the server's settings name.
 */
export {
  make,
  NOTES_HOST,
  NOTES_SCOPE,
  NOTES_TRACKER_KIND,
  type NewNote,
  type NotesStore,
  type NotesTrackerOptions,
} from "./NotesIssueTracker.ts";
export type { NotePatch } from "./noteTicket.ts";
export { isGeneratedNoteKey } from "./noteFile.ts";
