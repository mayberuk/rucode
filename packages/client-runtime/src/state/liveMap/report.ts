import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import { coordinatorNodeId } from "./coordinator.ts";
import type { MapSource } from "./model.ts";
import type { LiveMapState } from "./state.ts";

/** Drivers on machines this client has no connection to, as their coordinator last reported them. */
export const reportSource: MapSource<LiveMapState> = (state) => {
  const connected = new Set(state.servers.map(({ environmentId }) => environmentId));
  return {
    nodes: state.coordinators.flatMap((coordinator) =>
      coordinator.remoteThreads
        .filter(
          (thread) => !connected.has(thread.environmentId) && thread.parentThreadId === undefined,
        )
        .map((thread) => {
          const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.threadId));
          return {
            id: `report:${key}`,
            column: "coordinators" as const,
            parent: coordinatorNodeId(coordinator.environmentId),
            needsYou: thread.question !== null || state.asks.has(key),
            words: `${thread.title} ${thread.environmentLabel}`,
            // A report has no creation time, and `reportedAt` would move the row on each report.
            order: 0,
          };
        }),
    ),
  };
};
