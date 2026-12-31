import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueState } from "@t3tools/contracts/issue";

import type { NoteChipRef } from "~/lib/noteContext";

import { NOTES_TRACKER } from "./noteCapture.logic";

/** How long a state change or a thread start may go unanswered before it is reported as failed. */
export const NOTE_ACTION_DEADLINE_MS = 30_000;

export function noteChipRefFromEntry(entry: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
  readonly title: string;
}): NoteChipRef | null {
  if (entry.tracker !== NOTES_TRACKER) return null;
  return {
    environmentId: entry.environmentId,
    projectId: entry.projectId,
    tracker: NOTES_TRACKER,
    host: entry.host,
    scope: entry.scope,
    key: entry.key,
    title: entry.title,
  };
}

export type Settled<A> =
  | { readonly status: "ok"; readonly value: A }
  | { readonly status: "failed"; readonly error: unknown }
  | { readonly status: "timed-out" };

/** A host that never answers must not leave the page waiting on it. */
export async function settleWithin<A>(
  run: () => Promise<A>,
  deadlineMs: number,
): Promise<Settled<A>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Settled<A>>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timed-out" }), deadlineMs);
  });
  try {
    return await Promise.race([
      (async (): Promise<Settled<A>> => ({ status: "ok", value: await run() }))(),
      deadline,
    ]);
  } catch (error) {
    return { status: "failed", error };
  } finally {
    clearTimeout(timer);
  }
}

export interface NoteStateChoice {
  readonly state: IssueState;
  /** A closed note's way back to Open, which reads as "Reopen" rather than the state's name. */
  readonly reopen: boolean;
}

/** `others` are the states the note can move to, its own excluded. */
export function noteStateChoices(
  others: ReadonlyArray<IssueState>,
  current: IssueState,
): ReadonlyArray<NoteStateChoice> {
  const reopenTarget =
    current.category === "closed"
      ? (others.find((state) => state.name === "Open") ??
        others.find((state) => state.category === "open"))
      : undefined;
  return others.map((state) => ({ state, reopen: state === reopenTarget }));
}

export interface RepositoryGroup<Row> {
  /** Null for the notes that name no repository. */
  readonly repository: string | null;
  readonly rows: ReadonlyArray<Row>;
}

/** Repositories by name, then the notes with none; rows keep the order they came in. */
export function groupNotesByRepository<Row extends { readonly repository?: string | undefined }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<RepositoryGroup<Row>> {
  const named = new Map<string, Row[]>();
  const unnamed: Row[] = [];
  for (const row of rows) {
    if (row.repository === undefined) unnamed.push(row);
    else named.set(row.repository, [...(named.get(row.repository) ?? []), row]);
  }
  return [
    ...[...named]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([repository, group]): RepositoryGroup<Row> => ({ repository, rows: group })),
    ...(unnamed.length > 0 ? [{ repository: null, rows: unnamed }] : []),
  ];
}
