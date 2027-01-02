import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import { chatNodeId, drawnChats, isRun, launcherKeys } from "./chat.ts";
import { coordinatorNodes } from "./coordinator.ts";
import type { MapSource } from "./model.ts";
import type { LiveMapState } from "./state.ts";

export const CHIEF_NODE_ID = "chief:node";

export const chiefSource: MapSource<LiveMapState> = (state) => {
  const { chief } = state;
  if (chief === null) return { nodes: [] };
  const key = scopedThreadKey(scopeThreadRef(chief.environmentId, chief.threadId));
  const shell = state.chats.find(
    (chat) => chat.environmentId === chief.environmentId && chat.id === chief.threadId,
  );
  const node = {
    id: CHIEF_NODE_ID,
    column: "chief" as const,
    parent: null,
    machine: chief.environmentId,
    needsYou: state.asks.has(key),
    words: shell === undefined ? "Chief" : `Chief ${shell.title}`,
    order: 0,
  };
  if (!chief.on) return { nodes: [node] };
  const launcherKey = launcherKeys(state);
  return {
    nodes: [node],
    links: [
      ...coordinatorNodes(state).map(({ id }) => ({ from: CHIEF_NODE_ID, to: id })),
      ...drawnChats(state)
        .filter((chat) => !isRun(chat) && launcherKey(chat) === key)
        .map((chat) => ({ from: CHIEF_NODE_ID, to: chatNodeId(chat) })),
    ],
  };
};
