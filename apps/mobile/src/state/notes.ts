import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { createNoteEnvironmentAtoms } from "@t3tools/client-runtime/state/notes";
import { ISSUE_CREATE_MAX_ATTACHMENTS } from "@t3tools/contracts/issue";
import { msg } from "gt-react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import type { NoteCommand, NoteSaveOutcome } from "../features/threads/noteCommand";
import type { MessageResolver } from "../i18n/messages";

export const noteEnvironment = createNoteEnvironmentAtoms(connectionAtomRuntime);

/** The alert for a note that stayed in the composer; null when there is nothing to say. */
export function describeUnsavedNote(
  outcome: NoteSaveOutcome,
  command: NoteCommand,
  resolve: MessageResolver,
): { readonly title: string; readonly detail: string } | null {
  const notSaved = (detail: string) => ({ title: resolve(msg("Note not saved")), detail });
  switch (outcome._tag) {
    case "Saved":
    case "Abandoned":
      return null;
    case "MissingWords":
      return {
        title: resolve(command.flag ? msg("Flag something broken") : msg("Save a note")),
        detail: resolve(
          msg`Type the words after ${{ command: command.flag ? "/flag" : "/note" }}, then send it.`,
        ),
      };
    case "OtherContext":
      return notSaved(
        resolve(
          msg("Notes take only words and files. Remove the other context and send it again."),
        ),
      );
    case "TooManyAttachments":
      return notSaved(
        resolve(
          msg`Remove attachments until there are at most ${{ max: ISSUE_CREATE_MAX_ATTACHMENTS }}.`,
        ),
      );
    case "NotConnected":
      return notSaved(resolve(msg("Connect to the server, then send it again.")));
    case "ServerTooOld":
      return notSaved(
        resolve(msg`Update this environment's ${{ product: "RuCode" }} server to save notes.`),
      );
    case "OutcomeUnknown":
      return {
        title: resolve(msg("Note not confirmed")),
        detail: resolve(
          msg("Could not confirm the note was saved. It may already be in your notes."),
        ),
      };
    case "Failed":
      return notSaved(
        errorDisplayMessage(outcome.error, resolve) ?? resolve(msg("Could not save the note.")),
      );
  }
}
