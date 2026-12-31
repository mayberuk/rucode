import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { ISSUE_CREATE_MAX_ATTACHMENTS } from "@t3tools/contracts/issue";
import { msg } from "gt-i18n";

import {
  type NoteCommand,
  type NoteSaveOutcome,
  readNoteCommand,
  saveNote,
} from "../../../../mobile/src/features/threads/noteCommand.ts";
import type { MessageResolver } from "../../i18n/messages.ts";

/** The alert for a note that stayed in the composer; null when there is nothing to say. */
function describeUnsavedNote(
  outcome: NoteSaveOutcome,
  command: NoteCommand,
  m: MessageResolver,
): { readonly title: string; readonly detail: string } | null {
  const notSaved = (detail: string) => ({ title: m(msg("Note not saved")), detail });
  switch (outcome._tag) {
    case "Saved":
    case "Abandoned":
      return null;
    case "MissingWords":
      return {
        title: m(command.flag ? msg("Flag something broken") : msg("Save a note")),
        detail: m(
          msg`Type the words after ${{ command: command.flag ? "/flag" : "/note" }}, then send it.`,
        ),
      };
    case "OtherContext":
      return notSaved(
        m(msg("Notes take only words and files. Remove the other context and send it again.")),
      );
    case "TooManyAttachments":
      return notSaved(
        m(
          msg`Remove attachments until there are at most ${{ max: ISSUE_CREATE_MAX_ATTACHMENTS }}.`,
        ),
      );
    case "NotConnected":
      return notSaved(m(msg("Connect to the server, then send it again.")));
    case "ServerTooOld":
      return notSaved(
        m(msg`Update this environment's ${{ product: "RuCode" }} server to save notes.`),
      );
    case "OutcomeUnknown":
      return {
        title: m(msg("Note not confirmed")),
        detail: m(msg("Could not confirm the note was saved. It may already be in your notes.")),
      };
    case "Failed":
      return notSaved(errorDisplayMessage(outcome.error, m) ?? m(msg("Could not save the note.")));
  }
}

/** Takes a `/note` or `/flag` send over from the thread's send; null when `text` is a message. */
export function sendNoteCommand(
  input: Omit<Parameters<typeof saveNote>[0], "command" | "messages" | "attachments"> & {
    readonly text: string;
    /** The composer's words as they were when send was pressed, before trimming. */
    readonly typed: string;
    readonly attachments: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly messages: () => Parameters<typeof saveNote>[0]["messages"];
    readonly queuedEdit: boolean;
    /** False where a leading command is only the message's words, as in an approval's answer. */
    readonly threadCommand: boolean;
    /** What the composer holds now, which may have moved on since `typed`. */
    readonly draft: () => {
      readonly text: string;
      readonly attachments: ReadonlyArray<{ readonly id: string }>;
    };
    /** Removes the saved words and `attachments` from the composer. */
    readonly clear: () => void;
    readonly alert: (title: string, detail: string) => void;
    readonly toast: (message: string) => void;
    readonly m: MessageResolver;
  },
): Promise<void> | null {
  const { m, attachments: sending } = input;
  const command = input.queuedEdit || input.threadCommand ? readNoteCommand(input.text) : null;
  if (!command) return null;
  // The edit would send the command to the agent as the message's text.
  if (input.queuedEdit) {
    input.alert(
      m(msg("Queued message not updated")),
      m(
        msg`A queued message can't be saved as a note. Remove ${{ note: "/note" }} or ${{ flag: "/flag" }} to save it.`,
      ),
    );
    return Promise.resolve();
  }
  return (async () => {
    const outcome = await saveNote({
      command,
      threadId: input.threadId,
      messages: input.messages(),
      connected: input.connected,
      attachments: sending,
      upload: input.upload,
      add: input.add,
    });
    const problem = describeUnsavedNote(outcome, command, m);
    if (problem) input.alert(problem.title, problem.detail);
    if (outcome._tag !== "Saved") return;
    // Words typed while it was saving are not in the note, so they stay.
    const current = input.draft();
    if (
      current.text === input.typed &&
      current.attachments.length === sending.length &&
      current.attachments.every((attachment, index) => attachment.id === sending[index]?.id)
    ) {
      input.clear();
    }
    input.toast(m(command.flag ? msg("Saved to notes. Not sent to the agent.") : msg("Saved")));
  })();
}
