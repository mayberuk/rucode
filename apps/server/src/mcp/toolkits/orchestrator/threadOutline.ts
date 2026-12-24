import { IsoDateTime, NonNegativeInt, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type {
  ProjectionTimelineOutline,
  ProjectionTimelineOutlineRow,
} from "../../../orchestration-v2/ProjectionStore.ts";
import { withoutWebhookUrlToken } from "../../../scheduledTasks/webhookUrlToken.ts";

const Cut = Schema.Struct({ position: NonNegativeInt, text: Schema.String });

const Entry = Schema.Struct({
  position: NonNegativeInt,
  time: IsoDateTime,
  from: Schema.Literals(["user", "agent", "system"]),
  sender: Schema.optional(ThreadId),
  /** What started a turn nobody asked for. */
  trigger: Schema.optional(Schema.String),
  ask: Schema.optional(Schema.String),
  answerPosition: Schema.optional(NonNegativeInt),
  answer: Schema.optional(Schema.String),
  /** The turn's run status; absent once completed. */
  status: Schema.optional(Schema.String),
});
type Entry = typeof Entry.Type;

export const OrchestratorMcpThreadOutline = Schema.Struct({
  card: Schema.optional(
    Schema.Struct({
      requests: NonNegativeInt,
      turns: NonNegativeInt,
      startedAt: IsoDateTime,
      first: Schema.optional(Cut),
      latestRequest: Schema.optional(Cut),
      latestAnswer: Schema.optional(Cut),
    }),
  ),
  entries: Schema.Array(Entry),
});
export type OrchestratorMcpThreadOutline = typeof OrchestratorMcpThreadOutline.Type;

export const THREAD_OUTLINE_MAX_CHARS = 10_000;
export const THREAD_OUTLINE_NOTE =
  "Open an entry: view `messages`, `afterPosition` = its `position` (or `answerPosition`) - 1.";
const ENTRY_TEXT_CHARS = 120;
const CARD_TEXT_CHARS = 300;
/** 46 of 1,156 threads on a measured install passed 20 answering turns. */
const LONG_THREAD_RUNS = 20;

const encodedLength = (text: string) => JSON.stringify(text).length - 2;

/** The start of `text` on one line, at most `max` characters once serialized. */
function cut(text: string, max: number): string {
  const line = withoutWebhookUrlToken(text).replace(/\s+/g, " ").trim();
  if (line.length <= max && encodedLength(line) <= max) return line;
  let kept = "";
  let length = 1;
  for (const character of line) {
    length += encodedLength(character);
    if (length > max) break;
    kept += character;
  }
  return `${kept}…`;
}

const minute = (time: string) => `${time.slice(0, 16)}Z`;

const isAutomatic = (row: ProjectionTimelineOutlineRow) =>
  row.type === "notification" ||
  (row.type === "user_message" &&
    row.senderThreadId === null &&
    (row.createdBy === "system" || (row.createdBy === "agent" && row.creationSource === "server")));

interface Draft {
  readonly row: ProjectionTimelineOutlineRow;
  readonly from: Entry["from"];
  readonly position: number;
  readonly trigger?: string;
  answer?: ProjectionTimelineOutlineRow;
  status?: string;
}

/**
 * One draft per request, plus one per turn that answered without a request, ordered by position.
 * Steered requests share a turn, and only the one its answer follows keeps it.
 */
function drafts({ rows, runStatuses }: ProjectionTimelineOutline): Array<Draft> {
  const all: Array<Draft> = [];
  const triggers = new Map<string, ProjectionTimelineOutlineRow>();
  const answered = new Map<string, Draft>();
  const unasked = new Map<string, Draft>();
  const lastOfRun = new Map<string, Draft>();
  let current: Draft | undefined;
  const add = (draft: Draft) => {
    all.push(draft);
    if (draft.row.runId !== null) lastOfRun.set(draft.row.runId, draft);
    return draft;
  };
  for (const row of rows) {
    if (isAutomatic(row)) {
      if (row.runId !== null && !triggers.has(row.runId)) triggers.set(row.runId, row);
      continue;
    }
    if (row.type === "user_message") {
      current = add({ row, position: row.position, from: row.createdBy ?? "user" });
      continue;
    }
    if (row.text.trim() === "") continue;
    const sameTurn =
      current !== undefined &&
      (row.runId === null || current.row.runId === null || current.row.runId === row.runId);
    if (!sameTurn) {
      current = row.runId === null ? undefined : unasked.get(row.runId);
      if (current === undefined) {
        const started = row.runId === null ? undefined : triggers.get(row.runId);
        const trigger = started === undefined ? undefined : (started.notificationKind ?? "server");
        current = add({
          row,
          position: started?.position ?? row.position,
          from: "system",
          ...(trigger === undefined ? {} : { trigger }),
        });
        if (row.runId !== null) unasked.set(row.runId, current);
      }
    }
    const target = current!;
    if (row.runId !== null) {
      const before = answered.get(row.runId);
      if (before !== undefined && before !== target) delete before.answer;
      answered.set(row.runId, target);
    }
    target.answer = row;
  }
  for (const [runId, draft] of lastOfRun) {
    const status = runStatuses.get(runId);
    if (status !== undefined && status !== "completed") draft.status = status;
  }
  return all.toSorted((left, right) => left.position - right.position);
}

function entry(draft: Draft): Entry {
  const { row, answer } = draft;
  return {
    position: draft.position,
    time: minute(row.time),
    from: draft.from,
    ...(draft.from !== "system" && row.senderThreadId !== null
      ? { sender: row.senderThreadId }
      : {}),
    ...(draft.trigger === undefined ? {} : { trigger: draft.trigger }),
    ...(draft.from === "system" ? {} : { ask: cut(row.text, ENTRY_TEXT_CHARS) }),
    ...(answer === undefined
      ? {}
      : { answerPosition: answer.position, answer: cut(answer.text, ENTRY_TEXT_CHARS) }),
    ...(draft.status === undefined ? {} : { status: draft.status }),
  };
}

function card(
  source: ProjectionTimelineOutline,
  all: ReadonlyArray<Draft>,
): OrchestratorMcpThreadOutline["card"] {
  const [start] = source.rows;
  if (start === undefined) return undefined;
  const requests = all.filter((draft) => draft.from !== "system");
  const answer = all.flatMap((draft) => draft.answer ?? []).at(-1);
  const quote = (row: ProjectionTimelineOutlineRow | undefined) =>
    row === undefined
      ? undefined
      : { position: row.position, text: cut(row.text, CARD_TEXT_CHARS) };
  const first = quote(requests[0]?.row);
  const latestRequest = quote(requests.at(-1)?.row);
  const latestAnswer = quote(answer);
  return {
    requests: requests.length,
    turns: new Set(source.rows.flatMap((row) => row.runId ?? [])).size,
    startedAt: minute(start.time),
    ...(first === undefined ? {} : { first }),
    ...(latestRequest === undefined ? {} : { latestRequest }),
    ...(latestAnswer === undefined ? {} : { latestAnswer }),
  };
}

/**
 * The outline page of a `t3_thread_read`. `envelope` is everything else the agent receives, so
 * the whole answer stays under THREAD_OUTLINE_MAX_CHARS. Pages like the messages view: the
 * newest entries unless only `afterPosition` is given, oldest first within a page.
 */
export function threadOutlinePage(input: {
  readonly source: ProjectionTimelineOutline;
  readonly envelope: object;
  readonly beforePosition?: number | undefined;
  readonly afterPosition?: number | undefined;
  readonly limit?: number | undefined;
}) {
  const { source, envelope, beforePosition, afterPosition } = input;
  const all = drafts(source);
  const newestFirst = beforePosition !== undefined || afterPosition === undefined;
  const matching = all.filter(
    (draft) =>
      draft.position > (afterPosition ?? -1) &&
      draft.position < (beforePosition ?? Number.POSITIVE_INFINITY),
  );
  const summary =
    afterPosition === undefined &&
    (beforePosition === undefined || beforePosition >= source.totalItems)
      ? card(source, all)
      : undefined;
  const page = (entries: ReadonlyArray<Entry>) => {
    const first = entries[0]?.position;
    const last = entries.at(-1)?.position;
    return {
      outline: { ...(summary === undefined ? {} : { card: summary }), entries },
      note: THREAD_OUTLINE_NOTE,
      nextPosition: last ?? null,
      hasMore: last !== undefined && all.some((draft) => draft.position > last),
      ...(first !== undefined && all.some((draft) => draft.position < first)
        ? { earlierPosition: first }
        : {}),
    };
  };
  // Measured with every paging field present, at least as wide as the page will carry.
  let size = JSON.stringify({
    ...envelope,
    ...page([]),
    nextPosition: source.totalItems,
    hasMore: false,
    earlierPosition: source.totalItems,
  }).length;
  const entries: Array<Entry> = [];
  const limit = input.limit ?? Number.POSITIVE_INFINITY;
  for (const draft of newestFirst ? matching.toReversed() : matching) {
    const next = entry(draft);
    size += JSON.stringify(next).length + 1;
    if (entries.length >= limit || (entries.length > 0 && size >= THREAD_OUTLINE_MAX_CHARS)) break;
    entries.push(next);
  }
  return page(newestFirst ? entries.toReversed() : entries);
}

/** What a `messages` or `activity` read adds to its `note`, or nothing. */
export function threadReadHint(input: {
  readonly forAgent: boolean;
  readonly view: "messages" | "activity";
  readonly firstPage: boolean;
  readonly hasEarlier: boolean;
  readonly runCount: number;
  readonly afterPosition?: number | undefined;
  readonly totalItems: number;
}): string | undefined {
  if (input.afterPosition !== undefined && input.afterPosition >= input.totalItems) {
    return "Positions moved back; read the newest page.";
  }
  return input.forAgent &&
    input.view === "messages" &&
    input.firstPage &&
    input.hasEarlier &&
    input.runCount > LONG_THREAD_RUNS
    ? 'Long thread: view:"outline" maps it.'
    : undefined;
}
