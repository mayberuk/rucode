import type {
  ChiefCard,
  ChiefComingUp,
  ChiefFinished,
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  EnvironmentId,
  ReadyToTryItem,
  RemoteThread,
  ThreadId,
} from "@t3tools/contracts";
import { budgetState } from "@t3tools/shared/chief/budget";
import { isRunFinished } from "@t3tools/shared/coordinator";
import * as DateTime from "effect/DateTime";

import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import { driverName } from "../sidebarProfiles/driverName.ts";
import type { ResolvedChief } from "./resolve.ts";

const MINUTE_MS = 60_000;
const NOBODY_AFTER_MS = 10 * MINUTE_MS;
const UNMERGED_AFTER_MS = 30 * MINUTE_MS;

const STOPPED_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

export interface ChiefRow {
  readonly line: "set-up" | "off" | "offline" | "question" | "ready" | "under-way" | null;
  /** The next question's short line, or how many things are ready or under way. */
  readonly text: string | null;
  /** The number of open questions, only when there is more than one. */
  readonly count: number | null;
}

export function chiefRow(input: {
  readonly chief: ResolvedChief | null;
  readonly cards: ReadonlyArray<ChiefCard>;
  readonly ready: ReadonlyArray<ReadyToTryItem>;
  readonly underWay: ReadonlyArray<{ readonly items: ReadonlyArray<unknown> }>;
  readonly now: string;
}): ChiefRow {
  const { chief } = input;
  if (chief === null) return { line: "set-up", text: null, count: null };

  const questions = openQuestions(input.cards, input.now).current;
  const question = {
    text: questions[0]?.short ?? null,
    count: questions.length > 1 ? questions.length : null,
  };
  if (!chief.connected) return { line: "offline", ...question };
  if (!chief.profile.on) return { line: "off", text: null, count: null };
  if (questions.length > 0) return { line: "question", ...question };

  const ready = input.ready.filter((item) => item.doneAt === null && item.agedOutAt === null);
  if (ready.length > 0) return { line: "ready", text: String(ready.length), count: null };

  const moving = input.underWay.reduce((total, workspace) => total + workspace.items.length, 0);
  if (moving > 0) return { line: "under-way", text: String(moving), count: null };
  return { line: null, text: null, count: null };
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

export interface NotMovingItem {
  readonly key: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly reason: "nobody" | "unmerged";
  readonly since: string;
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

function stalled(
  record: CoordinatorThreadRecord,
  nowMs: number,
): Pick<NotMovingItem, "reason" | "since"> | null {
  const heldUntil = record.hold?.until;
  if (heldUntil !== undefined && Date.parse(heldUntil) > nowMs) return null;

  if (record.stage.value?.stage === "ready-to-merge") {
    const pullRequests = record.pullRequests.value ?? [];
    const merged =
      pullRequests.some((pr) => pr.state === "merged") &&
      pullRequests.every((pr) => pr.state !== "open");
    const since = record.stage.observedAt;
    return !merged && nowMs - Date.parse(since) >= UNMERGED_AFTER_MS
      ? { reason: "unmerged", since }
      : null;
  }

  const status = record.status.value;
  const run = record.run.value;
  if (record.waitingOn.value !== null || record.group === "needs-you") return null;
  if (status !== null && status.needs !== "nothing") return null;
  if (run?.state === "open" && record.health !== "failed") return null;
  // Silence alone is no proof: only a run confirmed gone, a failure or a stopped chat counts.
  const nobody =
    record.health === "failed" ||
    (run?.state === "silent" && run.silenceConfirmed === "gone") ||
    (status !== null && STOPPED_STATUSES.has(status.threadStatus));
  if (!nobody) return null;

  const activityOrHoldEnd = [
    record.lastHeardAt,
    run?.lastRowAt,
    status === null ? null : record.status.observedAt,
    heldUntil,
  ].filter((at): at is string => at != null);
  const since =
    activityOrHoldEnd.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? record.link.createdAt;
  return nowMs - Date.parse(since) >= NOBODY_AFTER_MS ? { reason: "nobody", since } : null;
}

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
      return isDriver(record) && !isFinished(record) && stalled(record, nowMs) === null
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

export function notMoving(input: WorkspacesInput): ReadonlyArray<NotMovingItem> {
  const nowMs = Date.parse(input.now);
  const seen = new Set<string>();
  return input.workspaces
    .flatMap(({ workspaceId, environmentId, snapshot }) =>
      (snapshot?.threads ?? []).flatMap((record) => {
        const key = keyOf(environmentId, record.threadId);
        if (seen.has(key)) return [];
        seen.add(key);
        if (!isDriver(record) || isFinished(record)) return [];
        const stall = stalled(record, nowMs);
        return stall === null
          ? []
          : [{ key, workspaceId, name: driverName({ title: record.title }), ...stall }];
      }),
    )
    .sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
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
