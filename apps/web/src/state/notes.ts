import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueSnapshotResult } from "@t3tools/contracts/issue";
import type { Note } from "@t3tools/contracts/note";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { createNoteEnvironmentAtoms } from "@t3tools/client-runtime/state/notes";
import {
  createEnvironmentRpcCommand,
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import type { NoteText } from "../components/chat/composerSend.logic";
import type { NoteChipRef } from "../lib/noteContext";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { issueEnvironment, type IssueListTarget } from "./issues";
import { threadEnvironment } from "./threads";

export { NOTE_TEXT_MAX_CHARS } from "../lib/noteContext";

export const noteEnvironment = createNoteEnvironmentAtoms(connectionAtomRuntime);

const failedIssueLists = Atom.family((key: string) =>
  Atom.make((get) =>
    (JSON.parse(key) as ReadonlyArray<IssueListTarget>).flatMap((target) => {
      const result = get(issueEnvironment.list(target));
      return result._tag === "Failure" && !result.waiting ? [target.environmentId] : [];
    }),
  ),
);

/** The merged list keeps a failed machine's earlier answer, so its failure is read here. */
export function useFailedIssueLists(targets: ReadonlyArray<IssueListTarget>) {
  return useAtomValue(failedIssueLists(JSON.stringify(targets)));
}

/** As many steps as the server follows from a note to the one it joined. */
export const NOTE_JOIN_LIMIT = 10;
const NOTE_LOOKUP_DEADLINE_MS = 30_000;

/** Reads afresh the note that holds these words now: itself, or the one it joined. */
export async function readHoldingNote(
  registry: AtomRegistry.AtomRegistry,
  { environmentId, key }: { readonly environmentId: EnvironmentId; readonly key: string },
): Promise<Note | null> {
  const signal = AbortSignal.timeout(NOTE_LOOKUP_DEADLINE_MS);
  let current = key;
  for (let step = 0; step < NOTE_JOIN_LIMIT; step += 1) {
    const result = await executeAtomQuery(
      registry,
      noteEnvironment.get({ environmentId, input: { key: current } }),
      { refresh: true, reportFailure: false, signal },
    );
    if (result._tag === "Failure") return null;
    if (result.value.joined === null) return result.value;
    current = result.value.joined;
  }
  return null;
}

/**
 * Read when the message is sent, never earlier: the server copies each of the note's files to a
 * fresh pending attachment, so the message owns copies a later edit of the note cannot change.
 */
export const noteSnapshot = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:notes:snapshot",
  tag: WS_METHODS.issuesSnapshot,
});

/** The 60 seconds a message dispatch already waits for its host to confirm it. */
export const NOTE_SNAPSHOT_DEADLINE_MS = 60_000;

const issueRef = ({ projectId, tracker, host, scope, key }: NoteChipRef) => ({
  projectId,
  tracker: IssueTrackerKind.make(tracker),
  host,
  scope,
  key,
});

export async function fetchNoteSnapshot(
  note: NoteChipRef,
  signal: AbortSignal,
): Promise<IssueSnapshotResult> {
  const result = await runAtomCommand(
    appAtomRegistry,
    noteSnapshot,
    { environmentId: note.environmentId, input: issueRef(note) },
    { signal, reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

export async function readNoteLinkMetadata(
  note: NoteChipRef,
): Promise<{ readonly url: string; readonly displayKey: string }> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    issueEnvironment.detail({ environmentId: note.environmentId, input: issueRef(note) }),
    { reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return { url: result.value.url, displayKey: result.value.displayKey };
}

async function pickUpSentNote({ environmentId, key }: NoteChipRef, threadId: ThreadId) {
  const note = await readHoldingNote(appAtomRegistry, { environmentId, key });
  if (note?.status !== "open") return;
  await runAtomCommand(appAtomRegistry, noteEnvironment.setStatus, {
    environmentId,
    input: { key: note.key, status: "picked-up", threadId },
  });
}

/** Read afresh for sending a note on another machine, which copies none of its files. */
export async function fetchNoteText(note: NoteChipRef, signal: AbortSignal): Promise<NoteText> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    issueEnvironment.detail({ environmentId: note.environmentId, input: issueRef(note) }),
    { refresh: true, reportFailure: false, signal },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const { title, state, repository, body, url, attachments } = result.value;
  return {
    title,
    state,
    repository: repository ?? null,
    body,
    url,
    // Notes list their files even when there are none, so a missing list is one that failed.
    fileNames: attachments?.map((attachment) => attachment.name) ?? null,
  };
}

export async function linkNoteToThread(input: {
  readonly note: NoteChipRef;
  readonly threadId: ThreadId;
  readonly projectId: NoteChipRef["projectId"];
  readonly url: string;
  readonly displayKey: string;
  readonly title: string;
}): Promise<void> {
  const { note } = input;
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.linkIssue,
    {
      environmentId: note.environmentId,
      input: {
        threadId: input.threadId,
        tracker: IssueTrackerKind.make(note.tracker),
        host: note.host,
        scope: note.scope,
        key: note.key,
        projectId: input.projectId,
        url: input.url,
        displayKey: input.displayKey,
        title: input.title,
        source: "manual",
      },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  // Not awaited: the message is sent and linked, whatever becomes of the note's status.
  void pickUpSentNote(note, input.threadId);
}
