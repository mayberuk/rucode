import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import { threadOwnership } from "../threadShell.ts";
import { chatNodeId, drawnChats, isRun } from "./chat.ts";
import type { MapSource } from "./model.ts";
import type { LiveMapState } from "./state.ts";

export const coordinatorNodeId = (environmentId: EnvironmentId) => `coordinator:${environmentId}`;

/** A card for each known coordinator, and for each one a chat names that has no feed here. */
export function coordinatorNodes(state: LiveMapState) {
  const shells = new Map(
    state.chats.map((chat) => [scopedThreadKey(scopeThreadRef(chat.environmentId, chat.id)), chat]),
  );
  const found = new Map<EnvironmentId, { threadId: ThreadId | null; name: string }>(
    state.coordinators.map((coordinator) => [coordinator.environmentId, coordinator]),
  );
  const add = (environmentId: EnvironmentId, threadId: ThreadId | null, name: string) => {
    const known = found.get(environmentId);
    if (!known?.name) {
      found.set(environmentId, { threadId: known?.threadId ?? threadId, name });
    }
  };
  for (const chat of drawnChats(state)) {
    const { followedByThreadId } = threadOwnership(chat);
    if (followedByThreadId !== null) {
      const shell = shells.get(
        scopedThreadKey(scopeThreadRef(chat.environmentId, followedByThreadId)),
      );
      add(chat.environmentId, followedByThreadId, shell?.title ?? "");
    }
    const followedFrom = chat.source.followedFrom;
    if (followedFrom != null) add(followedFrom.environmentId, null, followedFrom.name);
  }

  return [...found].map(([environmentId, { threadId, name }]) => {
    const workspaceName = state.workspaceNames.get(environmentId);
    const key = threadId === null ? null : scopedThreadKey(scopeThreadRef(environmentId, threadId));
    return {
      id: coordinatorNodeId(environmentId),
      column: "coordinators" as const,
      parent: null,
      machine: environmentId,
      needsYou: key !== null && state.asks.has(key),
      words: [workspaceName, name].filter(Boolean).join(" "),
      // By id: the coordinator's own chat can be snoozed or settled, which would move its card.
      order: 0,
    };
  });
}

export const coordinatorSource: MapSource<LiveMapState> = (state) => ({
  nodes: coordinatorNodes(state),
  links: drawnChats(state).flatMap((chat) => {
    if (isRun(chat)) return [];
    const { followedByThreadId } = threadOwnership(chat);
    const followedFrom = chat.source.followedFrom;
    const followers = [
      ...(followedByThreadId === null ? [] : [chat.environmentId]),
      ...(followedFrom == null ? [] : [followedFrom.environmentId]),
    ];
    return followers.map((environmentId) => ({
      from: coordinatorNodeId(environmentId),
      to: chatNodeId(chat),
    }));
  }),
});
