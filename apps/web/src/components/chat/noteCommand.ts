import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { parseNoteCommand } from "@t3tools/shared/composerTrigger";

import {
  composerDraftHasNonPromptContent,
  type ComposerThreadDraftState,
} from "../../composerDraftStore";

export type NoteCommand =
  | { readonly kind: "save"; readonly said: string; readonly flag: boolean }
  | { readonly kind: "no-words" }
  /** The draft carries something a note cannot hold, which saving would drop. */
  | { readonly kind: "other-content" };

/** Null when the text is not a note command, or is meant for something else that is waiting. */
export function decideNoteCommand(input: {
  readonly prompt: string;
  readonly editingQueuedMessage: boolean;
  readonly answeringQuestion: boolean;
  readonly approvalWaiting: boolean;
  readonly draft: ComposerThreadDraftState | null;
}): NoteCommand | null {
  if (input.editingQueuedMessage || input.answeringQuestion || input.approvalWaiting) return null;
  // An attachment leaves a reference in the text, ahead of the command when attached first.
  const command = parseNoteCommand(replaceComposerContextReferences(input.prompt, () => ""));
  if (!command) return null;
  if (command.said === "") return { kind: "no-words" };
  if (
    input.draft &&
    composerDraftHasNonPromptContent({ ...input.draft, images: [], persistedAttachments: [] })
  ) {
    return { kind: "other-content" };
  }
  return { kind: "save", ...command };
}
