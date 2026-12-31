// apps/mobile-nitro imports this file too, so it must stay free of React Native.
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ISSUE_CREATE_MAX_ATTACHMENTS } from "@t3tools/contracts/issue";
import type { NoteAddInput } from "@t3tools/contracts/note";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { parseNoteCommand } from "@t3tools/shared/composerTrigger";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";

/** Context whose label says it all; anything else holds content a note would drop. */
const LABEL_ONLY_KINDS: ReadonlySet<string> = new Set([
  "mention",
  "skill",
  "thread",
  "environment",
]);

export type NoteCommand = NonNullable<ReturnType<typeof readNoteCommand>>;

export function readNoteCommand(text: string) {
  let hasOtherContext = false;
  const words = replaceComposerContextReferences(text, (reference) => {
    // These travel as the note's attachments, and may sit ahead of the command.
    if (reference.kind === "image" || reference.kind === "file") return "";
    if (!LABEL_ONLY_KINDS.has(reference.kind)) hasOtherContext = true;
    return reference.label;
  });
  const command = parseNoteCommand(words);
  return command && { ...command, hasOtherContext };
}

type ThreadMessage = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "role" | "text" | "attachments" | "createdAt"
>;

export function newestMessageId(messages: ReadonlyArray<ThreadMessage> | undefined) {
  let newest: ThreadMessage | undefined;
  for (const message of messages ?? []) {
    if (message.role === "system") continue;
    if (message.text.trim() === "" && message.attachments.length === 0) continue;
    if (
      newest === undefined ||
      DateTime.toEpochMillis(message.createdAt) >= DateTime.toEpochMillis(newest.createdAt)
    )
      newest = message;
  }
  return newest?.id;
}

export type NoteSaveOutcome =
  | {
      readonly _tag:
        | "Saved"
        | "Abandoned"
        | "MissingWords"
        | "OtherContext"
        | "TooManyAttachments"
        | "NotConnected"
        | "ServerTooOld"
        | "OutcomeUnknown";
    }
  | { readonly _tag: "Failed"; readonly error: unknown };

// An older server has no such method, and the only signal is this defect.
const lacksNotes = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) =>
      Cause.isDieReason(reason) &&
      String(reason.defect).endsWith(`Unknown request tag: ${WS_METHODS.notesAdd}`),
  );

/** Every outcome but `Saved` leaves the words in the composer. */
export async function saveNote(input: {
  readonly command: NoteCommand;
  readonly threadId: ThreadId;
  readonly messages: ReadonlyArray<ThreadMessage> | undefined;
  readonly connected: boolean;
  readonly attachments: ReadonlyArray<{ readonly name: string }>;
  /** Pending upload ids in the attachments' order, or null when the draft moved on first. */
  readonly upload: () => Promise<ReadonlyArray<string> | null>;
  readonly add: (note: NoteAddInput) => Promise<AtomCommandResult<unknown, unknown>>;
}): Promise<NoteSaveOutcome> {
  const { command, attachments } = input;
  if (command.said === "") return { _tag: "MissingWords" };
  if (command.hasOtherContext) return { _tag: "OtherContext" };
  if (attachments.length > ISSUE_CREATE_MAX_ATTACHMENTS) return { _tag: "TooManyAttachments" };
  if (!input.connected) return { _tag: "NotConnected" };
  let attachmentIds: ReadonlyArray<string> = [];
  if (attachments.length > 0) {
    try {
      const uploaded = await input.upload();
      if (uploaded === null) return { _tag: "Abandoned" };
      attachmentIds = uploaded;
    } catch (error) {
      return { _tag: "Failed", error };
    }
  }
  const messageId = newestMessageId(input.messages);
  const result = await input.add({
    said: command.said,
    flag: command.flag,
    threadId: input.threadId,
    ...(messageId === undefined ? {} : { messageId }),
    ...(attachmentIds.length === 0
      ? {}
      : { attachmentIds, attachmentNames: attachments.map((attachment) => attachment.name) }),
  });
  if (result._tag === "Success") return { _tag: "Saved" };
  if (isAtomCommandInterrupted(result)) return { _tag: "Abandoned" };
  // Checked first: a missing method is a defect, which otherwise reads as an unknown outcome.
  if (lacksNotes(result.cause)) return { _tag: "ServerTooOld" };
  if (isAtomCommandOutcomeUnknown(result)) return { _tag: "OutcomeUnknown" };
  return { _tag: "Failed", error: squashAtomCommandFailure(result) };
}

export const NOTE_NOTICE_MS = 3_000;

/** The confirmation the thread feed shows; `until` is when it goes away. */
export const savedNoteNoticeAtom = Atom.make<{
  readonly threadKey: string;
  readonly message: string;
  readonly until: number;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("mobile:saved-note-notice"));

export const savedNoteNotice = (threadKey: string, message: string) => ({
  threadKey,
  message,
  until: Date.now() + NOTE_NOTICE_MS,
});
