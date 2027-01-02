import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "../../environment/scoped.ts";
import type { EnvironmentThreadShell } from "../models.ts";
import { threadOwnership } from "../threadShell.ts";
import { coordinatorNodeId } from "./coordinator.ts";
import type { MapSource } from "./model.ts";
import type { LiveMapState } from "./state.ts";

const keyOf = (chat: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(chat.environmentId, chat.id));

export const chatNodeId = (chat: EnvironmentThreadShell) => `chat:${keyOf(chat)}`;

/** The open chats that get a chat card: all but Chief's and the coordinators' own. */
export function drawnChats(state: LiveMapState): ReadonlyArray<EnvironmentThreadShell> {
  const own = new Set(
    state.coordinators.map(({ environmentId, threadId }) =>
      scopedThreadKey(scopeThreadRef(environmentId, threadId)),
    ),
  );
  if (state.chief !== null) {
    own.add(scopedThreadKey(scopeThreadRef(state.chief.environmentId, state.chief.threadId)));
  }
  for (const chat of state.chats) {
    const { runByThreadId, followedByThreadId } = threadOwnership(chat);
    for (const threadId of [runByThreadId, followedByThreadId]) {
      if (threadId !== null) {
        own.add(scopedThreadKey(scopeThreadRef(chat.environmentId, threadId)));
      }
    }
  }
  const kept = new Set(state.coordinators.map(({ environmentId }) => environmentId));
  // Only an answer from a server in contact says a `followedFrom` naming it is left over.
  const gone = new Set(
    state.servers
      .filter(
        (server) =>
          server.contact === "live" &&
          server.coordinatorsAnswered &&
          !kept.has(server.environmentId),
      )
      .map((server) => server.environmentId),
  );
  return state.chats
    .filter((chat) => !own.has(keyOf(chat)))
    .map((chat) => {
      const from = chat.source.followedFrom;
      return from != null && gone.has(from.environmentId)
        ? { ...chat, source: { ...chat.source, followedFrom: null } }
        : chat;
    });
}

export const isRun = (chat: EnvironmentThreadShell) =>
  threadOwnership(chat).runByThreadId !== null || chat.source.followedFrom?.runs === true;

const chatsByKey = (state: LiveMapState) => new Map(state.chats.map((chat) => [keyOf(chat), chat]));

/**
 * The key of the chat that launched this one, or null. A chat continued in a fresh one does not
 * copy `launchedFrom`, so it is read from the earlier chat while that is still open.
 */
export function launcherKeys(state: LiveMapState): (chat: EnvironmentThreadShell) => string | null {
  const chats = chatsByKey(state);
  return (chat) => {
    const seen = new Set<EnvironmentThreadShell>();
    let current: EnvironmentThreadShell | undefined = chat;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const from = current.source.launchedFrom;
      if (from !== undefined) {
        return scopedThreadKey(
          scopeThreadRef(from.environmentId ?? current.environmentId, from.threadId),
        );
      }
      const earlier: EnvironmentThreadShell["handedOffFrom"] = current.handedOffFrom;
      current =
        earlier === undefined
          ? undefined
          : chats.get(scopedThreadKey(scopeThreadRef(earlier.environmentId, earlier.threadId)));
    }
    return null;
  };
}

export const chatSource: MapSource<LiveMapState> = (state) => {
  const drawn = drawnChats(state);
  const talk = new Map(drawn.filter((chat) => !isRun(chat)).map((chat) => [keyOf(chat), chat]));
  const launcherKey = launcherKeys(state);
  const machines = new Map(state.servers.map((server) => [server.environmentId, server.label]));
  const words = (chat: EnvironmentThreadShell) =>
    [
      chat.title,
      state.projects.get(scopedProjectKey(scopeProjectRef(chat.environmentId, chat.projectId))),
      machines.get(chat.environmentId),
    ]
      .filter(Boolean)
      .join(" ");

  const topLauncher = (chat: EnvironmentThreadShell) => {
    const seen = new Set([chat]);
    let top: EnvironmentThreadShell | null = null;
    let current = chat;
    for (;;) {
      const key = launcherKey(current);
      const next = key === null ? undefined : talk.get(key);
      if (next === undefined || seen.has(next)) return top;
      seen.add(next);
      top = next;
      current = next;
    }
  };

  return {
    nodes: drawn.map((chat) => {
      const runBy = threadOwnership(chat).runByThreadId;
      const followedFrom = chat.source.followedFrom;
      const coordinatorEnvironmentId =
        runBy !== null
          ? chat.environmentId
          : followedFrom?.runs
            ? followedFrom.environmentId
            : null;
      const top = coordinatorEnvironmentId === null ? topLauncher(chat) : null;
      return {
        id: chatNodeId(chat),
        column: coordinatorEnvironmentId === null ? "talk" : "coordinators",
        parent:
          coordinatorEnvironmentId !== null
            ? coordinatorNodeId(coordinatorEnvironmentId)
            : top && chatNodeId(top),
        machine: chat.environmentId,
        done: state.done.has(keyOf(chat)) && !state.helpers.has(keyOf(chat)),
        needsYou: state.asks.has(keyOf(chat)),
        words: words(chat),
        order: -Date.parse(chat.createdAt),
      };
    }),
  };
};
