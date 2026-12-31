import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard, ChiefComingUp, ChiefFinished } from "@t3tools/contracts/chief";
import type {
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  RemoteThread,
} from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ReadyToTryItem } from "@t3tools/contracts/questionInbox";
import { budgetState } from "@t3tools/shared/chief/budget";
import { isRunFinished } from "@t3tools/shared/coordinator";
import * as DateTime from "effect/DateTime";

import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import { bareText } from "../sidebarProfiles/attention.ts";
import { driverName } from "../sidebarProfiles/driverName.ts";
import { isRecordedQuestion } from "../threadShell.ts";
import type { ResolvedChief } from "./resolve.ts";

const MINUTE_MS = 60_000;

/** How many ready items are offered at once. */
const READY_FIRST = 3;

/**
 * Work the person can still try. Work saved with a plain name and a first step comes first and the
 * rest is `more`. While none has both, older reports are what is offered.
 */
export function readyToTry<Item extends ReadyToTryItem>(
  ready: ReadonlyArray<Item>,
): { readonly first: ReadonlyArray<Item>; readonly more: ReadonlyArray<Item> } {
  const open = ready.filter((item) => item.doneAt === null && item.agedOutAt === null);
  const told = open.filter((item) => item.name?.trim() && item.firstStep?.trim());
  const ordered = [...told, ...open.filter((item) => !told.includes(item))];
  const offered = Math.min(told.length || open.length, READY_FIRST);
  return { first: ordered.slice(0, offered), more: ordered.slice(offered) };
}

export interface ChiefRow {
  readonly line: "set-up" | "off" | "offline" | "question" | "ready" | null;
  /** How many questions wait, or how many things are offered to try. */
  readonly count: number;
}

export type ChatQuestionSource = Pick<
  OrchestrationV2ThreadShell,
  "pendingRuntimeRequest" | "openQuestions" | "openQuestionCount"
>;

/** What Chief's own chat asks now. `count` can exceed `items`: a shell lists only the oldest few. */
export function chatQuestions(chat: ChatQuestionSource | null): {
  readonly count: number;
  readonly items: ReadonlyArray<{
    readonly key: string;
    /** Null when the shell does not carry the words. */
    readonly title: string | null;
    readonly messageId: MessageId | null;
  }>;
} {
  const request = chat?.pendingRuntimeRequest;
  // Recorded questions stay on the shell while a run answers them, so only the request says they wait.
  if (request?.kind !== "user_input") return { count: 0, items: [] };
  const recorded = isRecordedQuestion(request.id) ? (chat?.openQuestions ?? []) : [];
  if (recorded.length === 0) {
    const title = request.question ? bareText(request.question) : null;
    return { count: 1, items: [{ key: request.id, title, messageId: null }] };
  }
  return {
    count: Math.max(recorded.length, chat?.openQuestionCount ?? 0),
    items: recorded.map(({ key, text, summary, messageId }) => ({
      key,
      title: bareText(text ?? summary),
      messageId: messageId ?? null,
    })),
  };
}

export function chiefRow(input: {
  readonly chief: ResolvedChief | null;
  readonly cards: ReadonlyArray<ChiefCard>;
  readonly ready: ReadonlyArray<ReadyToTryItem>;
  readonly now: string;
  readonly chat?: ChatQuestionSource | null;
}): ChiefRow {
  const { chief } = input;
  if (chief === null) return { line: "set-up", count: 0 };
  if (!chief.connected) return { line: "offline", count: 0 };
  if (!chief.profile.on) return { line: "off", count: 0 };
  const questions =
    openQuestions(input.cards, input.now).current.length + chatQuestions(input.chat ?? null).count;
  if (questions > 0) return { line: "question", count: questions };
  const ready = readyToTry(input.ready).first.length;
  return { line: ready > 0 ? "ready" : null, count: ready };
}

export function openQuestions(
  cards: ReadonlyArray<ChiefCard>,
  now: string,
): { readonly current: ReadonlyArray<ChiefCard>; readonly later: ReadonlyArray<ChiefCard> } {
  const nowMs = Date.parse(now);
  const current: ChiefCard[] = [];
  const later: ChiefCard[] = [];
  for (const card of cards) {
    if (card.kind === "message") continue;
    if (card.status === "open") current.push(card);
    else if (card.status === "later") {
      const back = card.laterUntil !== null && Date.parse(card.laterUntil) <= nowMs;
      (back ? current : later).push(card);
    }
  }
  return { current: current.sort(byDeadlineThenAge), later: later.sort(byDeadlineThenAge) };
}

function byDeadlineThenAge(a: ChiefCard, b: ChiefCard): number {
  const deadline = (card: ChiefCard) =>
    card.otherwise === null ? Number.MAX_SAFE_INTEGER : Date.parse(card.otherwise.at);
  return deadline(a) - deadline(b) || Date.parse(a.askedAt) - Date.parse(b.askedAt);
}

export interface WorkspaceWork {
  readonly workspaceId: string;
  /** The server that runs the workspace's coordinator. */
  readonly environmentId: EnvironmentId;
  readonly snapshot: Pick<CoordinatorSnapshot, "threads" | "remoteThreads"> | null;
}

export type WorkProgress =
  | ({ readonly kind: "bar" } & ReturnType<typeof budgetState>)
  /** No estimate. `minutes` is null for work on a linked machine, which reports no times. */
  | { readonly kind: "running"; readonly minutes: number | null };

export interface WorkItem {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly name: string;
  readonly progress: WorkProgress;
  readonly troubled: boolean;
}

interface WorkspacesInput {
  readonly workspaces: ReadonlyArray<WorkspaceWork>;
  readonly now: string;
}

