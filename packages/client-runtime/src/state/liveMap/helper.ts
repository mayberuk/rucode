import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { toServerClock } from "../../clock.ts";
import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import { resolveThreadWorkingStartedAt, type EnvironmentThreadShell } from "../models.ts";
import { formatSubagentDisplayTitle } from "../subagentDisplay.ts";
import { isSubagentShellActive, normalizeSubagentStatus } from "../threadSubagents.ts";
import { CHIEF_NODE_ID } from "./chief.ts";
import { chatNodeId, drawnChats, isRun } from "./chat.ts";
import { coordinatorNodeId } from "./coordinator.ts";
import type { MapSource } from "./model.ts";
import type { LiveMapState } from "./state.ts";

export interface LiveMapHelper {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  /** Epoch milliseconds. */
  readonly createdAt: number;
  readonly done: boolean;
}

export interface LiveMapHelpers {
  readonly named: ReadonlyArray<LiveMapHelper>;
  /** Running ones the server counts but has sent no thread for. */
  readonly unnamed: number;
}

/** What went wrong comes first, and what runs before what waits. */
export const HELPER_STATES = ["failed", "stopped", "running", "waiting", "queued", "done"] as const;
export type HelperState = (typeof HELPER_STATES)[number];

type HelperShell = Pick<
  OrchestrationV2ThreadShell,
  "activityRunStatus" | "status" | "pendingRuntimeRequest"
>;

export function helperState(shell: HelperShell): HelperState {
  switch (normalizeSubagentStatus(shell.activityRunStatus ?? shell.status)) {
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "stopped";
    case "running":
      return shell.pendingRuntimeRequest === null ? "running" : "waiting";
    case "waiting":
      return "waiting";
    case "pending":
      return "queued";
    default:
      // A turn can end with its question still open.
      return shell.pendingRuntimeRequest === null ? "done" : "waiting";
  }
}

/** When a helper's state began, in epoch milliseconds on its server's clock. */
export function helperSince(shell: OrchestrationV2ThreadShell): number {
  const at = isSubagentShellActive(shell)
    ? (shell.activityRunStartedAt ?? shell.latestRunStartedAt ?? shell.latestRunRequestedAt)
    : (shell.latestRunCompletedAt ?? shell.updatedAt);
  return DateTime.toEpochMillis(at ?? shell.createdAt);
}

/**
 * A chat's helpers while any of them runs or asks, or the chat still works after one went wrong,
 * without those that ended before its present work. An open question outlasts that work.
 */
export function liveHelpers(
  chat: EnvironmentThreadShell,
  shells: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly shell: OrchestrationV2ThreadShell;
  }>,
): LiveMapHelpers | null {
  const running = shells.filter(({ shell }) => isSubagentShellActive(shell));
  // The server counts a chat's own helpers, and not the ones those started.
  const own = running.filter(
    ({ shell }) => shell.lineage.parentThreadId === chat.id || shell.delegatedFrom != null,
  );
  const unnamed = Math.max(0, (chat.runningSubagentCount ?? 0) - own.length);
  const workingSince = resolveThreadWorkingStartedAt(chat);
  const began = Date.parse(workingSince ?? chat.latestRun?.startedAt ?? chat.createdAt);
  const chatClock = toServerClock(chat.environmentId, 0);
  const asks = (shell: OrchestrationV2ThreadShell) =>
    shell.pendingRuntimeRequest !== null || helperState(shell) === "waiting";
  const isShown = ({ environmentId, shell }: (typeof shells)[number]) =>
    isSubagentShellActive(shell) ||
    asks(shell) ||
    helperSince(shell) - toServerClock(environmentId, 0) + chatClock >= began;
  const keepsMap = (helper: (typeof shells)[number]) => {
    const state = helperState(helper.shell);
    return (
      asks(helper.shell) ||
      (workingSince !== null && (state === "failed" || state === "stopped") && isShown(helper))
    );
  };
  if (running.length + unnamed === 0 && !shells.some(keepsMap)) return null;
  return {
    named: shells.filter(isShown).map(({ environmentId, shell }) => ({
      environmentId,
      threadId: shell.id,
      title: formatSubagentDisplayTitle(shell.title),
      createdAt: DateTime.toEpochMillis(shell.createdAt),
      done: helperState(shell) === "done",
    })),
    unnamed,
  };
}

/** Chief's card stands in the middle, so a wide screen only counts its helpers there. */
export const helperSource: MapSource<LiveMapState> = (state) => {
  if (state.helpers.size === 0) return { nodes: [] };
  const { chief } = state;
  const owners = [
    ...(chief === null
      ? []
      : [
          {
            key: scopedThreadKey(scopeThreadRef(chief.environmentId, chief.threadId)),
            id: CHIEF_NODE_ID,
            machine: chief.environmentId,
            column: "chief" as const,
          },
        ]),
    ...drawnChats(state).map((chat) => ({
      key: scopedThreadKey(scopeThreadRef(chat.environmentId, chat.id)),
      id: chatNodeId(chat),
      machine: chat.environmentId,
      column: isRun(chat) ? ("coordinators" as const) : ("talk" as const),
    })),
    ...state.coordinators.map(({ environmentId, threadId }) => ({
      key: scopedThreadKey(scopeThreadRef(environmentId, threadId)),
      id: coordinatorNodeId(environmentId),
      machine: environmentId,
      column: "coordinators" as const,
    })),
  ];
  const nodes = owners.flatMap(({ key, id, machine, column }) => {
    const helpers = state.helpers.get(key);
    if (helpers === undefined) return [];
    const common = { column, parent: null, beside: id, needsYou: false };
    return [
      ...helpers.named.map((helper) => ({
        ...common,
        id: `helper:${scopedThreadKey(scopeThreadRef(helper.environmentId, helper.threadId))}`,
        machine: helper.environmentId,
        done: helper.done,
        words: helper.title,
        order: helper.createdAt,
      })),
      ...(helpers.unnamed === 0
        ? []
        : [
            {
              ...common,
              id: unnamedHelpersId(id),
              machine,
              count: helpers.unnamed,
              words: "",
              order: Number.MAX_SAFE_INTEGER,
            },
          ]),
    ];
  });
  return { nodes, links: nodes.map(({ id, beside }) => ({ from: beside, to: id })) };
};

export const unnamedHelpersId = (ownerId: string) => `helper:more:${ownerId}`;
