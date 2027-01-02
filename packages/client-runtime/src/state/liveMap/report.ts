import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { scopedThreadKey, scopeThreadRef } from "../../environment/scoped.ts";
import { coordinatorNodeId } from "./coordinator.ts";
import type { MapSource } from "./model.ts";
import type { LiveMapState } from "./state.ts";

const keyOf = (environmentId: EnvironmentId, threadId: ThreadId) =>
  scopedThreadKey(scopeThreadRef(environmentId, threadId));

/** Unfinished threads on machines this client has no connection to, as last reported. */
export const reportSource: MapSource<LiveMapState> = (state) => {
  const connected = new Set(state.servers.map(({ environmentId }) => environmentId));
  return {
    nodes: state.coordinators.flatMap((coordinator) => {
      const shown = coordinator.remoteThreads.filter(
        // A question outlives "done", as in the server's own ranking of these rows.
        (thread) =>
          !connected.has(thread.environmentId) &&
          (thread.stage !== "done" || thread.question !== null),
      );
      const keys = new Set(shown.map((thread) => keyOf(thread.environmentId, thread.threadId)));
      return shown.map((thread) => {
        const key = keyOf(thread.environmentId, thread.threadId);
        const parent =
          thread.parentThreadId === undefined
            ? null
            : keyOf(thread.environmentId, thread.parentThreadId);
        return {
          id: `report:${key}`,
          column: "coordinators" as const,
          parent:
            parent !== null && keys.has(parent)
              ? `report:${parent}`
              : coordinatorNodeId(coordinator.environmentId),
          machine: thread.environmentId,
          // A report's question is asked of its coordinator, so it never waits on the person here.
          needsYou: false,
          words: `${thread.title} ${thread.environmentLabel}`,
          // A report has no creation time, and `reportedAt` would move the row on each report.
          order: 0,
        };
      });
    }),
  };
};