const keyOf = (environmentId: EnvironmentId, threadId: ThreadId) =>
  scopedThreadKey(scopeThreadRef(environmentId, threadId));

const isDriver = (record: CoordinatorThreadRecord) =>
  record.helper == null && record.link.reason !== "evidence-helper";

const isFinished = (record: CoordinatorThreadRecord) =>
  record.link.releasedAt !== null || isRunFinished(record);

function progressOf(record: CoordinatorThreadRecord, nowMs: number): WorkProgress {
  const budget = record.budget;
  if (budget !== undefined && (budget.highMinutes !== null || budget.highUsd !== null)) {
    return {
      kind: "bar",
      ...budgetState({
        usedMinutes: budget.activeMinutes,
        highMinutes: budget.highMinutes,
        spentUsd: budget.spentUsd,
        highUsd: budget.highUsd,
        finishedShare: budget.finishedShare,
      }),
    };
  }
  const sinceLaunch = Math.floor((nowMs - Date.parse(record.link.createdAt)) / MINUTE_MS);
  return { kind: "running", minutes: budget?.activeMinutes ?? Math.max(0, sinceLaunch) };
}

interface RankedItem {
  readonly item: WorkItem;
  readonly rank: number;
  readonly heardAt: number;
}

function rankedRecord(
  environmentId: EnvironmentId,
  record: CoordinatorThreadRecord,
  nowMs: number,
): RankedItem {
  const progress = progressOf(record, nowMs);
  const troubled = record.health === "failed" || record.health === "stale";
  const pastPlan = progress.kind === "bar" && progress.pastPlan;
  return {
    item: {
      key: keyOf(environmentId, record.threadId),
      environmentId,
      threadId: record.threadId,
      name: driverName({ title: record.title }),
      progress,
      troubled,
    },
    rank: troubled || pastPlan ? 0 : record.group === "needs-you" ? 1 : 2,
    heardAt: Date.parse(record.lastHeardAt ?? record.link.createdAt),
  };
}

function rankedRemote(thread: RemoteThread): RankedItem {
  return {
    item: {
      key: keyOf(thread.environmentId, thread.threadId),
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      name: driverName({ title: thread.title }),
      progress: { kind: "running", minutes: null },
      troubled: false,
    },
    rank: thread.question === null ? 2 : 1,
    heardAt: Date.parse(thread.reportedAt),
  };
}

export function underWay(
  input: WorkspacesInput,
): ReadonlyArray<{ readonly workspaceId: string; readonly items: ReadonlyArray<WorkItem> }> {
  const nowMs = Date.parse(input.now);
  // A thread's own server knows more than a linked server's report, so local records claim keys first.
  const seen = new Set<string>();
  const local = input.workspaces.map(({ environmentId, snapshot }) =>
    (snapshot?.threads ?? []).flatMap((record) => {
      const key = keyOf(environmentId, record.threadId);
      if (seen.has(key)) return [];
      seen.add(key);
      return isDriver(record) && !isFinished(record)
        ? [rankedRecord(environmentId, record, nowMs)]
        : [];
    }),
  );
  return input.workspaces.flatMap(({ workspaceId, snapshot }, index) => {
    const remote = (snapshot?.remoteThreads ?? []).flatMap((thread) => {
      const key = keyOf(thread.environmentId, thread.threadId);
      if (seen.has(key)) return [];
      seen.add(key);
      return thread.parentThreadId === undefined && thread.stage !== "done"
        ? [rankedRemote(thread)]
        : [];
    });
    const items = [...(local[index] ?? []), ...remote]
      .sort((a, b) => a.rank - b.rank || b.heardAt - a.heardAt)
      .map((ranked) => ranked.item);
    return items.length === 0 ? [] : [{ workspaceId, items }];
  });
}

export function comingUp(input: {
  readonly comingUp: ReadonlyArray<ChiefComingUp>;
  readonly cards: ReadonlyArray<ChiefCard>;
  readonly now: string;
}): ReadonlyArray<ChiefComingUp> {
  const nowMs = Date.parse(input.now);
  const cards = new Map(input.cards.map((card) => [card.id, card]));
  const entries = input.comingUp.filter((entry) => {
    if (Date.parse(entry.at) <= nowMs) return false;
    // A reminder outlives the answered card that made it; a question entry does not.
    if (entry.kind !== "question" || entry.cardId === null) return true;
    const status = cards.get(entry.cardId)?.status;
    return status === undefined || status === "open" || status === "later";
  });
  const listed = new Set(
    entries.flatMap((entry) => (entry.kind === "question" ? [entry.cardId] : [])),
  );
  const putOff = input.cards.flatMap((card): ChiefComingUp[] =>
    card.status === "later" &&
    card.laterUntil !== null &&
    Date.parse(card.laterUntil) > nowMs &&
    !listed.has(card.id)
      ? [
          {
            id: card.id,
            at: card.laterUntil,
            title: card.short,
            kind: "question",
            cardId: card.id,
            workspaceId: card.workspaceId,
          },
        ]
      : [],
  );
  return [...entries, ...putOff].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** Days and the items in them run oldest first, as the conversation does. `day` is `YYYY-MM-DD`. */
export function finishedByDay(input: {
  readonly finished: ReadonlyArray<ChiefFinished>;
  readonly timeZone: string;
}): ReadonlyArray<{ readonly day: string; readonly items: ReadonlyArray<ChiefFinished> }> {
  const days = new Map<string, ChiefFinished[]>();
  for (const item of [...input.finished].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const { year, month, day } = DateTime.toParts(
      DateTime.makeZonedUnsafe(item.at, { timeZone: input.timeZone }),
    );
    const key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const items = days.get(key);
    if (items === undefined) days.set(key, [item]);
    else items.push(item);
  }
  return Array.from(days, ([day, items]) => ({ day, items }));
}
