import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  listCoordinatedThreads,
  resolveThreadListSection,
} from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { coordinatorHomesAtom } from "../coordinator/useCoordinator";

const EXPANDED_KEY = "t3code:sidebar:coordinated-threads-expanded";
const ExpandedIds = Schema.Array(Schema.String);
const NONE_EXPANDED: ReadonlyArray<string> = [];

// Text, so readers hold still while the coordinators' feeds update.
const rowEnvironmentIdsAtom = Atom.make((get) =>
  get(coordinatorHomesAtom)
    .map(({ environmentId }) => environmentId)
    .join("\n"),
);

/** Environments whose coordinator has a sidebar row, in row order. */
export function useCoordinatorRowEnvironmentIds(): readonly EnvironmentId[] {
  const ids = useAtomValue(rowEnvironmentIdsAtom);
  return ids === "" ? [] : ids.split("\n").map((id) => EnvironmentId.make(id));
}

/** The threads under one coordinator's row. */
export interface CoordinatedThreadList {
  readonly environmentId: EnvironmentId;
  readonly count: number;
  readonly expanded: boolean;
  /** The rows to draw: every thread, or only the open one while collapsed. */
  readonly shown: readonly EnvironmentThreadShell[];
}

export function coordinatedThreadLists(input: {
  /** Null where the coordinators' rows list no threads. */
  readonly environmentIds: readonly EnvironmentId[] | null;
  readonly coordinatedThreads: readonly EnvironmentThreadShell[];
  readonly expandedIds: readonly string[];
  readonly routeThreadKey: string | null;
}): readonly CoordinatedThreadList[] {
  if (input.environmentIds === null) return [];
  const listed = listCoordinatedThreads(input.coordinatedThreads, input.routeThreadKey);
  // A coordinator that cannot be reached has no row, but its threads still need a heading.
  const environmentIds = new Set([
    ...input.environmentIds,
    ...listed.map((thread) => thread.environmentId),
  ]);
  return [...environmentIds].map((environmentId) => {
    const threads = listed.filter((thread) => thread.environmentId === environmentId);
    const expanded = input.expandedIds.includes(environmentId);
    return {
      environmentId,
      count: threads.length,
      expanded,
      shown: expanded
        ? threads
        : threads.filter(
            (thread) =>
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
              input.routeThreadKey,
          ),
    };
  });
}

/** The section a coordinated row acts as, so its menu offers Unsettle or Wake where that applies. */
export const coordinatedRowSection = (thread: EnvironmentThreadShell, now: string) =>
  resolveThreadListSection({
    snoozed: effectiveSnoozed(thread, { now }),
    settled: thread.settledOverride === "settled",
    pinned: false,
  });

/** Which coordinators' thread lists are open. They start closed. */
export function useExpandedCoordinators() {
  const [expandedIds, setExpandedIds] = useLocalStorage(EXPANDED_KEY, NONE_EXPANDED, ExpandedIds);
  const toggle = (environmentId: EnvironmentId) =>
    setExpandedIds((ids) =>
      ids.includes(environmentId)
        ? ids.filter((id) => id !== environmentId)
        : [...ids, environmentId],
    );
  return [expandedIds, toggle] as const;
}
