import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { threadOwnership } from "../threadShell.ts";
import { resolveThreadListRowStatus, type ThreadListRowStatusInput } from "../threadStatus.ts";
import { chatNodeId } from "./chat.ts";
import { CHIEF_NODE_ID } from "./chief.ts";
import { coordinatorNodeId, coordinatorNodes } from "./coordinator.ts";
import type { LiveMap } from "./model.ts";
import type { LiveMapServer, LiveMapState } from "./state.ts";

/** Anything but a row that reads Done or only an age. */
export function isUnfinishedChat({
  chat,
  contact,
  asks,
}: {
  readonly chat: ThreadListRowStatusInput | null;
  readonly contact: LiveMapServer["contact"];
  readonly asks: boolean;
}): boolean {
  return (
    contact !== "live" || asks || (chat !== null && resolveThreadListRowStatus(chat) !== "ready")
  );
}

/**
 * Whether Chief's or a coordinator's card has an unfinished chat under it, so that its own ended
 * turn reads Waiting. Chats a card only follows are not under it.
 */
export function waitsOnChats(
  map: LiveMap,
  state: LiveMapState,
  nodeId: string,
  isUnfinished: (environmentId: EnvironmentId, threadId: ThreadId | null) => boolean,
): boolean {
  const feedOf = (environmentId: EnvironmentId) =>
    state.coordinators.find((coordinator) => coordinator.environmentId === environmentId);

  const runsUnfinished = (environmentId: EnvironmentId) => {
    const under = new Set(map.children.get(coordinatorNodeId(environmentId)));
    // Only unfinished or asking threads get a report row.
    if ([...under].some((id) => id.startsWith("report:"))) return true;
    if (
      state.chats.some(
        (chat) => under.has(chatNodeId(chat)) && isUnfinished(chat.environmentId, chat.id),
      )
    ) {
      return true;
    }
    const feed = feedOf(environmentId);
    // The server cuts its list with finished threads last, so one listed finished thread means all
    // left out are finished. Otherwise nothing is known of them, and a false Done is the worse answer.
    return (
      feed !== undefined &&
      feed.remoteThreadTotal > feed.remoteThreads.length &&
      feed.remoteThreads.every(
        (thread) =>
          thread.stage !== "done" || thread.question !== null || thread.waitingOn !== null,
      )
    );
  };

  const coordinators = coordinatorNodes(state).map(({ id }) => ({
    id,
    environmentId: id.slice("coordinator:".length) as EnvironmentId,
  }));
  if (nodeId !== CHIEF_NODE_ID) {
    const own = coordinators.find((coordinator) => coordinator.id === nodeId);
    return own !== undefined && runsUnfinished(own.environmentId);
  }

  const { chief } = state;
  if (!chief?.on) return false;
  return (
    state.chats.some(
      (chat) =>
        chat.environmentId === chief.environmentId &&
        threadOwnership(chat).runByThreadId === chief.threadId &&
        isUnfinished(chat.environmentId, chat.id),
    ) ||
    coordinators.some(
      ({ environmentId }) =>
        isUnfinished(environmentId, feedOf(environmentId)?.threadId ?? null) ||
        runsUnfinished(environmentId),
    )
  );
}
