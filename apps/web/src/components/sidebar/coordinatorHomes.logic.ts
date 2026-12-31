import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorProfile } from "@t3tools/contracts/coordinator";

import type { CoordinatorFeed } from "../coordinator/coordinatorView.logic";

interface RememberedCoordinator {
  readonly threadId: ThreadId;
  readonly profile: CoordinatorProfile | null;
}

interface CoordinatorSidebarHome extends RememberedCoordinator {
  readonly environmentId: EnvironmentId;
  readonly feedKind: "live" | "lost" | "loading";
}

export function coordinatorHomes(
  feeds: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly feed: CoordinatorFeed;
    readonly remembered?: RememberedCoordinator | undefined;
  }>,
): ReadonlyArray<CoordinatorSidebarHome> {
  return feeds.flatMap<CoordinatorSidebarHome>(({ environmentId, feed, remembered }) => {
    switch (feed.kind) {
      case "live":
      case "lost": {
        const { coordinatorThreadId: threadId, profile } = feed.snapshot;
        return threadId === null
          ? []
          : [{ environmentId, threadId, profile: profile ?? null, feedKind: feed.kind }];
      }
      case "loading":
        return remembered === undefined
          ? []
          : [{ environmentId, ...remembered, feedKind: feed.kind }];
      case "failed":
      case "unavailable":
        return [];
    }
  });
}
