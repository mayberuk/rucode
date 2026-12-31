import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  BoardRow,
  BoardSegment,
  CoordinatorStage,
  CoordinatorThreadGroup,
  CoordinatorThreadRecord,
} from "@t3tools/contracts/coordinator";
import { stageTrackPosition } from "@t3tools/shared/coordinator";

import { runMark, type CoordinatorHome, type SettledFeed } from "./coordinatorView.logic";

const HOUR_MS = 3_600_000;
const BOARD_LOOKBACK_MS = 6 * HOUR_MS;
const MIN_LOOKAHEAD_MS = HOUR_MS;
const DUE_HORIZON_MS = 12 * HOUR_MS;
const SEARCH_MAX_LENGTH = 200;

/** Board reads are not free for the server, so snapshot pushes never cause more than this rate. */
const BOARD_REFRESH_MIN_MS = 30_000;

/** A board read is one query; this long without an answer means the request or its reply was lost. */
export const BOARD_REQUEST_UNCONFIRMED_AFTER_MS = 10_000;

export interface CoordinatorBoardSearch {
  readonly environment: string | undefined;
}

export function coordinatorBoardSearchFromUrl(
  raw: Record<string, unknown>,
): CoordinatorBoardSearch {
  const value =
    typeof raw.environment === "number" && Number.isFinite(raw.environment)
      ? String(raw.environment)
      : raw.environment;
  return {
    environment:
      typeof value === "string" ? value.trim().slice(0, SEARCH_MAX_LENGTH) || undefined : undefined,
  };
}

/** The search value wins only while that environment is connected; otherwise the coordinator's home. */
export function chooseBoardEnvironment(
  searched: string | undefined,
  connected: ReadonlyArray<EnvironmentId>,
  home: CoordinatorHome | null,
): EnvironmentId | null {
  const match = searched === undefined ? undefined : connected.find((id) => id === searched);
  return match ?? home?.environmentId ?? null;
}

export const boardSince = (now: Date): string =>
  new Date(now.getTime() - BOARD_LOOKBACK_MS).toISOString();

/** Milliseconds to wait before the next board read may start. */
export function boardRefreshDelay(lastStartedAtMs: number | null, clientNowMs: number): number {
  if (lastStartedAtMs === null) return 0;
  return Math.max(0, lastStartedAtMs + BOARD_REFRESH_MIN_MS - clientNowMs);
}

export interface BoardAxis {
  readonly startMs: number;
  readonly endMs: number;
  readonly nowMs: number;
  /** Whole local hours inside the axis. */
  readonly ticks: ReadonlyArray<number>;
}

export function boardAxis({
  sinceMs,
  nowMs,
  dueMs,
}: {
  readonly sinceMs: number;
  readonly nowMs: number;
  readonly dueMs: ReadonlyArray<number>;
}): BoardAxis {
  let endMs = nowMs + MIN_LOOKAHEAD_MS;
  for (const due of dueMs) {
    if (Number.isFinite(due) && due <= nowMs + DUE_HORIZON_MS && due > endMs) endMs = due;
  }
  const firstHour = new Date(sinceMs);
  firstHour.setMinutes(0, 0, 0);
  let tick = firstHour.getTime();
  if (tick < sinceMs) tick += HOUR_MS;
  const ticks: Array<number> = [];
  for (; tick <= endMs; tick += HOUR_MS) ticks.push(tick);
  return { startMs: sinceMs, endMs, nowMs, ticks };
}

export const axisPercent = (axis: BoardAxis, ms: number): number =>
  ((ms - axis.startMs) / (axis.endMs - axis.startMs)) * 100;

export interface SegmentGeometry {
  readonly leftPercent: number;
  readonly widthPercent: number;
  /** The segment's own times, not clipped to the axis; an open segment ends at now. */
  readonly fromMs: number;
  readonly toMs: number;
}

export function segmentGeometry(segment: BoardSegment, axis: BoardAxis): SegmentGeometry | null {
  const fromMs = Date.parse(segment.from);
  const toMs = segment.to === null ? axis.nowMs : Date.parse(segment.to);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) return null;
  const left = Math.max(fromMs, axis.startMs);
  const right = Math.min(toMs, axis.endMs);
  if (right <= left) return null;
  return {
    leftPercent: axisPercent(axis, left),
    widthPercent: ((right - left) / (axis.endMs - axis.startMs)) * 100,
    fromMs,
    toMs,
  };
}

export function dueMark(
  due: BoardRow["due"],
  axis: BoardAxis,
): { readonly atMs: number; readonly leftPercent: number } | null {
  if (due === null) return null;
  const atMs = Date.parse(due.at);
  if (Number.isNaN(atMs) || atMs < axis.startMs || atMs > axis.endMs) return null;
  return { atMs, leftPercent: axisPercent(axis, atMs) };
}

const NARROW_CHAR_PX = 6.5;
const WIDE_CHAR_PX = 12;
const LABEL_PADDING_PX = 12;

export function labelFits(label: string, segmentWidthPx: number): boolean {
  let textPx = 0;
  for (const char of label)
    textPx += (char.codePointAt(0) ?? 0) < 0x300 ? NARROW_CHAR_PX : WIDE_CHAR_PX;
  return textPx + LABEL_PADDING_PX <= segmentWidthPx;
}

/** One of the stage track's six steps; blocked, paused, fixing and done keep their track step. */
export const stageShade = (stage: CoordinatorStage | null): 0 | 1 | 2 | 3 | 4 | 5 =>
  stage === null ? 0 : stageTrackPosition(stage).index;

export interface BoardEntry {
  readonly row: BoardRow;
  readonly record: CoordinatorThreadRecord | null;
}

export function joinBoardRows(
  rows: ReadonlyArray<BoardRow>,
  threads: ReadonlyArray<CoordinatorThreadRecord>,
): ReadonlyArray<BoardEntry> {
  const records = new Map(threads.map((record) => [record.threadId, record]));
  return rows.map((row) => ({ row, record: records.get(row.threadId) ?? null }));
}

const GROUP_ORDER = [
  "needs-you",
  "watching",
  "on-track",
  "paused",
  "done",
] as const satisfies ReadonlyArray<CoordinatorThreadGroup>;

export function groupBoardEntries(entries: ReadonlyArray<BoardEntry>): ReadonlyArray<{
  readonly group: CoordinatorThreadGroup;
  readonly entries: ReadonlyArray<BoardEntry>;
}> {
  return GROUP_ORDER.map((group) => ({
    group,
    entries: entries.filter((entry) => entry.row.group === group),
  })).filter((section) => section.entries.length > 0);
}

/** Only a row that has a snapshot record can be flagged or dimmed. */
export function boardRowMark(
  entry: BoardEntry,
  feed: SettledFeed,
  now: Date,
): "needs-you" | "stale" | null {
  if (entry.record === null) return null;
  const mark = runMark(entry.record, feed, now);
  return mark === "needs-you" || mark === "stale" ? mark : null;
}
